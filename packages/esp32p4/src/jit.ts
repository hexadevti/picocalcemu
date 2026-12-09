/**
 * A block compiler for the HP cores: runs of RV32IMC become JS functions `(x, bus) => nextPc`,
 * which V8 then optimises like any other code. A block follows JALs within its 64 KB page and
 * turns conditional branches into side exits, so it is a trace rather than a basic block. It ends
 * at a JALR, at an instruction left to the interpreter (CSR, system, atomics, FP), at code it has
 * already compiled, or after MAX_INSNS instructions; interrupts are taken between blocks. Every
 * exit stores the number of instructions it ran in x[32].
 *
 * Blocks are keyed by virtual pc. A store into compiled code (tracked per 256 bytes of each
 * backing Mem, so aliases are covered) drops the blocks there; remapping memory drops them all.
 */
import type { Bus, Mem } from './bus.js';
import { cexp, mulhu } from './rv32.js';

export type BlockFn = (x: Int32Array, bus: Bus) => number;

export interface Block {
  fn: BlockFn;
  /** Instructions on the block's longest path. Each exit stores the count it ran in x[32]. */
  n: number;
  mem: Mem;
  /** Byte range spanning the block in `mem`. */
  start: number;
  end: number;
  /** The straight runs it was compiled from: [start, end) pairs of offsets in `mem`. */
  segs: number[];
}

const MAX_INSNS = 64;
/** Visits of a block start before it is compiled. */
const HOT = 16;
/** Invalidations of one start before it is left to the interpreter for good. */
const MAX_REBUILDS = 8;
/** Granularity of the code bitmaps. */
export const CODE_SHIFT = 8;

/** Opcodes (low 7 bits) the compiler handles; the interpreter runs everything else. */
export const COMPILED = new Uint8Array(128);
for (const op of [0x37, 0x17, 0x6f, 0x67, 0x63, 0x03, 0x23, 0x13, 0x33, 0x0f]) COMPILED[op] = 1;

const BRANCH = ['===', '!==', '', '', '<', '>=', '<', '>='];

/** Slots in the direct-mapped dispatch cache (a power of two). */
const CACHE_BITS = 16;
const CACHE_MASK = (1 << CACHE_BITS) - 1;
/** A tag no pc can have (pcs are even), marking an empty slot. */
const EMPTY = 1;
/** The cache slot for `pc`. Folding in the high half keeps ROM (0x4fc…) and SRAM (0x4ff…) apart. */
export const slotOf = (pc: number) => ((pc >>> 1) ^ (pc >>> 15)) & CACHE_MASK;

export function overlaps(b: { start: number; end: number; segs: number[] }, lo: number, hi: number) {
  if (b.end <= lo || b.start >= hi) return false;
  const s = b.segs;
  for (let i = 0; i < s.length; i += 2) if (s[i + 1] > lo && s[i] < hi) return true;
  return false;
}

export class RvJit {
  readonly blocks = new Map<number, Block>();
  /** Wall time spent compiling blocks (ms), so a host's pacing can tell it from running them. */
  compileMs = 0;
  /**
   * Direct-mapped dispatch cache in front of `blocks`. pcs are above V8's small-integer range,
   * so a Map lookup hashes a boxed double; the hart looks a pc up here first. A slot whose tag
   * matches holds the block (or null: none at that pc yet) and, for a pc with no block, its
   * visit count (-1: the compiler gave up on it). Evicting a slot only forgets a visit count.
   */
  readonly tags = new Int32Array(CACHE_MASK + 1).fill(EMPTY);
  readonly vals: (Block | null)[] = new Array(CACHE_MASK + 1).fill(null);
  readonly hitc = new Int32Array(CACHE_MASK + 1);
  private readonly rebuilds = new Map<number, number>();
  /** Starts the compiler gave up on (first instruction not compilable, or rebuilt too often). */
  private readonly never = new Set<number>();
  /** Mems that hold compiled code, for flush(). */
  private readonly mems = new Set<Mem>();
  compiled = 0;
  invalidations = 0;

