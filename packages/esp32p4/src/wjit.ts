/**
 * The block compiler's WebAssembly backend. Guest memory, the bus's page tables, the dispatch
 * cache and the harts' registers all live in one WebAssembly.Memory (the Arena), so compiled
 * blocks touch RAM directly, and a small dispatcher written in wasm runs block after block without
 * coming back to JS. It returns when the next pc has no compiled block, when the budget is spent,
 * or when a slow-path access (I/O, a watched store) changed what the hart must check between
 * instructions (an interrupt, a yield request).
 *
 * Blocks are traces like RvJit's (same rules: JALs followed within the 64 KB page, branches as
 * side exits). Each is a wasm function `(r) => nextPc`, r being the byte address of the hart's
 * registers, kept in locals while the block runs. Every exit stores the registers the path wrote
 * and its instruction count (x[32]).
 *
 * Page tables: per 64 KB guest page, `host - guest page base` (64 KB aligned, so its low bits are
 * clear) or UNMAPPED (1). A single test `((d | addr) & (size - 1 | 1)) == 0` then covers both
 * "mapped" and "aligned". The store table also holds UNMAPPED for ROM, and the WATCH word (1 while
 * an LR reservation is held) is or-ed in, so watched stores take the slow path.
 */
import type { Bus, Mem } from './bus.js';
import { CODE_SHIFT, overlaps, slotOf } from './jit.js';
import type { Hart } from './rv32.js';
import { AMO_OPS, cexp, csrCompilable } from './rv32.js';
import { Bytes, Code, F64, I32, I64, MAGIC, Op, VOID } from './wasm.js';

/** Arena layout (byte addresses). */
export const STOP = 0x10;
export const WATCH = 0x14;
/** Dispatches left until the next sample, and samples taken (see dispatcherModule). */
const SAMPLE_LEFT = 0x18;
const SAMPLE_N = 0x1c;
/** Ring of sampled (previous entry pc, entry pc) pairs: RING pairs of two words. */
const RING_AT = 0x1000;
const RING = 4096;
/**
 * A mirrored I/O block (see WasmJit.mirror): its guest base, its 4 KB of registers, and one byte
 * per word, nonzero where a read must go to JS (a read hook, or no block mirrored).
 */
const MIRROR_BASE = 0x20;
const MIRROR = 0x9000;
const MIRROR_HOOKS = 0xa000;
/**
 * The systimer latch done in wasm (see loaderModule): where its state lives in the arena, shared
 * with Esp32P4 (which keeps it there in JS too). i32 unless marked f64; per-core pairs.
 */
export const TIMER = {
  /** The running hart's instruction count when the dispatcher was entered (set by exec). */
  NBASE: 0x24,
  /**
   * The running core, and 0 (latch in JS), 1 (time = NOW) or 2 (time = NOW + floor(instructions
   * / SPEED): a solo run, see Esp32P4.time).
   */
  CUR: 0x28,
  MODE: 0x2c,
  /** f64: Esp32P4.now; CPU cycles per systimer tick. */
  NOW: 0x30,
  DIV: 0x38,
  /** f64 x2: systimer unit offsets (Esp32P4.unitBase). */
  UNIT: 0x40,
  /** f64 x2: where each core was at its last time read; i32 x2: spin repeats, park length. */
  LAST: 0x50,
  REPEATS: 0x60,
  PARK: 0x68,
  /** f64: the largest gap between time reads of a spin loop (SPIN_GAP). */
  GAP: 0x70,
  /** i32 x2 x (1 + STORE_SYNCED.length): pc and registers at each core's last time read. */
  SIG: 0x78,
  /** f64: Esp32P4.speed in a solo run, else 1. */
  SPEED: 0xf0,
  END: 0x100,
} as const;
export const REGS = 0x100;
export const REGS_STRIDE = 0x100;
export const PT = 0x10000;
export const WPT = 0x50000;
const TAGS = 0x90000;
const VALS = 0xd0000;
const ENTS = 0x110000;
export const CODEMAP = 0x150000;
/** Page-table entry of an unmapped (or, in WPT, read-only) page. */
export const UNMAPPED = 1;
/**
 * x[33]: instructions the current dispatcher call has run (each block exit adds its count);
 * x[34]: its budget. A block exit goes straight on to the next block (a tail call) while the count
 * is below the budget, STOP is clear and the target has a block in the dispatch cache.
 */
export const X_RUN = 33;
export const X_BUDGET = 34;
/**
 * x[35]: pc of the store a block's slow path is making, which also writes back STORE_SYNCED (ra,
 * sp, s0-s11) first, so JS can tell what the hart is doing without ending the run (a core spinning
 * on the system timer: see Esp32P4.noteTimeRead). Other registers in x may be stale meanwhile.
 */
export const X_PC = 35;
export const NREGS = 36;
export const STORE_SYNCED = [1, 2, 8, 9, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27];

const CACHE_SIZE = 1 << 16;
const EMPTY = 1;
const MAX_INSNS = 64;
const HOT = 16;
const MAX_REBUILDS = 8;
const PAGE = 0x10000;
const align64k = (n: number) => (n + PAGE - 1) & ~(PAGE - 1);

/** One wasm memory holding the harts' registers, the JIT's tables and every guest RAM/ROM. */
export class Arena {
  readonly memory: WebAssembly.Memory;
  readonly buf: ArrayBuffer;
  readonly i32: Int32Array;
  readonly mems: Mem[] = [];
  private next: number;

  /** `sizes`: the bytes of every Mem that will be allocated from it. */
  constructor(sizes: number[]) {
    let data = 0;
    // A 64 KB gap after each Mem keeps the extra code-map byte Mem.code has from aliasing the next.
    for (const s of sizes) data += align64k(s) + PAGE;
    const codemap = align64k(((CODEMAP + data) >>> CODE_SHIFT) + PAGE);
    const total = CODEMAP + codemap + data;
    const pages = total / PAGE;
    this.memory = new WebAssembly.Memory({ initial: pages, maximum: pages });
    this.buf = this.memory.buffer;
    this.i32 = new Int32Array(this.buf);
    this.next = CODEMAP + codemap;
  }

  /** The registers of hart `k` (NREGS words: x0-x31, then see X_RUN / X_BUDGET). */
  regs(k: number): Int32Array {
    return new Int32Array(this.buf, REGS + k * REGS_STRIDE, NREGS);
  }

  /** Allocates a Mem in the arena. */
  alloc(size: number, make: (at: { buf: ArrayBuffer; host: number; code: number }) => Mem): Mem {
    const host = this.next;
    this.next += align64k(size) + PAGE;
    if (this.next > this.buf.byteLength) throw new Error('arena too small');
    const m = make({ buf: this.buf, host, code: CODEMAP + (host >>> CODE_SHIFT) });
    this.mems.push(m);
    return m;
  }
}

