/**
 * picocalcemu: a basic-block JIT for the RP2040's Cortex-M0+ cores.
 *
 * Hot Thumb code is translated into JavaScript functions (compiled by the host engine) that keep
 * registers and flags in locals, access SRAM and flash inline and compute only the flags that are
 * read before being overwritten. Blocks end at a branch, at an instruction the JIT leaves to the
 * interpreter (system instructions, WFE/WFI, breakpoints...) or after MAX_INSNS instructions; a
 * block whose branch targets its own start loops inside its function until the cycle budget runs
 * out. Semantics, cycle counts and memory side effects follow CortexM0Core.executeInstruction
 * exactly; the only differences are the granularity of interrupt checks and clock ticks (once per
 * block instead of once per instruction).
 *
 * Code in SRAM is tracked per 256-byte page (RP2040.codePages): a store into a page holding code
 * invalidates the blocks it overlaps. Flash changes (program/erase, firmware loads) drop every
 * flash block.
 */
import type { CortexM0Core } from '../cortex-m0-core.js';
import { FLASH_START_ADDRESS, RAM_START_ADDRESS, type RP2040 } from '../rp2040.js';

const FN = 1;
const FZ = 2;
const FC = 4;
const FV = 8;
const FALL = 15;

/** Executions of a block start before it is compiled. */
const HOT = 24;
/** Longest block, in instructions. */
const MAX_INSNS = 64;

/**
 * A compiled block: runs from its start and returns the cycles taken. `depth` counts blocks
 * that called this one directly (M33Jit chains blocks; see M0Jit.lnk).
 */
type BlockFn = (core: CortexM0Core, limit: number, depth?: number) => number;


export interface Block {
  fn: BlockFn | null; // null: the first instruction is left to the interpreter
  start: number;
  /** Code the block was built from, as [from, to) address pairs (a trace spans several). */
  spans: number[];
  valid: boolean;
  /** The block that last ran after this one, and the PC it started at (a one-entry link cache). */
  succPc: number;
  succ: Block | null;
  /** When it was compiled (M33Jit: a count of compiles, to tell it from later recompiles). */
  serial?: number;
}

export const NEVER: Block = { fn: null, start: 0, spans: [], valid: true, succPc: -1, succ: null };

interface Page {
  blocks: (Block | undefined)[];
  hits: Uint8Array;
}

/** A 4 KB-paged table of blocks and hit counters over one memory region. */
class Region {
  pages: (Page | undefined)[];
  constructor(
    readonly base: number,
    readonly size: number,
  ) {
    this.pages = new Array(Math.ceil(size / 4096));
  }
  page(offset: number) {
    let p = this.pages[offset >>> 12];
    if (!p) p = this.pages[offset >>> 12] = { blocks: new Array(2048), hits: new Uint8Array(2048) };
    return p;
  }
  clear() {
    this.pages = new Array(this.pages.length);
  }
}

interface Insn {
  pc: number;
  op: number;
  op2: number;
  size: number;
  tag: string;
  fr: number; // flags read
  fw: number; // flags written
  term: boolean;
  liveOut: number;
  /** A terminator the trace continues past: where it goes next (-1: it ends the block). */
  follow: number;
  /** For a followed return (bx / pop pc): the address the traced call pushed. */
  ret: number;
}