  /** Points slot `i` at `pc` (a cache miss) and returns its block, or null if it has none. */
  fill(i: number, pc: number): Block | null {
    const b = this.blocks.get(pc) ?? null;
    this.tags[i] = pc;
    this.vals[i] = b;
    this.hitc[i] = b === null && this.never.has(pc) ? -1 : 0;
    return b;
  }

  /**
   * Counts a visit to a block start that has no block (slot `i` holds `pc`); returns its block
   * once it is hot enough to compile.
   */
  visit(i: number, pc: number, bus: Bus): Block | null {
    const h = this.hitc[i];
    if (h < 0) return null;
    if (h + 1 < HOT) {
      this.hitc[i] = h + 1;
      return null;
    }
    let b: Block | null = null;
    if (!this.never.has(pc)) {
      const t = performance.now();
      b = this.compile(pc, bus);
      this.compileMs += performance.now() - t;
    }
    if (!b) {
      this.never.add(pc);
      this.hitc[i] = -1;
      return null;
    }
    this.blocks.set(pc, b);
    this.vals[i] = b;
    return b;
  }

  /** The block at `pc`, if any (for tools and tests; the hart reads the cache inline). */
  lookup(pc: number): Block | null {
    const i = slotOf(pc);
    return this.tags[i] === pc ? this.vals[i] : this.fill(i, pc);
  }

  /** Drops every block (memory was remapped or rewritten behind the bus's back). */
  flush() {
    this.blocks.clear();
    this.tags.fill(EMPTY);
    this.vals.fill(null);
    for (const m of this.mems) m.code.fill(0);
    this.mems.clear();
  }

  /** A store hit code-marked bytes of `mem` at `off`: drop the blocks covering that chunk. */
  invalidate(mem: Mem, off: number) {
    const chunk = off >>> CODE_SHIFT;
    const lo = chunk << CODE_SHIFT;
    const hi = lo + (1 << CODE_SHIFT);
    for (const [pc, b] of this.blocks) {
      if (b.mem !== mem || !overlaps(b, lo, hi)) continue;
      this.blocks.delete(pc);
      this.invalidations++;
      const r = (this.rebuilds.get(pc) ?? 0) + 1;
      this.rebuilds.set(pc, r);
      if (r >= MAX_REBUILDS) this.never.add(pc);
      const i = slotOf(pc);
      if (this.tags[i] === pc) {
        this.vals[i] = null;
        this.hitc[i] = r >= MAX_REBUILDS ? -1 : 0;
      }
    }
    // Clear the mark: blocks still overlapping the chunk re-mark it when they are rebuilt.
    mem.code[chunk] = 0;
    for (const b of this.blocks.values()) if (b.mem === mem && overlaps(b, lo, hi)) this.mark(b);
  }

  private mark(b: Block) {
    const m = b.mem;
    const s = b.segs;
    for (let i = 0; i < s.length; i += 2) for (let c = s[i] >>> CODE_SHIFT; c <= (s[i + 1] - 1) >>> CODE_SHIFT; c++) m.code[c] = 1;
    this.mems.add(m);
  }