/** A compiled region: one wasm function holding the traces of one or more entry pcs of a page. */
export interface WBlock {
  /** Table index of the region's function. */
  idx: number;
  /** Entry pcs; the dispatcher passes the entry's index. */
  entries: number[];
  /** Instructions in all traces. */
  n: number;
  /** The Mem of the first entry (the others may be in other Mems). */
  mem: Mem;
  start: number;
  end: number;
  /** Arena address ranges [start, end) the traces were read from. */
  segs: number[];
}

/** Hot entry pcs grouped into one region, and how many of them its last build covered. */
interface Group {
  hot: Set<number>;
  built: number;
}

// Local variables of a region function: params r and entry, temporaries, then x1..x31.
const LR = 0;
const LS = 1;
const LT = 2;
const LD = 3;
const LH = 4;
const LA = 5;
const LB = 6;
const LN = 7;
const LBUD = 8;
const NTEMP = 8;
const reg = (k: number) => NTEMP + k;

// Imported functions of a block module.
const F_LD8 = 0;
const F_LD16 = 1;
const F_LD32 = 2;
const F_ST8 = 3;
const F_ST16 = 4;
const F_ST32 = 5;
const F_CW = 6;
const F_CSR = 7;
const F_AMO = 8;

/** The constant part of a block module: everything up to its code section. */
const BLOCK_HEAD = (() => {
  const b = new Bytes(256).bytes(MAGIC);
  const types = new Bytes()
    .uleb(5)
    .bytes([0x60, 1, I32, 1, I32]) // 0: (i32) -> i32
    .bytes([0x60, 2, I32, I32, 0]) // 1: (i32, i32) -> ()
    .bytes([0x60, 1, I32, 0]) // 2: (i32) -> ()
    .bytes([0x60, 2, I32, I32, 1, I32]) // 3: (i32, i32) -> i32
    .bytes([0x60, 3, I32, I32, I32, 1, I32]); // 4: (i32, i32, i32) -> i32
  b.section(1, types);
  const imp = new Bytes().uleb(11);
  imp.str('e').str('m').u8(2).u8(0).uleb(0);
  imp.str('e').str('t').u8(1).u8(0x70).u8(0).uleb(0);
  for (const [name, t] of [
    ['l8', 0],
    ['l16', 0],
    ['l32', 0],
    ['s8', 1],
    ['s16', 1],
    ['s32', 1],
    ['cw', 2],
    ['cs', 3],
    ['am', 4],
  ] as const)
    imp.str('e').str(name).u8(0).uleb(t);
  b.section(2, imp);
  b.section(3, new Bytes().uleb(1).uleb(3));
  b.section(7, new Bytes().uleb(1).str('f').u8(0).uleb(9));
  return b.view().slice();
})();

/** Pushes the dispatch-cache slot of the pc in local `l`, times 4 (see slotOf). */
function slotBytes(c: Code, l: number) {
  c.get(l).i32(1).op(Op.i32ShrU).get(l).i32(15).op(Op.i32ShrU).op(Op.i32Xor).i32(CACHE_SIZE - 1).op(Op.i32And);
  c.i32(2).op(Op.i32Shl);
}

/**
 * The 32-bit slow paths blocks call. `l32(a)` serves a hook-free word of the mirrored I/O block
 * from the arena and calls JS (import `j`) for everything else. `s32(a, v)` does a systimer
 * UNITn_OP write that latches the time (the mirrored block being the systimer, TIMER.MODE set)
 * as Esp32P4's write hook would: the spin check of noteTimeRead, then the value into
 * UNITn_VALUE_HI/LO. A read that looks like a spin loop (same pc and registers as the last one,
 * close to it), the rest of the block, and every other store go to JS (import `k`).
 */
function loaderModule(): Uint8Array {
  const b = new Bytes(1024).bytes(MAGIC);
  b.section(1, new Bytes().uleb(2).bytes([0x60, 1, I32, 1, I32]).bytes([0x60, 2, I32, I32, 0]));
  const imp = new Bytes().uleb(3);
  imp.str('e').str('m').u8(2).u8(0).uleb(0);
  imp.str('e').str('j').u8(0).uleb(0);
  imp.str('e').str('k').u8(0).uleb(1);
  b.section(2, imp);
  b.section(3, new Bytes().uleb(2).uleb(0).uleb(1));
  b.section(7, new Bytes().uleb(2).str('l32').u8(0).uleb(2).str('s32').u8(0).uleb(3));
  // param a 0; local offset 1
  const c = new Code();
  c.uleb(1).uleb(1).u8(I32);
  c.get(0).i32(0).mem(Op.i32Load, 2, MIRROR_BASE).op(Op.i32Sub).tee(1).i32(0x1000).op(Op.i32LtU);
  c.op(Op.if).u8(VOID);
  c.get(1).i32(3).op(Op.i32And).op(Op.i32Eqz).op(Op.if).u8(VOID);
  c.get(1).i32(2).op(Op.i32ShrU).mem(Op.i32Load8u, 0, MIRROR_HOOKS).op(Op.i32Eqz).op(Op.if).u8(VOID);
  c.get(1).mem(Op.i32Load, 2, MIRROR).op(Op.return);
  c.op(Op.end).op(Op.end).op(Op.end);
  c.get(0).op(Op.call).uleb(0);
  c.op(Op.end);
  const s = storeTimerCode();
  b.section(10, new Bytes().uleb(2).uleb(c.n).bytes(c.view()).uleb(s.n).bytes(s.view()));
  return b.view();
}