/** Classifies an opcode the way executeInstruction's if-chain does; null = interpreter only. */
function classify(op: number, op2: number): [string, number, number, number, boolean] | null {
  // [tag, size, flagsRead, flagsWritten, terminator]
  const NZCV = FALL;
  if (op >> 6 === 0b0100000101) return ['adcs', 2, FC, NZCV, false];
  if (op >> 11 === 0b10101) return ['addrsp', 2, 0, 0, false];
  if (op >> 7 === 0b101100000) return ['addsp', 2, 0, 0, false];
  if (op >> 9 === 0b0001110) return ['adds1', 2, 0, NZCV, false];
  if (op >> 11 === 0b00110) return ['adds2', 2, 0, NZCV, false];
  if (op >> 9 === 0b0001100) return ['addsr', 2, 0, NZCV, false];
  if (op >> 8 === 0b01000100) {
    const Rdn = ((op & 0x80) >> 4) | (op & 0x7);
    return ['addhi', 2, 0, 0, Rdn === 15];
  }
  if (op >> 11 === 0b10100) return ['adr', 2, 0, 0, false];
  if (op >> 6 === 0b0100000000) return ['ands', 2, 0, FN | FZ, false];
  if (op >> 11 === 0b00010) return ['asrsi', 2, 0, FN | FZ | FC, false];
  if (op >> 6 === 0b0100000100) return ['asrsr', 2, FC, FN | FZ | FC, false];
  if (op >> 12 === 0b1101 && ((op >> 9) & 0x7) !== 0b111) {
    return ['bcond', 2, condFlags((op >> 8) & 0xf), 0, true];
  }
  if (op >> 11 === 0b11100) return ['b', 2, 0, 0, true];
  if (op >> 6 === 0b0100001110) return ['bics', 2, 0, FN | FZ, false];
  if (op >> 8 === 0b10111110) return null; // BKPT
  if (op >> 11 === 0b11110 && op2 >> 14 === 0b11 && ((op2 >> 12) & 0x1) == 1) {
    return ['bl', 4, 0, 0, true];
  }
  if (op >> 7 === 0b010001111 && (op & 0x7) === 0) return ['blx', 2, 0, 0, true];
  if (op >> 7 === 0b010001110 && (op & 0x7) === 0) return ['bx', 2, 0, 0, true];
  if (op >> 6 === 0b0100001011) return ['cmn', 2, 0, NZCV, false];
  if (op >> 11 === 0b00101) return ['cmpi', 2, 0, NZCV, false];
  if (op >> 6 === 0b0100001010) return ['cmpr', 2, 0, NZCV, false];
  if (op >> 8 === 0b01000101) return ['cmphi', 2, 0, NZCV, false];
  if (op === 0xb672 || op === 0xb662) return null; // CPSID / CPSIE
  if (op === 0xf3bf && ((op2 & 0xfff0) === 0x8f50 || (op2 & 0xfff0) === 0x8f40)) {
    return ['barrier', 4, 0, 0, false];
  }
  if (op >> 6 === 0b0100000001) return ['eors', 2, 0, FN | FZ, false];
  if (op === 0xf3bf && (op2 & 0xfff0) === 0x8f60) return ['barrier', 4, 0, 0, false];
  if (op >> 11 === 0b11001) return ['ldmia', 2, 0, 0, false];
  if (op >> 11 === 0b01101) return ['ldri', 2, 0, 0, false];
  if (op >> 11 === 0b10011) return ['ldrsp', 2, 0, 0, false];
  if (op >> 11 === 0b01001) return ['ldrlit', 2, 0, 0, false];
  if (op >> 9 === 0b0101100) return ['ldrr', 2, 0, 0, false];
  if (op >> 11 === 0b01111) return ['ldrbi', 2, 0, 0, false];
  if (op >> 9 === 0b0101110) return ['ldrbr', 2, 0, 0, false];
  if (op >> 11 === 0b10001) return ['ldrhi', 2, 0, 0, false];
  if (op >> 9 === 0b0101101) return ['ldrhr', 2, 0, 0, false];
  if (op >> 9 === 0b0101011) return ['ldrsb', 2, 0, 0, false];
  if (op >> 9 === 0b0101111) return ['ldrsh', 2, 0, 0, false];
  if (op >> 11 === 0b00000) {
    const imm5 = (op >> 6) & 0x1f;
    return ['lslsi', 2, 0, imm5 ? FN | FZ | FC : FN | FZ, false];
  }
  if (op >> 6 === 0b0100000010) return ['lslsr', 2, FC, FN | FZ | FC, false];
  if (op >> 11 === 0b00001) return ['lsrsi', 2, 0, FN | FZ | FC, false];
  if (op >> 6 === 0b0100000011) return ['lsrsr', 2, FC, FN | FZ | FC, false];
  if (op >> 8 === 0b01000110) {
    const Rd = ((op >> 4) & 0x8) | (op & 0x7);
    return ['mov', 2, 0, 0, Rd === 15];
  }
  if (op >> 11 === 0b00100) return ['movs', 2, 0, FN | FZ, false];
  if (op === 0b1111001111101111 && op2 >> 12 == 0b1000) return null; // MRS
  if (op >> 4 === 0b111100111000 && op2 >> 8 == 0b10001000) return null; // MSR
  if (op >> 6 === 0b0100001101) return ['muls', 2, 0, FN | FZ, false];
  if (op >> 6 === 0b0100001111) return ['mvns', 2, 0, FN | FZ, false];
  if (op >> 6 === 0b0100001100) return ['orrs', 2, 0, FN | FZ, false];
  if (op >> 9 === 0b1011110) return ['pop', 2, 0, 0, ((op >> 8) & 1) === 1];
  if (op >> 9 === 0b1011010) return ['push', 2, 0, 0, false];
  if (op >> 6 === 0b1011101000) return ['rev', 2, 0, 0, false];
  if (op >> 6 === 0b1011101001) return ['rev16', 2, 0, 0, false];
  if (op >> 6 === 0b1011101011) return ['revsh', 2, 0, 0, false];
  if (op >> 6 === 0b0100000111) return ['ror', 2, FC, FN | FZ | FC, false];
  if (op >> 6 === 0b0100001001) return ['negs', 2, 0, NZCV, false];
  if (op === 0b1011111100000000) return ['nop', 2, 0, 0, false];
  if (op >> 6 === 0b0100000110) return ['sbcs', 2, FC, NZCV, false];
  if (op === 0b1011111101000000) return null; // SEV
  if (op >> 11 === 0b11000) return ['stmia', 2, 0, 0, false];
  if (op >> 11 === 0b01100) return ['stri', 2, 0, 0, false];
  if (op >> 11 === 0b10010) return ['strsp', 2, 0, 0, false];
  if (op >> 9 === 0b0101000) return ['strr', 2, 0, 0, false];
  if (op >> 11 === 0b01110) return ['strbi', 2, 0, 0, false];
  if (op >> 9 === 0b0101010) return ['strbr', 2, 0, 0, false];
  if (op >> 11 === 0b10000) return ['strhi', 2, 0, 0, false];
  if (op >> 9 === 0b0101001) return ['strhr', 2, 0, 0, false];
  if (op >> 7 === 0b101100001) return ['subsp', 2, 0, 0, false];
  if (op >> 9 === 0b0001111) return ['subs1', 2, 0, NZCV, false];
  if (op >> 11 === 0b00111) return ['subs2', 2, 0, NZCV, false];
  if (op >> 9 === 0b0001101) return ['subsr', 2, 0, NZCV, false];
  if (op >> 8 === 0b11011111) return null; // SVC
  if (op >> 6 === 0b1011001001) return ['sxtb', 2, 0, 0, false];
  if (op >> 6 === 0b1011001000) return ['sxth', 2, 0, 0, false];
  if (op >> 6 == 0b0100001000) return ['tst', 2, 0, FN | FZ, false];
  if (op >> 6 == 0b1011001011) return ['uxtb', 2, 0, 0, false];
  if (op >> 6 == 0b1011001010) return ['uxth', 2, 0, 0, false];
  return null; // UDF, WFE, WFI, YIELD, unknown
}

export function condFlags(cond: number) {
  switch (cond >> 1) {
    case 0:
      return FZ;
    case 1:
      return FC;
    case 2:
      return FN;
    case 3:
      return FV;
    case 4:
      return FC | FZ;
    case 5:
      return FN | FV;
    case 6:
      return FN | FV | FZ;
  }
  return 0;
}

export function condExpr(cond: number) {
  const base = ['Z', 'C', 'N', 'V', '(C && !Z)', '(N === V)', '(N === V && !Z)', 'true'][cond >> 1];
  return cond & 1 && cond !== 0b1111 ? `!${base}` : base;
}

/** Generates one block's function body. */
class Gen {
  out: string[] = [];
  used = new Set<number>();
  written = new Set<number>();
  flagsUsed = 0;
  flagsWritten = 0;
  k = 0; // static cycles since the block (iteration) start
  hasStore = false;
  hasMem = false;

  constructor(
    readonly sramLen: number,
    readonly flashLen: number,
  ) {}

  r(n: number) {
    this.used.add(n);
    return `r${n}`;
  }
  w(n: number, expr: string) {
    this.used.add(n);
    this.written.add(n);
    this.out.push(`r${n} = ${expr};`);
  }
  emit(s: string) {
    this.out.push(s);
  }
  sync() {
    return `core.cycles = c0 + x + ${this.k};`;
  }
  /** Picks up cycles a peripheral charged directly to core.cycles (e.g. the SIO divider). */
  resync() {
    return `x = core.cycles - c0 - ${this.k};`;
  }

  /** Loads `size` bytes from `addr` into `v` (32-bit loads as int32). `io`: charge cyclesIO. */
  load(size: 1 | 2 | 4, addr: string, io: boolean) {
    this.hasMem = true;
    const lim = size === 4 ? this.sramLen - 3 : size === 2 ? this.sramLen - 1 : this.sramLen;
    const flim = size === 4 ? this.flashLen - 3 : size === 2 ? this.flashLen - 1 : this.flashLen;
    const get = size === 4 ? 'getInt32(o, true)' : size === 2 ? 'getUint16(o, true)' : 'getUint8(o)';
    const slow = size === 4 ? 'core.readUint32(a >>> 0) | 0' : `core.readUint${size * 8}(a >>> 0)`;
    this.emit(
      `a = (${addr}) | 0;` +
        `if ((o = (a - ${RAM_START_ADDRESS}) >>> 0) < ${lim}) v = S.${get};` +
        `else if ((o = (a - ${FLASH_START_ADDRESS}) >>> 0) < ${flim}) v = F.${get};` +
        `else { ${this.sync()} v = ${slow}; ${this.resync()}${io ? ' x += core.cyclesIO(a) - 1;' : ''} }`,
    );
  }