  private compile(pc: number, bus: Bus): Block | null {
    const pg = bus.page(pc);
    if (!pg || pc & 1) return null;
    const u16 = pg.m.u16;
    let src = '';
    let p = pc;
    let n = 0;
    /** Start of the straight run being compiled; jumps followed inside the page start a new one. */
    let seg = pc;
    const segs: number[] = [];
    const seen = new Set<number>();
    for (;;) {
      const po = p & 0xffff;
      if (n >= MAX_INSNS || ((p ^ pc) & ~0xffff) !== 0 || po > 0xfffc || seen.has(p)) {
        // An empty block (pc in the last halfword of a page) would make no progress: the hart
        // would call it forever. Leave that instruction to the interpreter.
        if (n === 0) return null;
        src += `x[32]=${n};return ${p | 0};`;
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
        // JAL: link, then keep compiling at the target when it is in the same page.
        const rd = (ins >> 7) & 31;
        const imm = ((ins >> 11) & 0xfff00000) | (ins & 0xff000) | ((ins >> 9) & 0x800) | ((ins >> 20) & 0x7fe);
        const t = (p + imm) | 0;
        if (rd) src += `x[${rd}]=${next};`;
        n++;
        if (((t ^ pc) & ~0xffff) !== 0 || n >= MAX_INSNS || seen.has(t)) {
          src += `x[32]=${n};return ${t};`;
          p = next;
          break;
        }
        segs.push(seg, next);
        seg = p = t;
        continue;
      }
      if (op === 0x63) {
        // Branch: a side exit when taken, then on down the fall-through path.
        const f3 = (ins >> 12) & 7;
        const cmp = BRANCH[f3];
        if (!cmp) {
          if (n === 0) return null;
          src += `x[32]=${n};return ${p | 0};`;
          break;
        }
        const X1 = `x[${(ins >> 15) & 31}]`;
        const X2 = `x[${(ins >> 20) & 31}]`;
        const t = (p + (((ins >> 19) & 0xfffff000) | ((ins << 4) & 0x800) | ((ins >> 20) & 0x7e0) | ((ins >> 7) & 0x1e))) | 0;
        const cond = f3 >= 6 ? `(${X1}>>>0)${cmp}(${X2}>>>0)` : `${X1}${cmp}${X2}`;
        n++;
        src += `if(${cond}){x[32]=${n};return ${t};}`;
        p = next;
        continue;
      }
      const g = ins === 0 ? null : gen(ins, p, len, n + 1);
      if (g === null) {
        if (n === 0) return null;
        src += `x[32]=${n};return ${p | 0};`;
        break;
      }
      src += g;
      n++;
      p = next;
      if (op === 0x67) break;
    }
    segs.push(seg, p);
    let fn: BlockFn;
    try {
      fn = new Function('mulhu', `return function b_${(pc >>> 0).toString(16)}(x, bus) {
let t=0,o=0,p=null;const P=bus.pages,W=bus.wpages;
${src}
}`)(mulhu);
    } catch {
      return null;
    }
    const base = pg.base - (pc & ~0xffff);
    let start = Infinity;
    let end = 0;
    for (let i = 0; i < segs.length; i += 2) {
      segs[i] += base;
      segs[i + 1] += base;
      start = Math.min(start, segs[i]);
      end = Math.max(end, segs[i + 1]);
    }
    const b: Block = { fn, n, mem: pg.m, start, end, segs };
    this.mark(b);
    this.compiled++;
    return b;
  }
}