/** The body of the loader's s32 (see loaderModule). */
function storeTimerCode(): Code {
  const T = TIMER;
  // params a 0, v 1; i32 locals: offset 2, regs 3, core 4, sig 5; f64: at 6, count 7; i64 value 8
  const [A, V, O, XR, C, SG, AT, IC, VAL] = [0, 1, 2, 3, 4, 5, 6, 7, 8];
  const c = new Code();
  c.uleb(3).uleb(4).u8(I32).uleb(2).u8(F64).uleb(1).u8(I64);
  c.op(Op.block).u8(VOID);
  c.i32(0).mem(Op.i32Load, 2, T.MODE).op(Op.i32Eqz).op(Op.brIf).uleb(0);
  c.i32(0).mem(Op.i32Load, 2, WATCH).op(Op.brIf).uleb(0);
  c.get(V).i32(1 << 30).op(Op.i32And).op(Op.i32Eqz).op(Op.brIf).uleb(0);
  c.get(A).i32(0).mem(Op.i32Load, 2, MIRROR_BASE).op(Op.i32Sub).tee(O).i32(4).op(Op.i32Ne);
  c.get(O).i32(8).op(Op.i32Ne).op(Op.i32And).op(Op.brIf).uleb(0);
  c.i32(0).mem(Op.i32Load, 2, T.CUR).tee(C).i32(REGS_STRIDE).op(Op.i32Mul).set(XR);
  c.get(C).i32((STORE_SYNCED.length + 1) * 4).op(Op.i32Mul).set(SG);
  // at = now + (nBase + x[X_RUN]): Esp32P4's now + h.icount.
  c.i32(0).mem(Op.f64Load, 3, T.NOW);
  c.i32(0).mem(Op.i32Load, 2, T.NBASE).get(XR).mem(Op.i32Load, 2, REGS + X_RUN * 4).op(Op.i32Add);
  c.op(Op.f64ConvertI32s).tee(IC).op(Op.f64Add).set(AT);
  // Same as the last read: let JS count the pass (and park the core).
  c.get(SG).mem(Op.i32Load, 2, T.SIG).get(XR).mem(Op.i32Load, 2, REGS + X_PC * 4).op(Op.i32Ne);
  c.get(AT).get(C).i32(3).op(Op.i32Shl).mem(Op.f64Load, 3, T.LAST).op(Op.f64Sub);
  c.i32(0).mem(Op.f64Load, 3, T.GAP).op(Op.f64Le).op(Op.i32Eqz).op(Op.i32Or);
  STORE_SYNCED.forEach((k, i) => {
    c.get(SG).mem(Op.i32Load, 2, T.SIG + 4 * (i + 1)).get(XR).mem(Op.i32Load, 2, REGS + k * 4);
    c.op(Op.i32Ne).op(Op.i32Or);
  });
  c.op(Op.i32Eqz).op(Op.brIf).uleb(0);
  // A new signature: record it, reset the repeat count and park length.
  c.get(C).i32(3).op(Op.i32Shl).get(AT).mem(Op.f64Store, 3, T.LAST);
  c.get(SG).get(XR).mem(Op.i32Load, 2, REGS + X_PC * 4).mem(Op.i32Store, 2, T.SIG);
  STORE_SYNCED.forEach((k, i) => {
    c.get(SG).get(XR).mem(Op.i32Load, 2, REGS + k * 4).mem(Op.i32Store, 2, T.SIG + 4 * (i + 1));
  });
  c.get(C).i32(2).op(Op.i32Shl).tee(C).i32(0).mem(Op.i32Store, 2, T.REPEATS);
  c.get(C).i32(0).mem(Op.i32Store, 2, T.PARK);
  // value = floor(time / DIV) + unitBase[u], time = now (+ the core's instructions in a solo run).
  c.i32(0).mem(Op.f64Load, 3, T.NOW);
  c.get(IC).i32(0).mem(Op.f64Load, 3, T.SPEED).op(Op.f64Div).op(Op.f64Floor).op(Op.f64Add);
  c.i32(0).mem(Op.f64Load, 3, T.NOW).i32(0).mem(Op.i32Load, 2, T.MODE).i32(2).op(Op.i32Eq).op(Op.select);
  c.i32(0).mem(Op.f64Load, 3, T.DIV).op(Op.f64Div).op(Op.f64Floor);
  c.get(O).i32(8).op(Op.i32And).tee(O).mem(Op.f64Load, 3, T.UNIT).op(Op.f64Add);
  c.op(Op.i64TruncF64s).set(VAL);
  c.get(O).get(VAL).op(Op.i64Const).u8(32).op(Op.i64ShrS).op(Op.i32WrapI64).i32(0xfffff).op(Op.i32And);
  c.mem(Op.i32Store, 2, MIRROR + 0x40);
  c.get(O).get(VAL).op(Op.i32WrapI64).mem(Op.i32Store, 2, MIRROR + 0x44);
  c.get(A).i32(0).mem(Op.i32Load, 2, MIRROR_BASE).op(Op.i32Sub);
  c.get(V).i32(~(1 << 30)).op(Op.i32And).i32(1 << 29).op(Op.i32Or).mem(Op.i32Store, 2, MIRROR);
  c.op(Op.return);
  c.op(Op.end);
  c.get(A).get(V).op(Op.call).uleb(1);
  c.op(Op.end);
  return c;
}

/** The dispatcher: `run(r, pc) => pc`; budget and count are in x[X_BUDGET] and x[X_RUN]. */
function dispatcherModule(): Uint8Array {
  const b = new Bytes(512).bytes(MAGIC);
  b.section(
    1,
    new Bytes()
      .uleb(2)
      .bytes([0x60, 1, I32, 1, I32])
      .bytes([0x60, 2, I32, I32, 1, I32]),
  );
  const imp = new Bytes().uleb(2);
  imp.str('e').str('m').u8(2).u8(0).uleb(0);
  imp.str('e').str('t').u8(1).u8(0x70).u8(0).uleb(0);
  b.section(2, imp);
  b.section(3, new Bytes().uleb(1).uleb(1));
  b.section(7, new Bytes().uleb(1).str('run').u8(0).uleb(0));
  // params: r 0, pc 1; locals: previous pc 2, temporary 3, i 4, k 5
  const c = new Code();
  c.uleb(1).uleb(4).u8(I32);
  c.op(Op.block).u8(VOID);
  c.op(Op.loop).u8(VOID);
  slotBytes(c, 1);
  c.tee(4);
  c.mem(Op.i32Load, 2, TAGS).get(1).op(Op.i32Ne).op(Op.brIf).uleb(1);
  c.get(4).mem(Op.i32Load, 2, VALS).tee(5).op(Op.i32Eqz).op(Op.brIf).uleb(1);
  // Every WasmJit.sampleEvery dispatches: (previous pc, pc) into the ring.
  c.i32(0).i32(0).mem(Op.i32Load, 2, SAMPLE_LEFT).i32(1).op(Op.i32Sub).tee(3).mem(Op.i32Store, 2, SAMPLE_LEFT);
  c.get(3).op(Op.i32Eqz).op(Op.if).u8(VOID);
  c.i32(0).i32(WasmJit.sampleEvery).mem(Op.i32Store, 2, SAMPLE_LEFT);
  c.i32(0).mem(Op.i32Load, 2, SAMPLE_N).tee(3).i32(RING - 1).op(Op.i32And).i32(3).op(Op.i32Shl).tee(3).get(2).mem(Op.i32Store, 2, RING_AT);
  c.get(3).get(1).mem(Op.i32Store, 2, RING_AT + 4);
  c.i32(0).i32(0).mem(Op.i32Load, 2, SAMPLE_N).i32(1).op(Op.i32Add).mem(Op.i32Store, 2, SAMPLE_N);
  c.op(Op.end);
  c.get(1).set(2);
  c.get(0).get(4).mem(Op.i32Load, 2, ENTS).get(5).op(Op.callIndirect).uleb(1).uleb(0).set(1);
  c.get(0).mem(Op.i32Load, 2, X_RUN * 4).get(0).mem(Op.i32Load, 2, X_BUDGET * 4).op(Op.i32GeS).op(Op.brIf).uleb(1);
  c.i32(0).mem(Op.i32Load, 2, STOP).op(Op.brIf).uleb(1);
  c.op(Op.br).uleb(0);
  c.op(Op.end);
  c.op(Op.end);
  c.get(1);
  c.op(Op.end);
  b.section(10, new Bytes().uleb(1).uleb(c.n).bytes(c.view()));
  return b.view();
}