  /** Stores the low `size` bytes of `val` at `addr`. */
  store(size: 1 | 2 | 4, addr: string, val: string, io: boolean) {
    this.hasMem = true;
    this.hasStore = true;
    const lim = size === 4 ? this.sramLen - 3 : size === 2 ? this.sramLen - 1 : this.sramLen;
    const set =
      size === 4
        ? `S.setInt32(o, ${val}, true)`
        : size === 2
          ? `S.setUint16(o, ${val}, true)`
          : `S.setUint8(o, ${val})`;
    const slow = `core.writeUint${size * 8}(a >>> 0, ${val} >>> 0)`;
    this.emit(
      `a = (${addr}) | 0; core.spinIo++;` +
        `if ((o = (a - ${RAM_START_ADDRESS}) >>> 0) < ${lim}) { ${set}; if (P[o >>> 8] !== 0) jit.written(o, ${size}); }` +
        `else { ${this.sync()} ${slow}; ${this.resync()}${io ? ' x += core.cyclesIO(a, true) - 1;' : ''} }`,
    );
  }

  flags(need: number, n: string | null, z: string | null, c: string | null, vv: string | null) {
    if (n !== null && need & FN) this.emit(`N = ${n};`);
    if (z !== null && need & FZ) this.emit(`Z = ${z};`);
    if (c !== null && need & FC) this.emit(`C = ${c};`);
    if (vv !== null && need & FV) this.emit(`V = ${vv};`);
  }

  /** a + b + carry into `res`, flags as addUpdateFlags. */
  add(need: number, a: string, b: string, carry: string | null) {
    if (need & FC) {
      this.emit(`t = (${a} >>> 0) + (${b} >>> 0)${carry ? ` + (${carry} ? 1 : 0)` : ''}; res = t | 0;`);
    } else {
      this.emit(`res = (${a} + ${b}${carry ? ` + (${carry} ? 1 : 0)` : ''}) | 0;`);
    }
    this.flags(need, 'res < 0', 'res === 0', 't > 0xffffffff', `((${a} ^ res) & (${b} ^ res)) < 0`);
  }

  /** a - b - borrow into `res`, flags as substractUpdateFlags. */
  sub(need: number, a: string, b: string, notCarry: string | null) {
    const borrow = notCarry ? ` - (${notCarry} ? 0 : 1)` : '';
    if (need & FC) {
      this.emit(`t = (${a} >>> 0) - (${b} >>> 0)${borrow}; res = t | 0;`);
    } else {
      this.emit(`res = (${a} - ${b}${borrow}) | 0;`);
    }
    this.flags(need, 'res < 0', 'res === 0', 't >= 0', `((${a} ^ ${b}) & (${a} ^ res)) < 0`);
  }

  nz(need: number, res: string) {
    this.flags(need, `${res} < 0`, `${res} === 0`, null, null);
  }
}

export class M0Jit {
  /** Longest block, in instructions (tests and debugging lower it). */
  static maxInsns = MAX_INSNS;
  /** Executions of a block start before it is compiled. */
  static hot = HOT;
  protected readonly sram: Region;
  protected readonly flash: Region;
  protected other = new Map<number, Block>();
  protected otherHits = new Map<number, number>();
  /** Blocks overlapping each 256-byte SRAM page. */
  protected readonly pageBlocks = new Map<number, Block[]>();
  protected readonly codePages: Uint8Array;
  protected readonly sramView: DataView;
  protected readonly flashView: DataView;
  /** Whether the flash/ROM tables hold anything (hits or blocks). */
  protected flashUsed = false;
  /** Size of the boot ROM, whose code is compiled too. */
  protected romSize = 0x4000;
  /** M33: blocks are entered only outside IT blocks (ITSTATE is not modelled in compiled code). */
  protected itCheck = false;
  /** Debugging: sees every generated block's source. */
  onCompile: ((start: number, source: string) => void) | null = null;
  /** Compiled blocks, for statistics. */
  compiled = 0;
  /** Wall time spent compiling blocks (ms), so a host's pacing can tell it from running them. */
  compileMs = 0;

  constructor(readonly rp2040: RP2040) {
    this.sram = new Region(RAM_START_ADDRESS, rp2040.sram.length);
    this.flash = new Region(FLASH_START_ADDRESS, rp2040.flash.length);
    const arena = (rp2040 as { arena?: { codePages: Uint8Array } }).arena;
    this.codePages = arena ? arena.codePages : new Uint8Array(rp2040.sram.length >> 8);
    this.sramView = new DataView(rp2040.sram.buffer, rp2040.sram.byteOffset, rp2040.sram.length);
    this.flashView = new DataView(rp2040.flash.buffer, rp2040.flash.byteOffset, rp2040.flash.length);
    rp2040.codePages = this.codePages;
    rp2040.onCodeWrite = (offset, length) => this.written(offset, length);
    rp2040.onFlashWrite = () => this.flushFlash();
    rp2040.spiFlash.onChange = () => this.flushFlash();
  }

  /** Drops every compiled block (after loading new firmware). */
  flushAll() {
    for (const list of this.pageBlocks.values()) for (const b of list) b.valid = false;
    this.pageBlocks.clear();
    this.codePages.fill(0);
    this.sram.clear();
    this.flushFlash();
  }

  flushFlash() {
    if (!this.flashUsed) return;
    this.flashUsed = false;
    // Invalidate too, so exits linked to them (and their wasm functions) let go.
    for (const p of this.flash.pages) if (p) for (const b of p.blocks) if (b) b.valid = false;
    this.flash.clear();
    for (const b of this.other.values()) b.valid = false;
    this.other.clear();
    this.otherHits.clear();
  }

  /** A store hit an SRAM page holding code: invalidate the blocks it overlaps. */
  written(offset: number, length: number) {
    const page = offset >>> 8;
    const list = this.pageBlocks.get(page);
    if (!list) return;
    const lo = RAM_START_ADDRESS + offset;
    const hi = lo + length;
    for (let i = list.length - 1; i >= 0; i--) {
      const b = list[i];
      const sp = b.spans;
      for (let j = 0; j < sp.length; j += 2) {
        if (sp[j] < hi && sp[j + 1] > lo) {
          this.dropSram(b);
          break;
        }
      }
    }
  }

  /** Drops block `b`, so its start compiles again once it is hot. */
  protected retire(b: Block) {
    if (!b.valid) return;
    let o = (b.start - RAM_START_ADDRESS) >>> 0;
    if (o < this.sram.size) {
      this.dropSram(b);
      return;
    }
    b.valid = false;
    o = (b.start - FLASH_START_ADDRESS) >>> 0;
    if (o < this.flash.size) {
      const p = this.flash.pages[o >>> 12];
      if (p && p.blocks[(o & 0xfff) >> 1] === b) {
        p.blocks[(o & 0xfff) >> 1] = undefined;
        p.hits[(o & 0xfff) >> 1] = 0;
      }
    } else if (this.other.get(b.start) === b) {
      this.other.delete(b.start);
      this.otherHits.delete(b.start);
    }
  }