/** JS for one instruction, or null to leave it (and the rest of the block) to the interpreter. */
function gen(ins: number, pc: number, len: number, k: number): string | null {
  const rd = (ins >> 7) & 31;
  const rs1 = (ins >> 15) & 31;
  const rs2 = (ins >> 20) & 31;
  const f3 = (ins >> 12) & 7;
  const X1 = `x[${rs1}]`;
  const X2 = `x[${rs2}]`;
  const set = (e: string) => (rd ? `x[${rd}]=${e};` : '');
  const next = (pc + len) | 0;
  switch (ins & 0x7f) {
    case 0x37:
      return set(`${ins & 0xfffff000}`);
    case 0x17:
      return set(`${(pc + (ins & 0xfffff000)) | 0}`);
    case 0x67:
      return `{const t=(${X1}+${ins >> 20})&-2;${set(`${next}`)}x[32]=${k};return t;}`;
    case 0x03: {
      // RAM/ROM inline (t: address, p: its page), anything else through the bus.
      const a = `t=(${X1}+${ins >> 20})|0`;
      const off = 'p.base+(t&65535)';
      let e: string;
      if (f3 === 0) e = `((${a},p=P[t>>>16])!==null?p.u8[${off}]:bus.read8(t))<<24>>24`;
      else if (f3 === 4) e = `((${a},p=P[t>>>16])!==null?p.u8[${off}]:bus.read8(t))`;
      else if (f3 === 1) e = `((${a},p=P[t>>>16])!==null&&(t&1)===0?p.u16[(${off})>>1]:bus.read16(t))<<16>>16`;
      else if (f3 === 5) e = `((${a},p=P[t>>>16])!==null&&(t&1)===0?p.u16[(${off})>>1]:bus.read16(t))`;
      else if (f3 === 2) e = `((${a},p=P[t>>>16])!==null&&(t&3)===0?p.i32[(${off})>>2]:bus.read32(t))`;
      else return null;
      return rd ? `x[${rd}]=${e};` : `${e};`;
    }
    case 0x23: {
      // Direct to RAM unless a reservation is being watched; code-marked bytes invalidate blocks.
      const a = `t=(${X1}+${((ins >> 20) & ~31) | ((ins >> 7) & 31)})|0`;
      const hit = `{o=p.base+(t&65535);`;
      const code = `if(p.code[o>>8]!==0)bus.onCodeWrite?.(p.m,o);}`;
      if (f3 === 0) return `${a};if((p=W[t>>>16])!==null&&!bus.watch)${hit}p.u8[o]=${X2};${code}else bus.write8(t,${X2}&255);`;
      if (f3 === 1)
        return `${a};if((t&1)===0&&(p=W[t>>>16])!==null&&!bus.watch)${hit}p.u16[o>>1]=${X2};${code}else bus.write16(t,${X2}&65535);`;
      if (f3 === 2) return `${a};if((t&3)===0&&(p=W[t>>>16])!==null&&!bus.watch)${hit}p.i32[o>>2]=${X2};${code}else bus.write32(t,${X2});`;
      return null;
    }
    case 0x13: {
      const imm = ins >> 20;
      switch (f3) {
        case 0:
          return set(`${X1}+${imm}`);
        case 1:
          return set(`${X1}<<${imm & 31}`);
        case 2:
          return set(`${X1}<${imm}?1:0`);
        case 3:
          return set(`(${X1}>>>0)<${imm >>> 0}?1:0`);
        case 4:
          return set(`${X1}^${imm}`);
        case 5:
          return set(imm & 0x400 ? `${X1}>>${imm & 31}` : `${X1}>>>${imm & 31}`);
        case 6:
          return set(`${X1}|${imm}`);
        default:
          return set(`${X1}&${imm}`);
      }
    }
    case 0x33: {
      const f7 = ins >>> 25;
      if (!rd) return '';
      if (f7 === 1) {
        const ab = `const a=${X1},b=${X2};`;
        switch (f3) {
          case 0:
            return set(`Math.imul(${X1},${X2})`);
          case 1:
            return `{${ab}x[${rd}]=mulhu(a,b)-(a<0?b:0)-(b<0?a:0);}`;
          case 2:
            return `{${ab}x[${rd}]=mulhu(a,b)-(a<0?b:0);}`;
          case 3:
            return set(`mulhu(${X1},${X2})`);
          case 4:
            return `{${ab}x[${rd}]=b===0?-1:a===-2147483648&&b===-1?a:(a/b)|0;}`;
          case 5:
            return `{${ab}x[${rd}]=b===0?-1:((a>>>0)/(b>>>0))|0;}`;
          case 6:
            return `{${ab}x[${rd}]=b===0?a:a===-2147483648&&b===-1?0:a%b;}`;
          default:
            return `{${ab}x[${rd}]=b===0?a:(a>>>0)%(b>>>0);}`;
        }
      }
      switch (f3) {
        case 0:
          return set(f7 ? `${X1}-${X2}` : `${X1}+${X2}`);
        case 1:
          return set(`${X1}<<(${X2}&31)`);
        case 2:
          return set(`${X1}<${X2}?1:0`);
        case 3:
          return set(`(${X1}>>>0)<(${X2}>>>0)?1:0`);
        case 4:
          return set(`${X1}^${X2}`);
        case 5:
          return set(f7 ? `${X1}>>(${X2}&31)` : `${X1}>>>(${X2}&31)`);
        case 6:
          return set(`${X1}|${X2}`);
        default:
          return set(`${X1}&${X2}`);
      }
    }
    case 0x0f:
      return '';
  }
  return null;
}