export class WasmJit {
  /** Entry pc -> its region and entry index. */
  private readonly blocks = new Map<number, { b: WBlock; e: number }>();
  /** Dispatch cache (views into the arena, read by the wasm dispatcher): pc tag, table index, entry. */
  readonly tags: Int32Array;
  readonly vals: Int32Array;
  readonly ents: Int32Array;
  readonly hitc = new Int32Array(CACHE_SIZE);
  private readonly rebuilds = new Map<number, number>();
  private readonly never = new Set<number>();
  private readonly mems = new Set<Mem>();
  /** Hot entry pc -> its group; sampled transfers between groups, by pair of entry ids. */
  private readonly groups = new Map<number, Group>();
  private readonly ids = new Map<number, number>();
  private readonly edges = new Map<number, number>();
  /** Samples already read from the ring. */
  private seen = 0;
  private readonly table: WebAssembly.Table;
  private readonly free: number[] = [];
  private nextIdx = 1;
  private readonly imports: WebAssembly.Imports;
  private readonly flags: Int32Array;
  /** Runs compiled blocks from `pc` (see dispatcherModule). */
  readonly run: (r: number, pc: number) => number;
  /** The hart in the dispatcher and its instruction count when it went in (for slow paths). */
  hart: Hart | null = null;
  nBase = 0;
  /** True while the dispatcher runs (slow paths are called from inside it then). */
  running = false;
  /** Regions compiled, and entries they held in all. */
  compiled = 0;
  compiledEntries = 0;
  invalidations = 0;

  constructor(
    readonly arena: Arena,
    private readonly bus: Bus,
  ) {
    this.flags = arena.i32;
    this.tags = new Int32Array(arena.buf, TAGS, CACHE_SIZE).fill(EMPTY);
    this.vals = new Int32Array(arena.buf, VALS, CACHE_SIZE);
    this.ents = new Int32Array(arena.buf, ENTS, CACHE_SIZE);
    this.flags[SAMPLE_LEFT >> 2] = WasmJit.sampleEvery;
    this.table = new WebAssembly.Table({ element: 'anyfunc', initial: 4096 });
    const sync = () => {
      const h = this.hart!;
      h.icount = this.nBase + h.x[X_RUN];
    };
    const after = () => {
      const h = this.hart!;
      if (h.clic.version !== h.clicSeen) this.flags[STOP >> 2] = 1;
    };
    this.imports = {
      e: {
        m: arena.memory,
        t: this.table,
        l8: (a: number) => {
          sync();
          const v = bus.read8(a);
          after();
          return v;
        },
        l16: (a: number) => {
          sync();
          const v = bus.read16(a);
          after();
          return v;
        },
        l32: 0,
        s8: (a: number, v: number) => {
          sync();
          bus.write8(a, v & 0xff);
          after();
        },
        s16: (a: number, v: number) => {
          sync();
          bus.write16(a, v & 0xffff);
          after();
        },
        s32: (a: number, v: number) => {
          sync();
          bus.write32(a, v);
          after();
        },
        cs: (ins: number, src: number) => {
          const h = this.hart!;
          sync();
          const v = h.csrOp(ins, src);
          // Most writes (mintthresh, mstatus.MIE in critical sections) unmask nothing: stop the
          // dispatcher only if an interrupt would be taken now.
          if (h.clic.version !== h.clicSeen && h.irqDue()) this.flags[STOP >> 2] = 1;
          return v;
        },
        am: (ins: number, a: number, b: number) => {
          const h = this.hart!;
          sync();
          const v = h.amo(ins, a, b);
          after();
          return v;
        },
        cw: (h: number) => {
          for (const m of arena.mems)
            if (h >= m.host && h < m.host + m.size) {
              bus.onCodeWrite?.(m, h - m.host);
              return;
            }
        },
      },
    };
    new Uint8Array(arena.buf, MIRROR_HOOKS, 0x400).fill(1);
    const loader = new WebAssembly.Instance(new WebAssembly.Module(loaderModule() as BufferSource), {
      e: {
        m: arena.memory,
        j: (a: number) => {
          sync();
          const v = bus.read32(a);
          after();
          return v;
        },
        k: this.imports.e.s32,
      },
    });
    (this.imports.e as Record<string, unknown>).l32 = loader.exports.l32;
    (this.imports.e as Record<string, unknown>).s32 = loader.exports.s32;
    const disp = new WebAssembly.Instance(new WebAssembly.Module(dispatcherModule() as BufferSource), {
      e: { m: arena.memory, t: this.table },
    });
    this.run = disp.exports.run as (r: number, pc: number) => number;
  }

  /**
   * Serves 32-bit reads of the I/O block at guest `base` (4 KB) from the arena: `place` moves the
   * block's registers to `r` (a view into the arena) and marks in `hooks` the words whose reads
   * must still call it (read hooks), now and as hooks are added. Blocks read such words without
   * leaving wasm: pico-386's x86 core latches and reads the system timer 2.75M times a second.
   * One block at a time; mirroring another one first hands the last one back to JS.
   */
  mirror(base: number, place: (r: Uint32Array, hooks: Uint8Array) => void) {
    const hooks = new Uint8Array(this.arena.buf, MIRROR_HOOKS, 0x400);
    hooks.fill(1);
    this.flags[MIRROR_BASE >> 2] = base;
    place(new Uint32Array(this.arena.buf, MIRROR, 0x400), hooks);
  }

  /** Runs blocks for `h` from `pc`; returns the next pc and leaves the count in h.x[X_RUN]. */
  exec(h: Hart, r: number, pc: number, budget: number, nBase: number): number {
    if (this.flags[SAMPLE_N >> 2] !== this.seen) this.drain();
    this.hart = h;
    this.nBase = nBase;
    this.flags[STOP >> 2] = 0;
    h.x[X_RUN] = 0;
    h.x[X_BUDGET] = budget;
    this.flags[TIMER.NBASE >> 2] = nBase;
    this.running = true;
    const next = this.run(r, pc);
    this.running = false;
    return next;
  }


  /** Points slot `i` at `pc`; returns its region's table index, or 0. */
  fill(i: number, pc: number): number {
    const b = this.blocks.get(pc);
    this.tags[i] = pc;
    const k = b ? b.b.idx : 0;
    this.vals[i] = k;
    this.ents[i] = b ? b.e : 0;
    this.hitc[i] = k === 0 && this.never.has(pc) ? -1 : 0;
    return k;
  }

  /** Counts a visit to a block start with no block; compiles it once hot (returns its index). */
  visit(i: number, pc: number, bus: Bus): number {
    const h = this.hitc[i];
    if (h < 0) return 0;
    if (h + 1 < HOT) {
      this.hitc[i] = h + 1;
      return 0;
    }
    if (this.never.has(pc) || !this.add(pc, bus)) {
      this.never.add(pc);
      this.hitc[i] = -1;
      return 0;
    }
    return this.fill(i, pc);
  }