  private dropSram(b: Block) {
    b.valid = false;
    const o = b.start - RAM_START_ADDRESS;
    const p = this.sram.pages[o >>> 12];
    if (p && p.blocks[(o & 0xfff) >> 1] === b) {
      p.blocks[(o & 0xfff) >> 1] = undefined;
      p.hits[(o & 0xfff) >> 1] = 0;
    }
    for (const pg of this.spanPages(b.spans)) {
      const list = this.pageBlocks.get(pg);
      if (!list) continue;
      const i = list.indexOf(b);
      if (i >= 0) list.splice(i, 1);
      if (!list.length) {
        this.pageBlocks.delete(pg);
        this.codePages[pg] = 0;
      }
    }
  }

  /** The 256-byte SRAM pages a block's spans touch. */
  protected spanPages(spans: number[]) {
    const pages = new Set<number>();
    for (let j = 0; j < spans.length; j += 2) {
      const lo = (spans[j] - RAM_START_ADDRESS) >>> 0;
      if (lo >= this.sram.size) continue;
      const last = Math.max(lo, spans[j + 1] - 1 - RAM_START_ADDRESS) >>> 8;
      for (let pg = lo >>> 8; pg <= last && pg < this.codePages.length; pg++) pages.add(pg);
    }
    return pages;
  }

  /**
   * Runs one block of `core` (compiled, or interpreted until the first jump while it warms up)
   * and returns the cycles it took. A block that loops on itself stops once `limit` is reached.
   */
  /**
   * Set by a compiled block that left through an exit whose link slot (lnk[lnkK]) does not
   * hold the next block: step() stores the block it looks up there, so later runs call it
   * directly from the exit. Only valid until the next block runs.
   */
  lnk: (Block | null)[] | null = null;
  lnkK = 0;
  /** As lnk, for blocks compiled to wasm: the arena address of their link slot (0: none). */
  wlnk = 0;

  /** Links the wasm link slot at `slot` to block `b` (M33Jit). */
  protected linkWasm(_slot: number, _b: Block) {}

  step(core: CortexM0Core, limit: number): number {
    const R = core.registers;
    let total = 0;
    let prev: Block | null = null;
    this.lnk = null;
    this.wlnk = 0;
    // Run blocks back to back until the budget is spent or the core stops.
    for (;;) {
      if (core.interruptsUpdated && core.checkForInterrupts()) {
        core.waiting = false;
        prev = null;
        this.lnk = null;
        this.wlnk = 0;
      }
      if (this.itCheck && (core as unknown as { itstate: number }).itstate !== 0) {
        return total > 0 ? total : this.interpret(core, limit);
      }
      const pc = R[15];
      let b: Block | null = null;
      if (prev !== null && prev.succPc === pc && prev.succ!.valid) {
        b = prev.succ;
      } else {
        b = this.lookup(core);
        if (b !== null && prev !== null) {
          prev.succPc = R[15];
          prev.succ = b;
        }
      }
      // Uncompiled code: leave it to the next step, which interprets it.
      if (b === null) return total > 0 ? total : this.interpret(core, limit);
      const L = this.lnk as (Block | null)[] | null; // set by the block that ran last
      if (L !== null) {
        L[this.lnkK] = b;
        this.lnk = null;
      }
      if (this.wlnk !== 0) {
        this.linkWasm(this.wlnk, b);
        this.wlnk = 0;
      }
      total += b.fn!(core, limit - total, 0);
      if (total >= limit || core.waiting || M0Jit.maxInsns === 1) return total;
      prev = b;
    }
  }

  /**
   * The compiled, valid block at `pc` (even) if there is one: no hit counting or compiling. Blocks
   * use it to go on from an indirect branch whose link slot holds another target.
   */
  peek(pc: number): Block | null {
    let o = (pc - RAM_START_ADDRESS) >>> 0;
    let p: Page | undefined;
    if (o < this.sram.size) p = this.sram.pages[o >>> 12];
    else if ((o = (pc - FLASH_START_ADDRESS) >>> 0) < this.flash.size && this.flashUsed) p = this.flash.pages[o >>> 12];
    if (p === undefined) return null;
    const b = p.blocks[(o & 0xfff) >> 1];
    return b !== undefined && b.fn !== null && b.valid ? b : null;
  }

  /** The compiled block at the core's PC, or null while it is cold or cannot be compiled. */
  private lookup(core: CortexM0Core): Block | null {
    let pc = core.registers[15];
    // Exception entry loads the vector with its Thumb bit set; instructions are fetched from pc & ~1.
    if (pc & 1) core.registers[15] = pc = pc & ~1;
    let b: Block | undefined;
    let page: Page | undefined;
    let slot = 0;
    let o = (pc - RAM_START_ADDRESS) >>> 0;
    if (o < this.sram.size) {
      page = this.sram.page(o);
      slot = (o & 0xfff) >> 1;
      b = page.blocks[slot];
    } else if ((o = (pc - FLASH_START_ADDRESS) >>> 0) < this.flash.size) {
      if (!this.flashCode()) return null;
      this.flashUsed = true;
      page = this.flash.page(o);
      slot = (o & 0xfff) >> 1;
      b = page.blocks[slot];
    } else if (pc < this.romSize) {
      this.flashUsed = true;
      b = this.other.get(pc); // boot ROM
    } else {
      b = NEVER; // anything else (XIP cache RAM, USB RAM...) is never compiled
    }
    if (b === undefined) {
      let hot: boolean;
      if (page) {
        hot = ++page.hits[slot] >= M0Jit.hot;
      } else {
        const h = (this.otherHits.get(pc) ?? 0) + 1;
        this.otherHits.set(pc, h);
        hot = h >= M0Jit.hot;
      }
      if (hot) {
        const t = performance.now();
        b = this.compile(pc);
        this.compileMs += performance.now() - t;
        if (page) page.blocks[slot] = b;
        else this.other.set(pc, b);
      }
    }
    return b !== undefined && b.fn !== null ? b : null;
  }

  /** Interprets up to the first jump (or interrupt/sleep), so the next step starts a block. */
  private interpret(core: CortexM0Core, limit: number) {
    const regs = core.registers;
    let c = 0;
    do {
      const before = regs[15];
      c += core.executeInstruction();
      const after = regs[15];
      if (after !== before + 2 && after !== before + 4) break;
    } while (c < limit && !core.waiting && !core.interruptsUpdated && M0Jit.maxInsns > 1);
    return c;
  }

  /** Whether code in flash may be compiled now (the RP2350 needs XIP to be untranslated). */
  protected flashCode() {
    return true;
  }

  /** Which table an address's blocks live in: 1 SRAM, 2 flash, 3 boot ROM, 0 none. */
  protected regionOf(addr: number) {
    if (((addr - RAM_START_ADDRESS) >>> 0) < this.sram.size) return 1;
    if (((addr - FLASH_START_ADDRESS) >>> 0) < this.flash.size) return 2;
    return addr >>> 0 < this.romSize ? 3 : 0;
  }

  /**
   * Builds a trace from `start`: straight-line code, continuing through unconditional branches,
   * calls and the matching returns, with conditional branches as side exits. It ends at a branch
   * back to `start` (the block then loops in place), at code it already holds, at an instruction
   * left to the interpreter, or after maxInsns.
   */
  protected compile(start: number): Block {
    const rp = this.rp2040;
    const insns: Insn[] = [];
    const region = this.regionOf(start);
    const seen = new Set<number>();
    const calls: number[] = []; // return addresses of the calls traced into
    const spans: number[] = [start, start];
    const follows = (target: number) =>
      target !== start && !seen.has(target) && this.regionOf(target) === region;
    let pc = start;
    while (insns.length < M0Jit.maxInsns && !seen.has(pc)) {
      const op = rp.readUint16(pc);
      const op2 = op >> 12 === 0b1111 || op >> 11 === 0b11101 ? rp.readUint16(pc + 2) : 0;
      const c = classify(op, op2);
      if (!c) break;
      const [tag, size, fr, fw, term] = c;
      const ins: Insn = { pc, op, op2, size, tag, fr, fw, term, liveOut: FALL, follow: -1, ret: -1 };
      insns.push(ins);
      seen.add(pc);
      let next = pc + size;
      spans[spans.length - 1] = next;
      if (term) {
        if (M0Jit.maxInsns > 1) ins.follow = this.followOf(ins, start, follows, calls);
        if (ins.follow < 0) {
          pc = next;
          break;
        }
        next = ins.follow;
        if (next !== pc + size) spans.push(next, next);
      }
      pc = next;
      // Stay inside one memory region.
      if (this.regionOf(pc) !== region) break;
    }
    if (spans[spans.length - 1] === spans[spans.length - 2]) spans.length -= 2;
    const block: Block = { fn: null, start, spans, valid: true, succPc: -1, succ: null };
    if (insns.length) {
      let live = FALL;
      for (let i = insns.length - 1; i >= 0; i--) {
        const ins = insns[i];
        ins.liveOut = live;
        live = (live & ~ins.fw) | ins.fr;
        // A side exit (taken branch, failed return guard) leaves with every flag.
        if (ins.follow >= 0 && ins.tag !== 'b' && ins.tag !== 'bl') live = FALL;
      }
      const last = insns[insns.length - 1];
      block.fn = this.generate(insns, start, last.follow >= 0 ? last.follow : pc, block);
      this.compiled++;
    }
    for (const pg of this.spanPages(spans)) {
      let list = this.pageBlocks.get(pg);
      if (!list) this.pageBlocks.set(pg, (list = []));
      list.push(block);
      this.codePages[pg] = 1;
    }
    return block;
  }

  /** Where a trace continues past terminator `ins`, or -1 to end the block there. */
  private followOf(ins: Insn, start: number, follows: (t: number) => boolean, calls: number[]) {
    const { pc, tag } = ins;
    switch (tag) {
      case 'b': {
        const t = this.branchTarget(ins);
        return follows(t) ? t : -1;
      }
      case 'bcond':
        // A branch back to the start ends the block (it loops in place); others are side exits.
        return this.branchTarget(ins) !== start && follows(pc + 2) ? pc + 2 : -1;
      case 'bl': {
        const t = this.blTarget(ins);
        if (!follows(t)) return -1;
        calls.push(pc + 4);
        return t;
      }
      case 'bx':
      case 'pop': {
        if (!calls.length) return -1;
        const ret = calls[calls.length - 1];
        if (!follows(ret)) return -1;
        calls.pop();
        ins.ret = ret;
        return ret;
      }
    }
    return -1;
  }

  private generate(insns: Insn[], start: number, end: number, block: Block): BlockFn {
    const g = new Gen(this.sramLen(), this.flash.size);
    const lastInsn = insns[insns.length - 1];
    const ends = lastInsn.term && lastInsn.follow < 0;
    // A branch back to the block start loops inside the function.
    const selfLoop =
      ends &&
      (lastInsn.tag === 'bcond' || lastInsn.tag === 'b') &&
      this.branchTarget(lastInsn) === start;
    const WB = '/*WB*/';
    const exit = (pcExpr: string, extra = '') =>
      `${WB} core.cycles = c0 + x + ${g.k}; R[15] = ${pcExpr};${extra} return x + ${g.k};`;
    for (const ins of insns) {
      if (ins === lastInsn && ends) break;
      if (ins.follow >= 0) this.genFollow(g, ins, exit, WB);
      else this.genInsn(g, ins);
    }
    const body = g.out.join('\n');
    g.out = [];
    // Terminator / exit.
    if (!ends) {
      g.emit(exit(String(end)));
    } else {
      this.genTerminator(g, lastInsn, selfLoop, start, exit, WB);
    }
    const tail = g.out.join('\n');

    const regs = [...g.used].filter((n) => n < 15).sort((a, b) => a - b);
    const written = [...g.written].filter((n) => n < 15).sort((a, b) => a - b);
    const flagNames = ['N', 'Z', 'C', 'V'];
    const flagsUsed = flagNames.filter((_, i) => g.flagsUsed & (1 << i));
    const flagsWritten = flagNames.filter((_, i) => g.flagsWritten & (1 << i));
    const wb =
      written.map((n) => `R[${n}] = r${n};`).join(' ') +
      ' ' +
      flagsWritten.map((f) => `core.${f} = ${f};`).join(' ');
    const src =
      `'use strict';\nreturn function block_${start.toString(16)}(core, limit) {\n` +
      `const R = core.registers; const c0 = core.cycles; let x = 0;\n` +
      `let a = 0, o = 0, v = 0, t = 0, res = 0;\n` +
      (regs.length ? `let ${regs.map((n) => `r${n} = R[${n}] | 0`).join(', ')};\n` : '') +
      (flagsUsed.length ? `let ${flagsUsed.map((f) => `${f} = core.${f}`).join(', ')};\n` : '') +
      (selfLoop ? `for (;;) {\n` : '') +
      body.split(WB).join(wb) +
      '\n' +
      tail.split(WB).join(wb) +
      (selfLoop ? `\n}` : '') +
      `\n};`;
    this.onCompile?.(start, src);
    const factory = new Function('jit', 'S', 'F', 'P', 'B', src);
    return factory(this, this.sramView, this.flashView, this.codePages, block) as BlockFn;
  }

  private sramLen() {
    return this.sram.size;
  }

  private branchTarget(ins: Insn) {
    const { op, pc } = ins;
    if (ins.tag === 'bcond') {
      let imm8 = (op & 0xff) << 1;
      if (imm8 & (1 << 8)) imm8 = (imm8 & 0x1ff) - 0x200;
      return (pc + 4 + imm8) >>> 0;
    }
    let imm11 = (op & 0x7ff) << 1;
    if (imm11 & (1 << 11)) imm11 = (imm11 & 0x7ff) - 0x800;
    return (pc + 4 + imm11) >>> 0;
  }