  /** The region holding entry `pc`, if any. */
  lookup(pc: number): WBlock | null {
    return this.blocks.get(pc)?.b ?? null;
  }

  /** Compiles hot entry `pc`: alone, or with its group if that grew enough since it was built. */
  private add(pc: number, bus: Bus): boolean {
    const pg = bus.page(pc);
    if (!pg || pc & 1 || pg.m.host < 0 || !startable(pg.m.u16, pg.base + (pc & 0xffff))) return false;
    let g = this.groups.get(pc);
    if (!g) this.groups.set(pc, (g = { hot: new Set(), built: 0 }));
    g.hot.add(pc);
    if (g.hot.size > 1 && this.build(g)) return true;
    const b = this.compile([pc], bus);
    if (!b) {
      g.hot.delete(pc);
      this.groups.delete(pc);
      return false;
    }
    this.install(b);
    return true;
  }

  /** Rebuilds group `g` as one region if it grew by half since its last build; true if it did. */
  private build(g: Group): boolean {
    if (!WasmJit.regions || g.hot.size - g.built < Math.max(1, g.built >> 1)) return false;
    const entries = [...g.hot];
    const b = this.compile(entries, this.bus);
    if (!b) return false;
    for (const e of entries) {
      const old = this.blocks.get(e);
      if (old) this.drop(old.b);
    }
    this.install(b);
    g.built = entries.length;
    return true;
  }

  /** Reads the dispatcher's samples: merges groups that transfer to each other, rebuilds them. */
  private drain() {
    const end = this.flags[SAMPLE_N >> 2];
    let i = ((end - this.seen) | 0) > RING ? (end - RING) | 0 : this.seen;
    this.seen = end;
    const ring = this.flags;
    const dirty = new Set<Group>();
    for (; i !== end; i = (i + 1) | 0) {
      const o = (RING_AT >> 2) + (i & (RING - 1)) * 2;
      const a = ring[o];
      const b = ring[o + 1];
      if (a === b) continue;
      const ga = this.groups.get(a);
      const gb = this.groups.get(b);
      if (!ga || !gb || ga === gb || ga.hot.size + gb.hot.size > WasmJit.groupMax) continue;
      const k = this.id(Math.min(a, b)) * 0x200000 + this.id(Math.max(a, b));
      const w = (this.edges.get(k) ?? 0) + 1;
      if (w < WasmJit.mergeAt) {
        this.edges.set(k, w);
        continue;
      }
      this.edges.delete(k);
      const [big, small] = ga.hot.size >= gb.hot.size ? [ga, gb] : [gb, ga];
      for (const pc of small.hot) {
        big.hot.add(pc);
        this.groups.set(pc, big);
      }
      big.built = Math.max(big.built, small.built);
      dirty.delete(small);
      dirty.add(big);
    }
    for (const g of dirty) this.build(g);
  }

  private id(pc: number): number {
    let k = this.ids.get(pc);
    if (k === undefined) this.ids.set(pc, (k = this.ids.size));
    return k;
  }

  private install(b: WBlock) {
    for (let e = 0; e < b.entries.length; e++) {
      const pc = b.entries[e];
      this.blocks.set(pc, { b, e });
      const i = slotOf(pc);
      if (this.tags[i] === pc) {
        this.vals[i] = b.idx;
        this.ents[i] = e;
      }
    }
    this.mark(b);
  }

  /** Unlinks region `b` (its entries go back to the interpreter until rebuilt). */
  private drop(b: WBlock) {
    if (this.table.get(b.idx) === null) return;
    for (const pc of b.entries) {
      if (this.blocks.get(pc)?.b === b) this.blocks.delete(pc);
      const i = slotOf(pc);
      if (this.tags[i] === pc) {
        this.vals[i] = 0;
        this.ents[i] = 0;
      }
    }
    this.table.set(b.idx, null);
    this.free.push(b.idx);
  }

  flush() {
    for (const { b } of this.blocks.values()) this.drop(b);
    this.blocks.clear();
    this.groups.clear();
    this.edges.clear();
    this.seen = this.flags[SAMPLE_N >> 2];
    this.tags.fill(EMPTY);
    this.vals.fill(0);
    this.ents.fill(0);
    for (const m of this.mems) m.code.fill(0);
    this.mems.clear();
  }

  invalidate(mem: Mem, off: number) {
    const chunk = off >>> CODE_SHIFT;
    const lo = mem.host + (chunk << CODE_SHIFT);
    const hi = lo + (1 << CODE_SHIFT);
    const hit = new Set<WBlock>();
    for (const { b } of this.blocks.values()) if (overlaps(b, lo, hi)) hit.add(b);
    for (const b of hit) {
      this.drop(b);
      this.invalidations++;
      for (const pc of b.entries) {
        const g = this.groups.get(pc);
        if (g) {
          g.hot.delete(pc);
          g.built = Math.min(g.built, g.hot.size);
          this.groups.delete(pc);
        }
        const r = (this.rebuilds.get(pc) ?? 0) + 1;
        this.rebuilds.set(pc, r);
        if (r >= MAX_REBUILDS) this.never.add(pc);
        const i = slotOf(pc);
        if (this.tags[i] === pc) this.hitc[i] = r >= MAX_REBUILDS ? -1 : 0;
      }
    }
    mem.code[chunk] = 0;
    const live = new Set<WBlock>();
    for (const { b } of this.blocks.values()) if (overlaps(b, lo, hi)) live.add(b);
    for (const b of live) this.mark(b);
  }

  private mark(b: WBlock) {
    const s = b.segs;
    for (let i = 0; i < s.length; i += 2) {
      const m = this.memAt(s[i]);
      for (let c = (s[i] - m.host) >>> CODE_SHIFT; c <= (s[i + 1] - 1 - m.host) >>> CODE_SHIFT; c++) m.code[c] = 1;
      this.mems.add(m);
    }
  }

  /** The Mem holding arena address `h`. */
  private memAt(h: number): Mem {
    for (const m of this.arena.mems) if (h >= m.host && h < m.host + m.size) return m;
    throw new Error(`no Mem at ${h}`);
  }

  private allocIdx(): number {
    const k = this.free.pop();
    if (k !== undefined) return k;
    if (this.nextIdx >= this.table.length) this.table.grow(this.table.length);
    return this.nextIdx++;
  }

  /** Compiles a region for `entries` (all startable when they got hot; they may be in several Mems). */
  /** Wall time spent compiling regions (ms), so a host's pacing can tell it from running them. */
  compileMs = 0;

  private compile(entries: number[], bus: Bus): WBlock | null {
    const t = performance.now();
    try {
      return this.compileRegion(entries, bus);
    } finally {
      this.compileMs += performance.now() - t;
    }
  }