  private blTarget(ins: Insn) {
    const { op, op2, pc } = ins;
    const imm11 = op2 & 0x7ff;
    const J2 = (op2 >> 11) & 0x1;
    const J1 = (op2 >> 13) & 0x1;
    const imm10 = op & 0x3ff;
    const S = (op >> 10) & 0x1;
    const I1 = 1 - (S ^ J1);
    const I2 = 1 - (S ^ J2);
    const imm32 =
      ((S ? 0b11111111 : 0) << 24) | ((I1 << 23) | (I2 << 22) | (imm10 << 12) | (imm11 << 1));
    return (pc + 4 + imm32) >>> 0;
  }

  /** POP {..., PC}: loads the registers and leaves the new PC value in `v`. */
  private genPopPc(g: Gen, ins: Insn) {
    const { op, pc } = ins;
    const p = `p${pc.toString(16)}`;
    let n = 0;
    g.emit(`let ${p} = ${g.r(13)};`);
    for (let i = 0; i <= 7; i++) {
      if (op & (1 << i)) {
        g.load(4, `${p} + ${4 * n}`, false);
        g.w(i, 'v');
        n++;
        g.k++;
      }
    }
    g.load(4, `${p} + ${4 * n}`, false);
    g.w(13, `(${p} + ${4 * n + 4}) & ~3`);
    g.k += 3;
  }

  /** A terminator the trace runs through: emits its effect plus a side exit. */
  private genFollow(
    g: Gen,
    ins: Insn,
    exit: (pcExpr: string, extra?: string) => string,
    WB: string,
  ) {
    const { op, pc, tag } = ins;
    switch (tag) {
      case 'b':
        g.k += 2;
        return;
      case 'bcond': {
        const target = this.branchTarget(ins);
        this.useFlags(g, ins.fr);
        g.k += 2;
        const spin = target < pc + 4 ? ` core.spinCheck(${target});` : '';
        g.emit(`if (${condExpr((op >> 8) & 0xf)}) { ${exit(String(target), spin)} }`);
        g.k -= 1;
        return;
      }
      case 'bl':
        g.w(14, String((pc + 4) | 1));
        g.k += 3;
        g.emit(`core.blTaken(core, false);`);
        return;
      case 'bx':
      case 'pop': {
        if (tag === 'bx') {
          g.emit(`v = ${this.reg(g, (op >> 3) & 0xf, pc + 2)};`);
          g.k += 2;
        } else {
          this.genPopPc(g, ins);
        }
        g.emit(
          `if ((v | 0) !== ${(ins.ret | 1) | 0}) { ${WB} core.cycles = c0 + x + ${g.k}; core.BXWritePC(v >>> 0); return x + ${g.k}; }`,
        );
        return;
      }
    }
    throw new Error(`jit: cannot follow ${tag}`);
  }

  private genTerminator(
    g: Gen,
    ins: Insn,
    selfLoop: boolean,
    start: number,
    exit: (pcExpr: string, extra?: string) => string,
    WB: string,
  ) {
    const { op, op2, pc, tag } = ins;
    const next = pc + ins.size;
    // executeInstruction checks backward (negative offset) branches only.
    const spin = (target: number) => (target < pc + 4 ? ` core.spinCheck(${target});` : '');
    switch (tag) {
      case 'bcond':
      case 'b': {
        const target = this.branchTarget(ins);
        const cond = tag === 'bcond' ? condExpr((op >> 8) & 0xf) : 'true';
        if (tag === 'bcond') this.useFlags(g, ins.fr);
        g.k += 2;
        if (selfLoop) {
          // Loop while budget remains and nothing outside the core asks to stop.
          const k = g.k;
          g.emit(`if (${cond}) {`);
          g.emit(`x += ${k};`);
          g.emit(
            `if (x < limit && !core.interruptsUpdated && !core.waiting${g.hasStore ? ' && B.valid' : ''}) {`,
          );
          if (!g.hasStore) {
            // A store-free loop may be a spin: let the core's detector see each iteration.
            g.emit(
              `${WB} core.cycles = c0 + x; core.spinCheck(${target}); if (core.waiting) { R[15] = ${target}; return x; }`,
            );
          }
          g.emit(`continue; }`);
          g.emit(
            `${WB} core.cycles = c0 + x; R[15] = ${target};${g.hasStore ? ` core.spinCheck(${target});` : ''} return x;`,
          );
          g.emit(`}`);
          if (tag === 'bcond') {
            g.k = k - 1;
            g.emit(exit(String(next)));
          }
        } else if (tag === 'bcond') {
          g.emit(`if (${cond}) { ${exit(String(target), spin(target))} }`);
          g.k -= 1;
          g.emit(exit(String(next)));
        } else {
          g.emit(exit(String(target), spin(target)));
        }
        return;
      }
      case 'bl': {
        g.w(14, String((pc + 4) | 1));
        g.k += 3;
        g.emit(exit(String(this.blTarget(ins)), ' core.blTaken(core, false);'));
        return;
      }
      case 'blx': {
        const Rm = (op >> 3) & 0xf;
        g.emit(`v = ${this.reg(g, Rm, pc + 2)};`);
        g.w(14, String((pc + 2) | 1));
        g.k += 2;
        g.emit(exit('(v & ~1) >>> 0', ' core.blTaken(core, true);'));
        return;
      }
      case 'bx': {
        const Rm = (op >> 3) & 0xf;
        g.emit(`v = ${this.reg(g, Rm, pc + 2)};`);
        g.k += 2;
        g.emit(`${WB} core.cycles = c0 + x + ${g.k}; core.BXWritePC(v >>> 0); return x + ${g.k};`);
        return;
      }
      case 'pop': {
        this.genPopPc(g, ins);
        g.emit(`${WB} core.cycles = c0 + x + ${g.k}; core.BXWritePC(v >>> 0); return x + ${g.k};`);
        return;
      }
      case 'addhi': {
        const Rm = (op >> 3) & 0xf;
        const left = String(pc + 4);
        const right = Rm === 15 ? String(pc + 4) : g.r(Rm);
        g.k += 2;
        g.emit(exit(`((${left} + ${right}) & ~1) >>> 0`));
        return;
      }
      case 'mov': {
        const Rm = (op >> 3) & 0xf;
        const value = Rm === 15 ? String(pc + 4) : g.r(Rm);
        g.k += 2;
        g.emit(exit(`(${value} & ~1) >>> 0`));
        return;
      }
    }
    throw new Error(`jit: no terminator ${tag}`);
  }

  private useFlags(g: Gen, mask: number) {
    g.flagsUsed |= mask;
  }

  /** A register as executeInstruction reads it from `registers` (PC reads as `pcValue`). */
  private reg(g: Gen, n: number, pcValue: number) {
    return n === 15 ? String(pcValue | 0) : g.r(n);
  }