  private compileRegion(entries: number[], bus: Bus): WBlock | null {
    const mem = bus.page(entries[0])!.m;
    const idx = this.allocIdx();
    const g = new Gen(entries, idx);
    const segs: number[] = [];
    let total = 0;
    for (let e = 0; e < entries.length; e++) {
      const pc = entries[e];
      const pg = bus.page(pc);
      // The page may have been remapped since the entry got hot: leave the entry out.
      g.begin(e);
      if (!pg || pg.m.host < 0 || !startable(pg.m.u16, pg.base + (pc & 0xffff))) {
        g.goto(0, pc, true);
        continue;
      }
      const u16 = pg.m.u16;
      const base = pg.m.host + pg.base - (pc & ~0xffff);
      const first = segs.length;
      let p = pc;
      let n = 0;
      let seg = pc;
      const seen = new Set<number>();
      for (;;) {
        const po = p & 0xffff;
        // A 4-byte instruction in the page's last halfword straddles into the next page: stop there.
        const straddles = po === 0xfffe && (u16[(pg.base + po) >>> 1] & 3) === 3;
        if (n >= MAX_INSNS || ((p ^ pc) & ~0xffff) !== 0 || straddles || seen.has(p)) {
          g.goto(n, p);
          break;
        }
        seen.add(p);
        const o = pg.base + po;
        const lo = u16[o >>> 1];
        let ins: number;
        let len = 4;
        if ((lo & 3) !== 3) {
          ins = cexp[lo];
          len = 2;
        } else ins = lo | (u16[(o >>> 1) + 1] << 16);
        const op = ins & 0x7f;
        const next = (p + len) | 0;
        if (op === 0x6f) {
          const rd = (ins >> 7) & 31;
          const imm = ((ins >> 11) & 0xfff00000) | (ins & 0xff000) | ((ins >> 9) & 0x800) | ((ins >> 20) & 0x7fe);
          const t = (p + imm) | 0;
          if (rd) g.setConst(rd, next);
          n++;
          if (((t ^ pc) & ~0xffff) !== 0 || n >= MAX_INSNS || seen.has(t)) {
            g.goto(n, t);
            p = next;
            break;
          }
          segs.push(seg, next);
          seg = p = t;
          continue;
        }
        if (op === 0x63) {
          const f3 = (ins >> 12) & 7;
          if (f3 === 2 || f3 === 3) {
            g.goto(n, p);
            break;
          }
          const t = (p + (((ins >> 19) & 0xfffff000) | ((ins << 4) & 0x800) | ((ins >> 20) & 0x7e0) | ((ins >> 7) & 0x1e))) | 0;
          n++;
          g.branch(f3, (ins >> 15) & 31, (ins >> 20) & 31, n, t);
          p = next;
          continue;
        }
        if (ins === 0 || !g.insn(ins, p, len, n + 1)) {
          g.goto(n, p);
          break;
        }
        n++;
        p = next;
        if (op === 0x67) break;
      }
      segs.push(seg, p);
      for (let i = first; i < segs.length; i++) segs[i] += base;
      total += n;
    }
    let fn: WebAssembly.ExportValue;
    try {
      const inst = new WebAssembly.Instance(new WebAssembly.Module(g.module() as BufferSource), this.imports);
      fn = inst.exports.f;
    } catch (e) {
      this.free.push(idx);
      if (WasmJit.debug) throw e;
      return null;
    }
    this.table.set(idx, fn);
    let start = Infinity;
    let end = 0;
    for (let i = 0; i < segs.length; i += 2) {
      start = Math.min(start, segs[i]);
      end = Math.max(end, segs[i + 1]);
    }
    this.compiled++;
    this.compiledEntries += entries.length;
    return { idx, entries, n: total, mem, start, end, segs };
  }

  /**
   * Regions are formed by affinity: the dispatcher samples one dispatch in sampleEvery (the entry it
   * called and the one before it), and two entries' groups merge once mergeAt samples saw a
   * transfer between them, while the merged group holds at most groupMax entries. Grouping by
   * address (a 64 KB window of one Mem) left most transfers between regions: pico-386's hot paths
   * call between flash, L2 RAM and ROM. Affinity cut its dispatches about 4x and wall time 20-25%.
   */
  static sampleEvery = 128;
  static mergeAt = 16;
  static groupMax = 64;

  /** Hot entries are rebuilt into regions by affinity (off: every entry is compiled alone). */
  static regions = true;

  /** Rethrow wasm compile errors instead of falling back to the interpreter (tests). */
  static debug = false;
}

/** True if the instruction at host offset `o` of `u16` can begin a trace. */
function startable(u16: Uint16Array, o: number): boolean {
  if ((o & 0xffff) === 0xfffe && (u16[o >>> 1] & 3) === 3) return false;
  const lo = u16[o >>> 1];
  const ins = (lo & 3) !== 3 ? cexp[lo] : lo | (u16[(o >>> 1) + 1] << 16);
  if (ins === 0) return false;
  const f3 = (ins >> 12) & 7;
  switch (ins & 0x7f) {
    case 0x6f:
      return true;
    case 0x63:
      return f3 !== 2 && f3 !== 3;
  }
  return compilable(ins);
}

/** True if Gen.insn compiles `ins` (not JAL / branches, which the trace loop handles). */
function compilable(ins: number): boolean {
  const f3 = (ins >> 12) & 7;
  switch (ins & 0x7f) {
    case 0x37:
    case 0x17:
    case 0x67:
    case 0x13:
    case 0x0f:
      return true;
    case 0x03:
      return (f3 & 3) !== 3 && f3 !== 6 && f3 !== 7;
    case 0x23:
      return f3 <= 2;
    case 0x33: {
      const f7 = ins >>> 25;
      return f7 === 0 || f7 === 1 || f7 === 0x20 || ((ins >> 7) & 31) === 0;
    }
    case 0x73:
      return (f3 & 3) !== 0 && csrCompilable(ins >>> 20);
    case 0x2f:
      return f3 === 2 && AMO_OPS[ins >>> 27] === 1;
  }
  return false;
}

/**
 * Emits one region function. Its body:
 *
 *     block $out
 *       loop $top
 *         block $bK-1 ... block $b0  (br_table on the entry index)  end  trace 0 ... end  trace K-1
 *       end
 *     end
 *     store the written registers and the count; return LT
 *
 * A trace exit to another entry of the region sets the entry index and branches to $top (budget
 * and STOP allowing); any other exit leaves its target in LT and branches to $out.
 */
class Gen {
  private readonly c = new Code(4096);
  /** Guest registers read before written on some path (loaded on entry), and ever written. */
  private readonly read = new Uint8Array(32);
  private readonly written = new Uint8Array(32);
  /** Written so far in the current trace (a read of one of these needs no load). */
  private readonly wnow = new Uint8Array(32);
  private readonly index = new Map<number, number>();
  private readonly k: number;
  /** Current trace, and the `if`s open in it. */
  private e = 0;
  private depth = 0;