  private genInsn(g: Gen, ins: Insn) {
    const { op, pc, tag } = ins;
    const need = ins.fw & ins.liveOut;
    g.flagsUsed |= ins.fr | need;
    g.flagsWritten |= need;
    const lo3 = op & 7;
    const mid3 = (op >> 3) & 7;
    const hi3 = (op >> 6) & 7;
    const r8 = (op >> 8) & 7;
    g.k += 1;
    switch (tag) {
      case 'adcs':
        g.add(need, g.r(lo3), g.r(mid3), 'C');
        g.w(lo3, 'res');
        return;
      case 'addrsp':
        g.w(r8, `(${g.r(13)} + ${(op & 0xff) << 2}) | 0`);
        return;
      case 'addsp':
        g.w(13, `(${g.r(13)} + ${(op & 0x7f) << 2}) & ~3`);
        return;
      case 'adds1':
        g.add(need, g.r(mid3), String(hi3), null);
        g.w(lo3, 'res');
        return;
      case 'adds2':
        g.add(need, g.r(r8), String(op & 0xff), null);
        g.w(r8, 'res');
        return;
      case 'addsr':
        g.add(need, g.r(mid3), g.r(hi3), null);
        g.w(lo3, 'res');
        return;
      case 'addhi': {
        // Rdn !== PC here (that form is a terminator).
        const Rm = (op >> 3) & 0xf;
        const Rdn = ((op & 0x80) >> 4) | (op & 0x7);
        const right = Rm === 15 ? String(pc + 4) : g.r(Rm);
        g.w(Rdn, Rdn === 13 ? `(${g.r(13)} + ${right}) & ~3` : `(${g.r(Rdn)} + ${right}) | 0`);
        return;
      }
      case 'adr':
        g.w(r8, String((((pc & 0xfffffffc) + 4 + ((op & 0xff) << 2)) | 0)));
        return;
      case 'ands':
        g.emit(`res = ${g.r(lo3)} & ${g.r(mid3)};`);
        g.w(lo3, 'res');
        g.nz(need, 'res');
        return;
      case 'asrsi': {
        const imm5 = (op >> 6) & 0x1f;
        const shiftN = imm5 ? imm5 : 32;
        g.emit(`t = ${g.r(mid3)}; res = t >> ${Math.min(shiftN, 31)};`);
        g.w(lo3, 'res');
        g.flags(need, 'res < 0', 'res === 0', `(t & ${1 << (shiftN - 1)}) !== 0`, null);
        return;
      }
      case 'asrsr':
        g.emit(`t = ${g.r(lo3)}; v = ${g.r(mid3)} & 0xff; if (v > 32) v = 32; res = v < 32 ? t >> v : t >> 31;`);
        g.w(lo3, 'res');
        g.flags(need, 'res < 0', 'res === 0', `v ? (t & (1 << (v - 1))) !== 0 : C`, null);
        return;
      case 'bics':
        g.emit(`res = ${g.r(lo3)} & ~${g.r(mid3)};`);
        g.w(lo3, 'res');
        g.nz(need, 'res');
        return;
      case 'cmn':
        g.add(need, g.r(lo3), g.r(mid3), null);
        return;
      case 'cmpi':
        g.sub(need, g.r(r8), String(op & 0xff), null);
        return;
      case 'cmpr':
        g.sub(need, g.r(lo3), g.r(mid3), null);
        return;
      case 'cmphi': {
        const Rm = (op >> 3) & 0xf;
        const Rn = ((op >> 4) & 0x8) | (op & 0x7);
        g.sub(need, this.reg(g, Rn, pc + 2), this.reg(g, Rm, pc + 2), null);
        return;
      }
      case 'barrier':
        g.k += 2;
        return;
      case 'eors':
        g.emit(`res = ${g.r(mid3)} ^ ${g.r(lo3)};`);
        g.w(lo3, 'res');
        g.nz(need, 'res');
        return;
      case 'ldmia': {
        const list = op & 0xff;
        g.emit(`let p${pc} = ${g.r(r8)};`);
        let n = 0;
        for (let i = 0; i < 8; i++) {
          if (list & (1 << i)) {
            g.load(4, `p${pc} + ${4 * n}`, false);
            g.w(i, 'v');
            n++;
            g.k++;
          }
        }
        if (!(list & (1 << r8))) g.w(r8, `(p${pc} + ${4 * n}) | 0`);
        return;
      }
      case 'ldri':
        g.load(4, `${g.r(mid3)} + ${((op >> 6) & 0x1f) << 2}`, true);
        g.k++;
        g.w(lo3, 'v');
        return;
      case 'ldrsp':
        g.load(4, `${g.r(13)} + ${(op & 0xff) << 2}`, true);
        g.k++;
        g.w(r8, 'v');
        return;
      case 'ldrlit':
        g.load(4, String((((pc + 4) & 0xfffffffc) + ((op & 0xff) << 2)) | 0), true);
        g.k++;
        g.w(r8, 'v');
        return;
      case 'ldrr':
        g.load(4, `${g.r(hi3)} + ${g.r(mid3)}`, true);
        g.k++;
        g.w(lo3, 'v');
        return;
      case 'ldrbi':
        g.load(1, `${g.r(mid3)} + ${(op >> 6) & 0x1f}`, true);
        g.k++;
        g.w(lo3, 'v');
        return;
      case 'ldrbr':
        g.load(1, `${g.r(hi3)} + ${g.r(mid3)}`, true);
        g.k++;
        g.w(lo3, 'v');
        return;
      case 'ldrhi':
        g.load(2, `${g.r(mid3)} + ${((op >> 6) & 0x1f) << 1}`, true);
        g.k++;
        g.w(lo3, 'v');
        return;
      case 'ldrhr':
        g.load(2, `${g.r(hi3)} + ${g.r(mid3)}`, true);
        g.k++;
        g.w(lo3, 'v');
        return;
      case 'ldrsb':
        g.load(1, `${g.r(hi3)} + ${g.r(mid3)}`, true);
        g.k++;
        g.w(lo3, '(v << 24) >> 24');
        return;
      case 'ldrsh':
        g.load(2, `${g.r(hi3)} + ${g.r(mid3)}`, true);
        g.k++;
        g.w(lo3, '(v << 16) >> 16');
        return;
      case 'lslsi': {
        const imm5 = (op >> 6) & 0x1f;
        g.emit(`t = ${g.r(mid3)}; res = t << ${imm5};`);
        g.w(lo3, 'res');
        g.flags(need, 'res < 0', 'res === 0', imm5 ? `(t & ${1 << (32 - imm5)}) !== 0` : null, null);
        return;
      }
      case 'lslsr':
        g.emit(`t = ${g.r(lo3)}; v = ${g.r(mid3)} & 0xff; res = v >= 32 ? 0 : t << v;`);
        g.w(lo3, 'res');
        g.flags(need, 'res < 0', 'res === 0', `v ? v <= 32 && (t & (1 << (32 - v))) !== 0 : C`, null);
        return;
      case 'lsrsi': {
        const imm5 = (op >> 6) & 0x1f;
        g.emit(`t = ${g.r(mid3)}; res = ${imm5 ? `(t >>> ${imm5}) | 0` : '0'};`);
        g.w(lo3, 'res');
        g.flags(need, 'res < 0', 'res === 0', `((t >>> ${imm5 ? imm5 - 1 : 31}) & 1) !== 0`, null);
        return;
      }
      case 'lsrsr':
        g.emit(`t = ${g.r(lo3)}; v = ${g.r(mid3)} & 0xff; res = v < 32 ? (t >>> v) | 0 : 0;`);
        g.w(lo3, 'res');
        g.flags(need, 'res < 0', 'res === 0', `v ? v <= 32 && ((t >>> (v - 1)) & 1) !== 0 : C`, null);
        return;
      case 'mov': {
        const Rm = (op >> 3) & 0xf;
        const Rd = ((op >> 4) & 0x8) | (op & 0x7);
        const value = Rm === 15 ? String(pc + 4) : g.r(Rm);
        g.w(Rd, Rd === 13 ? `${value} & ~3` : `${value} | 0`);
        return;
      }
      case 'movs':
        g.w(r8, String(op & 0xff));
        g.flags(need, 'false', String((op & 0xff) === 0), null, null);
        return;
      case 'muls':
        g.emit(`res = Math.imul(${g.r(mid3)}, ${g.r(lo3)});`);
        g.w(lo3, 'res');
        g.nz(need, 'res');
        return;
      case 'mvns':
        g.emit(`res = ~${g.r(mid3)};`);
        g.w(lo3, 'res');
        g.nz(need, 'res');
        return;
      case 'orrs':
        g.emit(`res = ${g.r(lo3)} | ${g.r(mid3)};`);
        g.w(lo3, 'res');
        g.nz(need, 'res');
        return;
      case 'pop': {
        // Without PC (with PC it is a terminator).
        let n = 0;
        g.emit(`let p${pc} = ${g.r(13)};`);
        for (let i = 0; i <= 7; i++) {
          if (op & (1 << i)) {
            g.load(4, `p${pc} + ${4 * n}`, false);
            g.w(i, 'v');
            n++;
            g.k++;
          }
        }
        g.w(13, `(p${pc} + ${4 * n}) & ~3`);
        return;
      }
      case 'push': {
        let count = 0;
        for (let i = 0; i <= 8; i++) if (op & (1 << i)) count++;
        g.emit(`let p${pc} = (${g.r(13)} - ${4 * count}) | 0;`);
        let n = 0;
        for (let i = 0; i <= 7; i++) {
          if (op & (1 << i)) {
            g.store(4, `p${pc} + ${4 * n}`, g.r(i), false);
            g.k++;
            n++;
          }
        }
        if (op & (1 << 8)) g.store(4, `p${pc} + ${4 * n}`, g.r(14), false);
        g.w(13, `p${pc} & ~3`);
        return;
      }
      case 'rev':
        g.emit(`t = ${g.r(mid3)};`);
        g.w(lo3, '((t & 0xff) << 24) | (((t >> 8) & 0xff) << 16) | (((t >> 16) & 0xff) << 8) | ((t >> 24) & 0xff)');
        return;
      case 'rev16':
        g.emit(`t = ${g.r(mid3)};`);
        g.w(lo3, '(((t >> 16) & 0xff) << 24) | (((t >> 24) & 0xff) << 16) | ((t & 0xff) << 8) | ((t >> 8) & 0xff)');
        return;
      case 'revsh':
        g.emit(`t = ${g.r(mid3)};`);
        g.w(lo3, '((((t & 0xff) << 8) | ((t >> 8) & 0xff)) << 16) >> 16');
        return;
      case 'ror':
        g.emit(
          `t = ${g.r(lo3)}; v = ${g.r(mid3)} & 0xff; o = v & 31; res = (t >>> o) | (t << (32 - o));`,
        );
        g.w(lo3, 'res');
        g.flags(need, 'res < 0', 'res === 0', 'v ? res < 0 : C', null);
        return;
      case 'negs':
        g.sub(need, '0', g.r(mid3), null);
        g.w(lo3, 'res');
        return;
      case 'nop':
        return;
      case 'sbcs':
        g.sub(need, g.r(lo3), g.r(mid3), 'C');
        g.w(lo3, 'res');
        return;
      case 'stmia': {
        const list = op & 0xff;
        g.emit(`let p${pc} = ${g.r(r8)};`);
        let n = 0;
        for (let i = 0; i < 8; i++) {
          if (list & (1 << i)) {
            g.store(4, `p${pc} + ${4 * n}`, g.r(i), false);
            n++;
            g.k++;
          }
        }
        if (!(list & (1 << r8))) g.w(r8, `(p${pc} + ${4 * n}) | 0`);
        return;
      }
      case 'stri':
        g.store(4, `${g.r(mid3)} + ${((op >> 6) & 0x1f) << 2}`, g.r(lo3), true);
        g.k++;
        return;
      case 'strsp':
        g.store(4, `${g.r(13)} + ${(op & 0xff) << 2}`, g.r(r8), true);
        g.k++;
        return;
      case 'strr':
        g.store(4, `${g.r(hi3)} + ${g.r(mid3)}`, g.r(lo3), true);
        g.k++;
        return;
      case 'strbi':
        g.store(1, `${g.r(mid3)} + ${(op >> 6) & 0x1f}`, g.r(lo3), true);
        g.k++;
        return;
      case 'strbr':
        g.store(1, `${g.r(hi3)} + ${g.r(mid3)}`, g.r(lo3), true);
        g.k++;
        return;
      case 'strhi':
        g.store(2, `${g.r(mid3)} + ${((op >> 6) & 0x1f) << 1}`, g.r(lo3), true);
        g.k++;
        return;
      case 'strhr':
        g.store(2, `${g.r(hi3)} + ${g.r(mid3)}`, g.r(lo3), true);
        g.k++;
        return;
      case 'subsp':
        g.w(13, `(${g.r(13)} - ${(op & 0x7f) << 2}) & ~3`);
        return;
      case 'subs1':
        g.sub(need, g.r(mid3), String(hi3), null);
        g.w(lo3, 'res');
        return;
      case 'subs2':
        g.sub(need, g.r(r8), String(op & 0xff), null);
        g.w(r8, 'res');
        return;
      case 'subsr':
        g.sub(need, g.r(mid3), g.r(hi3), null);
        g.w(lo3, 'res');
        return;
      case 'sxtb':
        g.w(lo3, `(${g.r(mid3)} << 24) >> 24`);
        return;
      case 'sxth':
        g.w(lo3, `(${g.r(mid3)} << 16) >> 16`);
        return;
      case 'tst':
        g.emit(`res = ${g.r(lo3)} & ${g.r(mid3)};`);
        g.nz(need, 'res');
        return;
      case 'uxtb':
        g.w(lo3, `${g.r(mid3)} & 0xff`);
        return;
      case 'uxth':
        g.w(lo3, `${g.r(mid3)} & 0xffff`);
        return;
    }
    throw new Error(`jit: no generator for ${tag}`);
  }
}