  constructor(
    entries: number[],
    private readonly self: number,
  ) {
    this.k = entries.length;
    for (let i = 0; i < entries.length; i++) this.index.set(entries[i], i);
    const c = this.c;
    c.op(Op.block).u8(VOID);
    c.op(Op.loop).u8(VOID);
    for (let i = 0; i < this.k; i++) c.op(Op.block).u8(VOID);
    c.get(LS).op(Op.brTable).uleb(this.k);
    for (let i = 0; i < this.k; i++) c.uleb(i);
    c.uleb(0);
  }

  /** Starts trace `e` (closes the block its br_table arm lands after). */
  begin(e: number) {
    this.c.op(Op.end);
    this.e = e;
    this.depth = 0;
    this.wnow.fill(0);
  }

  private get toTop() {
    return this.k - 1 - this.e + this.depth;
  }

  private get toOut() {
    return this.k - this.e + this.depth;
  }

  /** Pushes x[k]. */
  private x(k: number) {
    if (k === 0) this.c.i32(0);
    else {
      if (!this.wnow[k]) this.read[k] = 1;
      this.c.get(reg(k));
    }
  }

  /** Pops into x[k] (drops it for x0). */
  private wr(k: number) {
    if (k === 0) this.c.op(Op.drop);
    else {
      this.written[k] = 1;
      this.wnow[k] = 1;
      this.c.set(reg(k));
    }
  }

  setConst(k: number, v: number) {
    this.c.i32(v);
    this.wr(k);
  }

  /** Before a call out: the count so far, for the slow path's clock. */
  private sync() {
    this.c.get(LR).get(LN).mem(Op.i32Store, 2, X_RUN * 4);
  }

  /** Pushes "budget spent or STOP set". */
  private mustLeave() {
    const c = this.c;
    c.get(LN).get(LBUD).op(Op.i32GeS);
    c.i32(0).mem(Op.i32Load, 2, STOP).op(Op.i32Or);
  }

  /**
   * Adds `n` to the count and goes on at `pc`: in this region if it is an entry (and `out` isn't
   * set), else out.
   */
  goto(n: number, pc: number, out = false) {
    const c = this.c;
    if (n) c.get(LN).i32(n).op(Op.i32Add).set(LN);
    c.i32(pc).set(LT);
    const j = out ? undefined : this.index.get(pc);
    if (j !== undefined) {
      this.mustLeave();
      c.op(Op.i32Eqz).op(Op.if).u8(VOID);
      c.i32(j).set(LS).op(Op.br).uleb(this.toTop + 1);
      c.op(Op.end);
    }
    c.op(Op.br).uleb(this.toOut);
  }

  /** As goto, to the pc in LT. */
  private gotoDynamic(n: number) {
    const c = this.c;
    c.get(LN).i32(n).op(Op.i32Add).set(LN);
    slotBytes(c, LT);
    c.tee(LH).mem(Op.i32Load, 2, TAGS).get(LT).op(Op.i32Eq);
    c.get(LH).mem(Op.i32Load, 2, VALS).i32(this.self).op(Op.i32Eq).op(Op.i32And);
    c.op(Op.if).u8(VOID);
    this.mustLeave();
    c.op(Op.i32Eqz).op(Op.if).u8(VOID);
    c.get(LH).mem(Op.i32Load, 2, ENTS).set(LS).op(Op.br).uleb(this.toTop + 2);
    c.op(Op.end);
    c.op(Op.end);
    c.op(Op.br).uleb(this.toOut);
  }

  branch(f3: number, rs1: number, rs2: number, n: number, t: number) {
    const c = this.c;
    this.x(rs1);
    this.x(rs2);
    c.op([Op.i32Eq, Op.i32Ne, 0, 0, Op.i32LtS, Op.i32GeS, Op.i32LtU, Op.i32GeU][f3]);
    c.op(Op.if).u8(VOID);
    this.depth++;
    this.goto(n, t);
    this.depth--;
    c.op(Op.end);
  }

  /** Effective address rs1 + imm into LT, then the page-table entry from `table` into LD. */
  private addr(rs1: number, imm: number, table: number) {
    const c = this.c;
    this.x(rs1);
    if (imm) c.i32(imm).op(Op.i32Add);
    c.tee(LT).i32(16).op(Op.i32ShrU).i32(2).op(Op.i32Shl).mem(Op.i32Load, 2, table).set(LD);
  }

  /** Emits one instruction; false if it is left to the interpreter. */
  insn(ins: number, pc: number, len: number, k: number): boolean {
    if (!compilable(ins)) return false;
    const c = this.c;
    const rd = (ins >> 7) & 31;
    const rs1 = (ins >> 15) & 31;
    const rs2 = (ins >> 20) & 31;
    const f3 = (ins >> 12) & 7;
    const next = (pc + len) | 0;
    switch (ins & 0x7f) {
      case 0x37:
        if (rd) this.setConst(rd, ins & 0xfffff000);
        return true;
      case 0x17:
        if (rd) this.setConst(rd, (pc + (ins & 0xfffff000)) | 0);
        return true;
      case 0x67:
        this.x(rs1);
        c.i32(ins >> 20).op(Op.i32Add).i32(-2).op(Op.i32And).set(LT);
        if (rd) this.setConst(rd, next);
        this.gotoDynamic(k);
        return true;
      case 0x03: {
        const size = f3 & 3;
        this.addr(rs1, ins >> 20, PT);
        c.get(LD);
        if (size) c.get(LT).op(Op.i32Or).i32((1 << size) - 1).op(Op.i32And);
        else c.i32(1).op(Op.i32And);
        c.op(Op.i32Eqz).op(Op.if).u8(I32);
        c.get(LT).get(LD).op(Op.i32Add);
        c.mem([Op.i32Load8s, Op.i32Load16s, Op.i32Load, 0, Op.i32Load8u, Op.i32Load16u][f3], size, 0);
        c.op(Op.else);
        this.sync();
        c.get(LT).op(Op.call).uleb([F_LD8, F_LD16, F_LD32][size]);
        if (f3 === 0) c.op(Op.i32Extend8s);
        else if (f3 === 1) c.op(Op.i32Extend16s);
        c.op(Op.end);
        this.wr(rd);
        return true;
      }
      case 0x23: {
        const imm = ((ins >> 20) & ~31) | ((ins >> 7) & 31);
        this.addr(rs1, imm, WPT);
        c.get(LD);
        if (f3) c.get(LT).op(Op.i32Or);
        c.i32(0).mem(Op.i32Load, 2, WATCH).op(Op.i32Or);
        c.i32(f3 ? (1 << f3) - 1 : 1).op(Op.i32And);
        c.op(Op.i32Eqz).op(Op.if).u8(VOID);
        c.get(LT).get(LD).op(Op.i32Add).tee(LH);
        this.x(rs2);
        c.mem([Op.i32Store8, Op.i32Store16, Op.i32Store][f3], f3, 0);
        c.get(LH).i32(CODE_SHIFT).op(Op.i32ShrU).mem(Op.i32Load8u, 0, CODEMAP);
        c.op(Op.if).u8(VOID).get(LH).op(Op.call).uleb(F_CW).op(Op.end);
        c.op(Op.else);
        this.sync();
        for (const k of STORE_SYNCED) {
          c.get(LR);
          this.x(k);
          c.mem(Op.i32Store, 2, k * 4);
        }
        c.get(LR).i32(pc).mem(Op.i32Store, 2, X_PC * 4);
        c.get(LT);
        this.x(rs2);
        c.op(Op.call).uleb([F_ST8, F_ST16, F_ST32][f3]);
        c.op(Op.end);
        return true;
      }
      case 0x13: {
        if (!rd) return true;
        const imm = ins >> 20;
        this.x(rs1);
        switch (f3) {
          case 0:
            if (imm) c.i32(imm).op(Op.i32Add);
            break;
          case 1:
            c.i32(imm & 31).op(Op.i32Shl);
            break;
          case 2:
            c.i32(imm).op(Op.i32LtS);
            break;
          case 3:
            c.i32(imm).op(Op.i32LtU);
            break;
          case 4:
            c.i32(imm).op(Op.i32Xor);
            break;
          case 5:
            c.i32(imm & 31).op(imm & 0x400 ? Op.i32ShrS : Op.i32ShrU);
            break;
          case 6:
            c.i32(imm).op(Op.i32Or);
            break;
          default:
            c.i32(imm).op(Op.i32And);
        }
        this.wr(rd);
        return true;
      }
      case 0x33: {
        const f7 = ins >>> 25;
        if (!rd) return true;
        if (f7 === 1) {
          this.x(rs1);
          c.set(LA);
          this.x(rs2);
          c.set(LB);
          this.mulDiv(f3);
          this.wr(rd);
          return true;
        }
        this.x(rs1);
        this.x(rs2);
        switch (f3) {
          case 0:
            c.op(f7 ? Op.i32Sub : Op.i32Add);
            break;
          case 1:
            c.op(Op.i32Shl);
            break;
          case 2:
            c.op(Op.i32LtS);
            break;
          case 3:
            c.op(Op.i32LtU);
            break;
          case 4:
            c.op(Op.i32Xor);
            break;
          case 5:
            c.op(f7 ? Op.i32ShrS : Op.i32ShrU);
            break;
          case 6:
            c.op(Op.i32Or);
            break;
          default:
            c.op(Op.i32And);
        }
        this.wr(rd);
        return true;
      }
      case 0x0f:
        return true;
      case 0x73: {
        // CSR access, through the hart; an exit after it if it made an interrupt due.
        this.sync();
        c.i32(ins);
        if (f3 & 4) c.i32(rs1);
        else this.x(rs1);
        c.op(Op.call).uleb(F_CSR);
        this.wr(rd);
        c.i32(0).mem(Op.i32Load, 2, STOP).op(Op.if).u8(VOID);
        this.depth++;
        this.goto(k, next);
        this.depth--;
        c.op(Op.end);
        return true;
      }
      case 0x2f:
        this.sync();
        c.i32(ins);
        this.x(rs1);
        if (ins >>> 27 === 2) c.i32(0);
        else this.x(rs2);
        c.op(Op.call).uleb(F_AMO);
        this.wr(rd);
        return true;
    }
    return false;
  }

  /** M extension op `f3` on LA, LB; leaves the result on the stack. */
  private mulDiv(f3: number) {
    const c = this.c;
    const hi = (sa: boolean, sb: boolean) => {
      c.get(LA).op(sa ? Op.i64ExtendI32s : Op.i64ExtendI32u);
      c.get(LB).op(sb ? Op.i64ExtendI32s : Op.i64ExtendI32u);
      c.op(Op.i64Mul).u8(0x42).sleb(32).op(Op.i64ShrU).op(Op.i32WrapI64);
    };
    switch (f3) {
      case 0:
        c.get(LA).get(LB).op(Op.i32Mul);
        return;
      case 1:
        return hi(true, true);
      case 2:
        return hi(true, false);
      case 3:
        return hi(false, false);
      case 4:
        // b == 0 ? -1 : a == MIN && b == -1 ? a : a / b
        c.get(LB).op(Op.i32Eqz).op(Op.if).u8(I32).i32(-1).op(Op.else);
        c.get(LA).i32(-2147483648).op(Op.i32Eq).get(LB).i32(-1).op(Op.i32Eq).op(Op.i32And);
        c.op(Op.if).u8(I32).get(LA).op(Op.else).get(LA).get(LB).op(Op.i32DivS).op(Op.end);
        c.op(Op.end);
        return;
      case 5:
        c.get(LB).op(Op.i32Eqz).op(Op.if).u8(I32).i32(-1).op(Op.else).get(LA).get(LB).op(Op.i32DivU).op(Op.end);
        return;
      case 6:
        // rem_s does not trap on MIN % -1 (it gives 0, as RISC-V wants).
        c.get(LB).op(Op.i32Eqz).op(Op.if).u8(I32).get(LA).op(Op.else).get(LA).get(LB).op(Op.i32RemS).op(Op.end);
        return;
      default:
        c.get(LB).op(Op.i32Eqz).op(Op.if).u8(I32).get(LA).op(Op.else).get(LA).get(LB).op(Op.i32RemU).op(Op.end);
    }
  }

  /** The finished module: entry loads, the body, the exit stores, and the function's end. */
  module(): Uint8Array {
    const pre = new Code(512);
    pre.uleb(1).uleb(NTEMP - 1 + 31).u8(I32);
    for (let k = 1; k < 32; k++) if (this.read[k] || this.written[k]) pre.get(LR).mem(Op.i32Load, 2, k * 4).set(reg(k));
    pre.get(LR).mem(Op.i32Load, 2, X_RUN * 4).set(LN);
    pre.get(LR).mem(Op.i32Load, 2, X_BUDGET * 4).set(LBUD);
    const post = new Code(512);
    post.op(Op.end); // loop $top (every trace ends in a branch: never falls out)
    post.op(Op.end); // block $out
    for (let k = 1; k < 32; k++) if (this.written[k]) post.get(LR).get(reg(k)).mem(Op.i32Store, 2, k * 4);
    post.get(LR).get(LN).mem(Op.i32Store, 2, X_RUN * 4);
    post.get(LT).op(Op.end);
    const size = pre.n + this.c.n + post.n;
    const out = new Bytes(BLOCK_HEAD.length + size + 16).bytes(BLOCK_HEAD);
    out.u8(10);
    const body = new Bytes(size + 8).uleb(1).uleb(size).bytes(pre.view()).bytes(this.c.view()).bytes(post.view());
    out.uleb(body.n).bytes(body.view());
    return out.view();
  }
}
