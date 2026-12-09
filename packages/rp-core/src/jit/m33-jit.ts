/**
 * picocalcemu: a trace JIT for the RP2350's Cortex-M33 cores, built on M0Jit's block cache,
 * chaining and invalidation.
 *
 * Thumb-2 code is translated into JavaScript functions that keep registers and flags in locals.
 * The common integer instructions are compiled; anything else (FPU, coprocessors, system
 * instructions, exclusives, saturating and SIMD arithmetic...) is run by the interpreter from
 * inside the block: registers are written back, CortexM33Core.executeInstruction runs that one
 * instruction and the block carries on unless it branched, slept or has an interrupt to take.
 * IT blocks become `if` statements (or are interpreted whole when they hold anything the JIT
 * leaves to the interpreter). Semantics and cycle counts follow the interpreter exactly; only
 * interrupts and clock ticks are checked per block instead of per instruction.
 */
import type { CortexM0Core } from '../cortex-m0-core.js';
import type { CortexM33Core } from '../cortex-m33-core.js';
import { jitFP } from '../m33-fpu.js';
import { RPTimer } from '../peripherals/timer.js';
import { FLASH_START_ADDRESS, RAM_START_ADDRESS } from '../rp2040.js';
import type { RP2350 } from '../rp2350.js';
import { type Block, M0Jit, condExpr, condFlags } from './m0-jit.js';
import { RpBlock, WasmBackend } from './m33-wasm.js';

const FN = 1;
const FZ = 2;
const FC = 4;
const FV = 8;
const NZ = FN | FZ;
const NZC = NZ | FC;
const FALL = 15;

interface Insn {
  pc: number;
  hw1: number;
  hw2: number;
  size: number;
  tag: string;
  fr: number;
  fw: number;
  /** Transfers control (branch, call, return). */
  term: boolean;
  /** IT condition, or -1 outside IT blocks. */
  cond: number;
  liveOut: number;
  /** A terminator the trace continues past: where it goes next (-1: it ends the block). */
  follow: number;
  /** For a followed return: the address the traced call pushed. For ldrpc: where it jumps. */
  ret: number;
  /** For a followed conditional branch: the compiled path it takes when the branch is taken. */
  taken: Path | null;
  /** A return (bx/pop/ldm) whose traced call returns to the block start: it may loop. */
  loopRet: boolean;
}

/** A straight run of a trace: its instructions, and where it goes after the last one. */
interface Path {
  insns: Insn[];
  end: number;
}

type Dec = [tag: string, fr: number, fw: number, term: boolean];

const INTERP: Dec = ['interp', FALL, FALL, false];
/** Interpreted, and the trace ends after it (it branches or stops the core). */
const INTERP_END: Dec = ['interpEnd', FALL, FALL, false];
/** Ends the trace before the instruction (BKPT). */
const STOP: Dec = ['stop', FALL, FALL, false];

function popcount(x: number) {
  let n = 0;
  for (; x; x &= x - 1) n++;
  return n;
}

/** The registers below `n` set in `list`, lowest first. */
function bits(list: number, n: number) {
  const out: number[] = [];
  for (let i = 0; i < n; i++) if (list & (1 << i)) out.push(i);
  return out;
}

function ror(v: number, n: number) {
  n &= 31;
  return n ? ((v >>> n) | (v << (32 - n))) >>> 0 : v >>> 0;
}

/** ThumbExpandImm_C: [value, carry out (null: unchanged)]. */
function expandImm(imm12: number): [number, boolean | null] {
  if (imm12 >>> 10 === 0) {
    const imm8 = imm12 & 0xff;
    switch ((imm12 >>> 8) & 3) {
      case 0:
        return [imm8, null];
      case 1:
        return [((imm8 << 16) | imm8) >>> 0, null];
      case 2:
        return [((imm8 << 24) | (imm8 << 8)) >>> 0, null];
      default:
        return [(imm8 * 0x01010101) >>> 0, null];
    }
  }
  const r = ror(0x80 | (imm12 & 0x7f), (imm12 >>> 7) & 0x1f);
  return [r, r >>> 31 === 1];
}

/** Data-processing ops (shifted register / modified immediate) the JIT compiles. */
const DP_OPS = new Set([0, 1, 2, 3, 4, 8, 10, 11, 13, 14]);

/** Flags a data-processing op reads and writes. `shiftC`: the operand's carry out exists. */
function dpFlags(op: number, S: boolean, shiftC: boolean, readsC: boolean): [number, number] {
  const fr = readsC || op === 10 || op === 11 ? FC : 0;
  if (!S) return [fr, 0];
  if (op <= 4) return [fr, shiftC ? NZC : NZ];
  return [fr, FALL];
}

function decode16(op: number, inIT: boolean): Dec {
  const setflags = !inIT;
  switch (op >>> 11) {
    case 0:
    case 1:
    case 2: {
      const imm5 = (op >>> 6) & 0x1f;
      return ['shi', 0, setflags ? (op >>> 11 === 0 && imm5 === 0 ? NZ : NZC) : 0, false];
    }
    case 3:
      return ['addsub3', 0, setflags ? FALL : 0, false];
    case 4:
      return ['movi8', 0, setflags ? NZ : 0, false];
    case 5:
      return ['cmpi8', 0, FALL, false];
    case 6:
      return ['addi8', 0, setflags ? FALL : 0, false];
    case 7:
      return ['subi8', 0, setflags ? FALL : 0, false];
    case 8:
      if (op & 0x400) {
        switch ((op >>> 8) & 3) {
          case 0:
            return (((op >>> 4) & 8) | (op & 7)) === 15 ? INTERP_END : ['addhi', 0, 0, false];
          case 1:
            return ['cmphi', 0, FALL, false];
          case 2:
            return (((op >>> 4) & 8) | (op & 7)) === 15 ? INTERP_END : ['movhi', 0, 0, false];
          default:
            return op & 0x80 ? ['blx', 0, 0, true] : ['bx', 0, 0, true];
        }
      }
      switch ((op >>> 6) & 0xf) {
        case 2:
        case 3:
        case 4:
        case 7:
          return ['dp16', setflags ? FC : 0, setflags ? NZC : 0, false];
        case 5:
        case 6:
          return ['dp16', FC, setflags ? FALL : 0, false];
        case 8:
          return ['dp16', 0, NZ, false];
        case 9:
          return ['dp16', 0, setflags ? FALL : 0, false];
        case 10:
        case 11:
          return ['dp16', 0, FALL, false];
        default:
          return ['dp16', 0, setflags ? NZ : 0, false];
      }
    case 9:
      return ['ldrlit', 0, 0, false];
    case 10:
    case 11:
      return ['ldstr', 0, 0, false];
    case 12:
    case 13:
    case 14:
    case 15:
    case 16:
    case 17:
      return ['ldsti', 0, 0, false];
    case 18:
      return ['strsp', 0, 0, false];
    case 19:
      return ['ldrsp', 0, 0, false];
    case 20:
      return ['adr', 0, 0, false];
    case 21:
      return ['addrsp', 0, 0, false];
    case 22:
    case 23:
      switch ((op >>> 8) & 0xf) {
        case 0:
          return ['spadj', 0, 0, false];
        case 1:
        case 3:
        case 9:
        case 11:
          return ['cbz', 0, 0, true];
        case 2:
          return ['ext16', 0, 0, false];
        case 4:
        case 5:
          return ['push', 0, 0, false];
        case 10:
          return ((op >>> 6) & 3) === 2 ? INTERP_END : ['rev16x', 0, 0, false];
        case 12:
        case 13:
          return op & 0x100 ? ['pop', 0, 0, true] : ['pop', 0, 0, false];
        case 15: {
          if (op & 0xf) return ['it', 0, 0, false];
          const hint = (op >>> 4) & 0xf;
          return hint === 2 || hint === 3 ? INTERP_END : hint === 4 ? INTERP : ['nop', 0, 0, false];
        }
        case 6:
          return INTERP; // CPS
        case 14:
          return STOP; // BKPT: left to the interpreter, outside any block
        default:
          return INTERP_END; // undefined
      }
    case 24:
      return ['stm16', 0, 0, false];
    case 25:
      return ['ldm16', 0, 0, false];
    case 26:
    case 27: {
      const cond = (op >>> 8) & 0xf;
      if (cond >= 0xe) return INTERP_END; // UDF, SVC
      return ['bcond', condFlags(cond), 0, true];
    }
    case 28:
      return ['b', 0, 0, true];
  }
  return INTERP_END;
}

/**
 * FP instructions (coprocessors 10/11), mirroring the checks of m33-fpu.ts executeFP: undefined
 * encodings are left to the interpreter, which raises the fault.
 */
function decodeFP(hw1: number, hw2: number): Dec {
  if ((hw1 & 0xfe00) === 0xec00) {
    const P = (hw1 & 0x100) !== 0;
    const U = (hw1 & 0x80) !== 0;
    const W = (hw1 & 0x20) !== 0;
    const D = (hw1 >>> 6) & 1;
    const Vd = hw2 >>> 12;
    const dbl = (hw2 & 0x100) !== 0;
    const imm8 = hw2 & 0xff;
    if (!P && !U && !W) {
      if (!D || (hw2 & 0xd0) !== 0x10) return INTERP_END;
      const M = (hw2 >>> 5) & 1;
      const Vm = hw2 & 0xf;
      const first = dbl ? ((M << 4) | Vm) * 2 : (Vm << 1) | M;
      return first > 30 ? INTERP_END : ['vmov2', 0, 0, false];
    }
    if (P && !W) return ['vldr', 0, 0, false];
    if (P === U) return INTERP_END;
    const first = dbl ? ((D << 4) | Vd) * 2 : (Vd << 1) | D;
    const words = dbl ? imm8 & ~1 : imm8;
    if (words === 0 || first + words > 32) return INTERP_END;
    return (hw1 & 0xf) === 15 ? INTERP : ['vldm', 0, 0, false];
  }
  if ((hw1 & 0xef00) !== 0xee00) return INTERP_END;
  const top = (hw2 >>> 7) & 1;
  if (hw2 & 0x10) {
    if (hw1 & 0x1000) return INTERP_END;
    const opc1 = (hw1 >>> 5) & 7;
    if ((hw2 & 0x100) === 0) {
      if (opc1 === 0) return ['vmovs', 0, 0, false];
      if (opc1 === 7) return ['vmrs', 0, hw1 & 0x10 && hw2 >>> 12 === 15 ? FALL : 0, false];
      return INTERP_END;
    }
    if ((opc1 & 6) !== 0 || (hw2 & 0x60) !== 0) return INTERP_END;
    const d = (top << 4) | (hw1 & 0xf);
    return d * 2 + ((hw1 >>> 5) & 1) > 31 ? INTERP_END : ['vmovs', 0, 0, false];
  }
  if (hw2 & 0x100) return INTERP_END; // double precision
  if (hw1 & 0x1000) {
    if ((hw1 & 0xff80) === 0xfe00 && (hw2 & 0x50) === 0) {
      return ['vsel', condFlags([0x0, 0x6, 0xa, 0xc][(hw1 >>> 4) & 3]), 0, false];
    }
    if (
      ((hw1 & 0xffb0) === 0xfe80 && (hw2 & 0x10) === 0) ||
      ((hw1 & 0xffbc) === 0xfeb8 && (hw2 & 0xd0) === 0x40) ||
      ((hw1 & 0xffbc) === 0xfebc && (hw2 & 0x50) === 0x40)
    ) {
      return ['fpdp', 0, 0, false];
    }
    return INTERP_END;
  }
  const opc1 = ((hw1 >>> 5) & 4) | ((hw1 >>> 4) & 3);
  if (opc1 === 4 && hw2 & 0x40) return INTERP_END;
  if (opc1 === 7 && hw2 & 0x40) {
    const opc2 = hw1 & 0xf;
    if (opc2 === 9 || (opc2 === 7 && top)) return INTERP_END;
    if (opc2 === 10 || opc2 === 11 || opc2 === 14 || opc2 === 15) {
      const imm = ((hw2 & 0xf) << 1) | ((hw2 >>> 5) & 1);
      if ((top ? 32 : 16) - imm < 0) return INTERP_END;
    }
  }
  return ['fpdp', 0, 0, false];
}

function decode32(hw1: number, hw2: number): Dec {
  if ((hw1 & 0xec00) === 0xec00 && (hw2 & 0x0e00) === 0x0a00) return decodeFP(hw1, hw2);
  const op1 = (hw1 >>> 11) & 3;
  const op2 = (hw1 >>> 4) & 0x7f;
  if (op1 === 1) {
    if ((op2 & 0x64) === 0) {
      // LDM / STM
      const op = (hw1 >>> 7) & 3;
      const L = (hw1 & 0x10) !== 0;
      const Rn = hw1 & 0xf;
      if ((op !== 1 && op !== 2) || Rn === 15) return INTERP_END;
      if (hw2 & 0x8000) return L && op === 1 ? ['ldmpc', 0, 0, true] : INTERP_END;
      return [L ? 'ldm32' : 'stm32', 0, 0, false];
    }
    if ((op2 & 0x64) === 0x04) {
      const o1 = (hw1 >>> 7) & 3;
      const o2 = (hw1 >>> 4) & 3;
      const Rn = hw1 & 0xf;
      const Rt = hw2 >>> 12;
      if (o1 === 0 && o2 <= 1) {
        // LDREX / STREX (TT has Rt = 15)
        if (Rn === 15 || Rt === 15 || (o2 === 0 && ((hw2 >>> 8) & 0xf) === 15)) return INTERP;
        return [o2 ? 'ldrex' : 'strex', 0, 0, false];
      }
      if (o1 & 2 || o2 & 2) {
        const W = (hw1 & 0x20) !== 0;
        return W && (hw1 & 0xf) === 15 ? INTERP : ['ldrd', 0, 0, false];
      }
      if (o1 === 1 && o2 === 1 && ((hw2 >>> 4) & 0xf) <= 1) return ['tbb', 0, 0, true];
      // LDREXB/H, LDA(EX)(B/H), STREXB/H, STL(EX)(B/H)
      const op3 = (hw2 >>> 4) & 0xf;
      if (o1 === 1 && o2 <= 1 && EXCL_OPS.has(op3)) {
        // the status register of a store-exclusive is hw2[3:0]
        if (Rn === 15 || Rt === 15 || (o2 === 0 && (op3 & 8) !== 8 && (hw2 & 0xf) === 15)) return INTERP;
        if (o2 === 0 && op3 >= 12 && (hw2 & 0xf) === 15) return INTERP;
        return [o2 ? 'ldrexb' : 'strexb', 0, 0, false];
      }
      return INTERP;
    }
    if ((op2 & 0x60) === 0x20) {
      const op = (hw1 >>> 5) & 0xf;
      if (!DP_OPS.has(op)) return INTERP;
      const S = (hw1 & 0x10) !== 0;
      const imm5 = ((hw2 >>> 10) & 0x1c) | ((hw2 >>> 6) & 3);
      const type = (hw2 >>> 4) & 3;
      const rrx = type === 3 && imm5 === 0;
      const [fr, fw] = dpFlags(op, S, !(type === 0 && imm5 === 0), rrx);
      return ['dpsr', fr, fw, false];
    }
    return INTERP; // coprocessor / FPU
  }
  if (op1 === 2) {
    if (hw2 & 0x8000) {
      const b1 = (hw2 >>> 12) & 7;
      const op = (hw1 >>> 4) & 0x7f;
      if (b1 & 1) return [b1 & 4 ? 'bl' : 'bw', 0, 0, true];
      if (b1 & 4) return INTERP_END;
      if ((op & 0x38) !== 0x38) return ['bcondw', condFlags((hw1 >>> 6) & 0xf), 0, true];
      if (op === 0x3b) return ((hw2 >>> 4) & 0xf) === 2 ? INTERP : ['nop', 0, 0, false];
      if (op === 0x3a) {
        const hint = hw2 & 0xff;
        return hint >= 2 && hint <= 4 ? (hint === 4 ? INTERP : INTERP_END) : ['nop', 0, 0, false];
      }
      return INTERP; // MSR, MRS, UDF
    }
    if (hw1 & 0x200) {
      switch ((hw1 >>> 4) & 0x1f) {
        case 0:
          return ['addw', 0, 0, false];
        case 4:
          return ['movw', 0, 0, false];
        case 10:
          return ['subw', 0, 0, false];
        case 12:
          return ['movt', 0, 0, false];
        case 20:
          return ['sbfx', 0, 0, false];
        case 22:
          return ['bfi', 0, 0, false];
        case 28:
          return ['ubfx', 0, 0, false];
      }
      return INTERP;
    }
    const op = (hw1 >>> 5) & 0xf;
    if (!DP_OPS.has(op)) return INTERP;
    const S = (hw1 & 0x10) !== 0;
    const imm12 = ((hw1 & 0x400) << 1) | ((hw2 >>> 4) & 0x700) | (hw2 & 0xff);
    const [fr, fw] = dpFlags(op, S, expandImm(imm12)[1] !== null, false);
    return ['dpmi', fr, fw, false];
  }
  if ((op2 & 0x71) === 0x00 || (op2 & 0x67) === 0x01 || (op2 & 0x67) === 0x03 || (op2 & 0x67) === 0x05) {
    const S = (hw1 & 0x100) !== 0;
    const A = (hw1 & 0x80) !== 0;
    const size = (hw1 >>> 5) & 3;
    const L = (hw1 & 0x10) !== 0;
    const Rn = hw1 & 0xf;
    const Rt = hw2 >>> 12;
    // LDR PC, [PC, #imm]: a linker veneer (long branch); compile() reads the literal.
    if (Rt === 15 && Rn === 15 && L && !S && size === 2) return ['ldrpc', 0, 0, true];
    // LDR PC, [Rn, #imm12] / [Rn, Rm, LSL #n]: an indirect branch (jump tables).
    if (Rt === 15 && Rn !== 15 && L && !S && size === 2) {
      if (A || ((hw2 & 0xfc0) === 0 && (hw2 & 0xf) < 13)) return ['ldrpcr', 0, 0, true];
      return INTERP_END;
    }
    if (size === 3 || (!L && S) || Rt === 15 || (Rn === 15 && !L)) return INTERP_END;
    if (Rn !== 15 && !A) {
      if (hw2 & 0x800) {
        if (!(hw2 & 0x400) && !(hw2 & 0x100)) return INTERP_END;
      } else if ((hw2 & 0xfc0) !== 0) return INTERP_END;
    }
    return ['ldst32', 0, 0, false];
  }
  if ((op2 & 0x70) === 0x20) {
    if ((hw2 & 0xf000) !== 0xf000) return INTERP_END;
    const o1 = (hw1 >>> 4) & 0xf;
    const o2 = (hw2 >>> 4) & 0xf;
    if (o2 === 0 && o1 < 8) return ['shreg', o1 & 1 ? FC : 0, o1 & 1 ? NZC : 0, false];
    if (o2 & 8 && o1 < 6) return ['ext32', 0, 0, false];
    if ((o1 & 0xc) === 8 && (o2 & 0xc) === 8) {
      const sub = ((o1 & 3) << 2) | (o2 & 3);
      if ((sub >= 4 && sub <= 7) || sub === 12) return ['misc32', 0, 0, false];
    }
    return INTERP;
  }
  if ((op2 & 0x78) === 0x30) {
    const o1 = (hw1 >>> 4) & 7;
    const o2 = (hw2 >>> 4) & 3;
    if (o1 === 0 && o2 <= 1) return ['mla', 0, 0, false];
    return INTERP;
  }
  if ((op2 & 0x78) === 0x38) {
    const o1 = (hw1 >>> 4) & 7;
    const o2 = (hw2 >>> 4) & 0xf;
    if (((o1 === 0 || o1 === 2 || o1 === 4 || o1 === 6) && o2 === 0) || ((o1 === 1 || o1 === 3) && o2 === 15)) {
      return ['lmul', 0, 0, false];
    }
    return INTERP;
  }
  return INTERP;
}

/** Tags a conditional instruction may have inside a compiled IT block. */
/** op3 of the byte/halfword exclusives and load-acquire/store-release forms. */
const EXCL_OPS = new Set([4, 5, 8, 9, 10, 12, 13, 14]);
const IT_TERMS = new Set(['b', 'bw', 'bl', 'bx', 'blx', 'pop', 'ldmpc', 'tbb']);

/** 32x32 -> 64 multiplies for the generated code. */
const Mul = {
  hi: 0,
  u(a: number, b: number) {
    const aL = a & 0xffff;
    const aH = a >>> 16;
    const bL = b & 0xffff;
    const bH = b >>> 16;
    const ll = aL * bL;
    const lh = aL * bH;
    const hl = aH * bL;
    const mid = (ll >>> 16) + (lh & 0xffff) + (hl & 0xffff);
    Mul.hi = (aH * bH + (lh >>> 16) + (hl >>> 16) + Math.floor(mid / 0x10000)) | 0;
    return ((mid & 0xffff) << 16) | (ll & 0xffff);
  },
  s(a: number, b: number) {
    const lo = Mul.u(a >>> 0, b >>> 0);
    let hi = Mul.hi >>> 0;
    if (a & 0x80000000) hi -= b >>> 0;
    if (b & 0x80000000) hi -= a >>> 0;
    Mul.hi = hi | 0;
    return lo;
  },
};

const WB = '/*WB*/';
const RL = '/*RL*/';
const SPIN = '/*SPIN*/';

/** Placeholder for the link code of exit `k`, after `x` cycles (filled in by gen()). */
const chain = (k: number, x: string) => `/*CH${k}|${x}*/`;
/** The same for an indirect exit: a link slot holding another target is refilled from the cache. */
const chainInd = (k: number, x: string) => `/*CI${k}|${x}*/`;
const CHAIN = /\/\*C([HI])(\d+)\|([^*]*)\*\//g;
/** Blocks one block may call directly before returning to step(). */
const CHAIN_DEPTH = 64;

class Gen {
  out: string[] = [];
  used = new Set<number>();
  written = new Set<number>();
  flagsUsed = 0;
  flagsWritten = 0;
  /** Static cycles since the block (iteration) start, before the current instruction. */
  k = 0;
  /** Extra cycles of the current instruction, charged when it ends. */
  extra = 0;
  /** The current instruction is conditional (inside an IT block). */
  cond = false;
  hasStore = false;
  /** Locals are older than `registers` (an interpreted instruction ran): reload before use. */
  stale = false;
  /** The previous instruction was interpreted (registers are already written back). */
  lastInterp = false;
  /** The block uses the FP registers. */
  fp = false;
  /** Some path of the block goes back to its start: the body runs inside `for (;;)`. */
  loop = false;
  /** Loop blocks count memory changes and I/O in core.spinIo (see CortexM0Core.spinCheck). */
  spin = false;
  /** The block runs an instruction in the interpreter. */
  interp = false;
  /** Exits emitted so far: each has a link slot (see M0Jit.lnk). */
  links = 0;
  /** Side exits emitted so far: each has a taken counter (see M33Jit.sideExit). */
  sides = 0;
  /** Some exit breaks to the shared direct (XH) or BX (XB) exit tail at the end of the block. */
  tailH = false;
  tailB = false;

  constructor(
    readonly sramLen: number,
    /** XIP offsets below this read the flash directly (at offset + flashShift). */
    readonly flashLen: number,
    readonly flashShift = 0,
  ) {}

  r(n: number) {
    this.used.add(n);
    return `r${n}`;
  }
  w(n: number, expr: string) {
    if (n === 15) return; // the interpreter overwrites the PC with the next address
    this.used.add(n);
    this.written.add(n);
    this.out.push(`r${n} = ${expr};`);
  }
  emit(s: string) {
    this.out.push(s);
  }
  /** Brings locals up to date before compiled code uses them. */
  fresh() {
    if (this.stale) {
      this.emit(RL);
      this.stale = false;
    }
    this.lastInterp = false;
  }
  sync() {
    return `core.cycles = c0 + x + ${this.k};`;
  }
  resync() {
    return `x = core.cycles - c0 - ${this.k};`;
  }
  /** Leaves for `pcExpr`; `computed` (a target that varies) also chains to any compiled block. */
  exit(pcExpr: string, cycles: number, extra = '', computed = false) {
    const k = this.k + cycles;
    if (!extra && !computed) {
      // A fixed target: the shared tail writes back, links and returns (keeps blocks small).
      this.tailH = true;
      return `ek = ${k}; ep = ${pcExpr}; el = ${this.links++}; break XH;`;
    }
    const ch = (computed ? chainInd : chain)(this.links++, `x + ${k}`);
    return `${WB} core.cycles = c0 + x + ${k}; R[15] = ${pcExpr};${extra} ${ch} return x + ${k};`;
  }
  /** Leaves through BXWritePC (which handles exception returns and charges the branch). */
  exitBX(val: string, cycles: number) {
    this.tailB = true;
    return `ev = ${val}; ek = ${this.k + cycles}; el = ${this.links++}; break XB;`;
  }

  /** Loads into `v` (int32); `signed` sign-extends narrow loads. */
  load(size: 1 | 2 | 4, addr: string, signed = false) {
    const lim = this.sramLen - size + 1;
    const get = size === 4 ? 'getInt32(o, true)' : size === 2 ? 'getUint16(o, true)' : 'getUint8(o)';
    const al = size === 4 ? '(a & 3) === 0 && ' : '';
    // SRAM inline; flash and the bus in jit.ldN (see M33Jit.ld32).
    this.emit(
      `a = (${addr}) | 0;` +
        `if (${al}(o = (a - ${RAM_START_ADDRESS}) >>> 0) < ${lim}) v = S.${get};` +
        `else { v = jit.ld${size * 8}(core, a, c0 + x + ${this.k}, ${this.spin ? 1 : 0}); ${this.resync()} }`,
    );
    if (signed && size === 2) this.emit(`v = (v << 16) >> 16;`);
    if (signed && size === 1) this.emit(`v = (v << 24) >> 24;`);
  }

  /**
   * LDM-style: loads words base, base+4... into registers `regs`, then (with `pc`) one more word
   * into `v`. One alignment and range check covers the whole list; otherwise word by word.
   */
  loadMany(base: string, regs: number[], pc = false) {
    const n = regs.length + (pc ? 1 : 0);
    if (n >= 2) {
      this.emit(`a = (${base}) | 0; if ((a & 3) === 0 && (o = (a - ${RAM_START_ADDRESS}) >>> 0) < ${this.sramLen - 4 * n + 1}) {`);
      regs.forEach((r, i) => this.w(r, `S.getInt32(o + ${4 * i}, true)`));
      if (pc) this.emit(`v = S.getInt32(o + ${4 * regs.length}, true);`);
      this.emit('} else {');
    }
    regs.forEach((r, i) => {
      this.load(4, `${base} + ${4 * i}`);
      this.w(r, 'v');
    });
    if (pc) this.load(4, `${base} + ${4 * regs.length}`);
    if (n >= 2) this.emit('}');
  }

  /** STM-style: stores `vals` to base, base+4...; one range check covers the whole list. */
  storeMany(base: string, vals: string[]) {
    const n = vals.length;
    const fast = n >= 2 && !this.spin;
    if (fast) {
      this.hasStore = true;
      this.emit(`a = (${base}) | 0; if ((o = (a - ${RAM_START_ADDRESS}) >>> 0) < ${this.sramLen - 4 * n + 1}) {`);
      vals.forEach((v, i) => this.emit(`S.setInt32(o + ${4 * i}, ${v}, true);`));
      this.emit(`if ((P[o >>> 8] | P[(o + ${4 * n - 1}) >>> 8]) !== 0) {`);
      vals.forEach((_, i) => this.emit(`jit.written(o + ${4 * i}, 4);`));
      this.emit('}');
      this.emit('} else {');
    }
    vals.forEach((v, i) => this.store(4, `${base} + ${4 * i}`, v));
    if (fast) this.emit('}');
  }

  store(size: 1 | 2 | 4, addr: string, val: string) {
    this.hasStore = true;
    const lim = this.sramLen - size + 1;
    const set =
      size === 4 ? `S.setInt32(o, ${val}, true)` : size === 2 ? `S.setUint16(o, ${val}, true)` : `S.setUint8(o, ${val})`;
    // In a loop, only a store that changes memory counts as a change (a spin may push and pop).
    const changed = !this.spin
      ? ''
      : size === 4
        ? `if (S.getInt32(o, true) !== ((${val}) | 0)) core.spinIo++; `
        : size === 2
          ? `if (S.getUint16(o, true) !== ((${val}) & 0xffff)) core.spinIo++; `
          : `if (S.getUint8(o) !== ((${val}) & 0xff)) core.spinIo++; `;
    this.emit(
      `a = (${addr}) | 0;` +
        `if ((o = (a - ${RAM_START_ADDRESS}) >>> 0) < ${lim}) { ${changed}${set}; if (P[o >>> 8] !== 0) jit.written(o, ${size}); }` +
        `else { jit.st${size * 8}(core, a, ${val}, c0 + x + ${this.k}, ${this.spin ? 1 : 0}); ${this.resync()} }`,
    );
  }

  flags(need: number, n: string | null, z: string | null, c: string | null, vv: string | null) {
    if (n !== null && need & FN) this.emit(`N = ${n};`);
    if (z !== null && need & FZ) this.emit(`Z = ${z};`);
    if (c !== null && need & FC) this.emit(`C = ${c};`);
    if (vv !== null && need & FV) this.emit(`V = ${vv};`);
  }
  /** a + b + carry into `res`. */
  add(need: number, a: string, b: string, carry: string | null) {
    if (need & FC) {
      this.emit(`t = (${a} >>> 0) + (${b} >>> 0)${carry ? ` + (${carry} ? 1 : 0)` : ''}; res = t | 0;`);
    } else {
      this.emit(`res = (${a} + ${b}${carry ? ` + (${carry} ? 1 : 0)` : ''}) | 0;`);
    }
    this.flags(need, 'res < 0', 'res === 0', 't > 0xffffffff', `((${a} ^ res) & (${b} ^ res)) < 0`);
  }
  /** a - b - !notBorrow into `res`. */
  sub(need: number, a: string, b: string, carry: string | null) {
    const borrow = carry ? ` - (${carry} ? 0 : 1)` : '';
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

  /** Shift by an immediate (DecodeImmShift + Shift_C) into `sh`; the carry out into `sc`. */
  shiftImm(src: string, type: number, imm5: number, wantC: boolean): boolean {
    let e: string;
    let c: string | null;
    if (type === 0) {
      if (imm5 === 0) {
        this.emit(`sh = ${src};`);
        return false;
      }
      e = `${src} << ${imm5}`;
      c = `((${src} >>> ${32 - imm5}) & 1) !== 0`;
    } else if (type === 1) {
      const n = imm5 || 32;
      e = n === 32 ? '0' : `(${src} >>> ${n}) | 0`;
      c = n === 32 ? `${src} < 0` : `((${src} >>> ${n - 1}) & 1) !== 0`;
    } else if (type === 2) {
      const n = imm5 || 32;
      e = n === 32 ? `${src} >> 31` : `${src} >> ${n}`;
      c = n === 32 ? `${src} < 0` : `((${src} >> ${n - 1}) & 1) !== 0`;
    } else if (imm5 === 0) {
      e = `(C ? -0x80000000 : 0) | (${src} >>> 1)`;
      c = `(${src} & 1) !== 0`;
    } else {
      e = `(${src} >>> ${imm5}) | (${src} << ${32 - imm5})`;
      c = null; // from the result
    }
    if (wantC) this.emit(`sc = ${c ?? `((${src} >>> ${imm5 - 1}) & 1) !== 0`};`);
    this.emit(`sh = ${e};`);
    return true;
  }

  /** Shift by a register amount (Shift_C, amount = low byte) into `res`; carry into C if `setC`. */
  shiftReg(src: string, type: number, amt: string, setC: boolean) {
    this.emit(`n = ${amt} & 0xff;`);
    switch (type) {
      case 0:
        if (setC) {
          this.emit(
            `if (n === 0) res = ${src}; else if (n < 32) { C = ((${src} >>> (32 - n)) & 1) !== 0; res = ${src} << n; } else { C = n === 32 && (${src} & 1) !== 0; res = 0; }`,
          );
        } else this.emit(`res = n < 32 ? ${src} << n : 0;`);
        return;
      case 1:
        if (setC) {
          this.emit(
            `if (n === 0) res = ${src}; else if (n < 32) { C = ((${src} >>> (n - 1)) & 1) !== 0; res = (${src} >>> n) | 0; } else { C = n === 32 && ${src} < 0; res = 0; }`,
          );
        } else this.emit(`res = n < 32 ? (${src} >>> n) | 0 : 0;`);
        return;
      case 2:
        if (setC) {
          this.emit(
            `if (n === 0) res = ${src}; else if (n < 32) { C = ((${src} >> (n - 1)) & 1) !== 0; res = ${src} >> n; } else { C = ${src} < 0; res = ${src} >> 31; }`,
          );
        } else this.emit(`res = ${src} >> (n < 32 ? n : 31);`);
        return;
      default:
        this.emit(`res = (${src} >>> (n & 31)) | (${src} << (32 - (n & 31)));`);
        if (setC) this.emit(`if (n !== 0) C = res < 0;`);
        return;
    }
  }
}

/** FPSCR bits that send FP arithmetic to the slow path: RMode and FZ. */
const FP_RMODE = 0x00c00000;
const FP_FZ = 0x01000000;
const FP_SLOW = FP_RMODE | FP_FZ;
const MIN_NORMAL = 1.1754943508222875e-38;
const MAX_SINGLE = 3.4028234663852886e38;

/** S register numbers d, n, m of an FP data-processing instruction. */
function fpRegs(hw1: number, hw2: number) {
  return [
    (((hw2 >>> 12) & 0xf) << 1) | ((hw1 >>> 6) & 1),
    ((hw1 & 0xf) << 1) | ((hw2 >>> 7) & 1),
    ((hw2 & 0xf) << 1) | ((hw2 >>> 5) & 1),
  ];
}

/** Value of register `n` as the interpreter reads it (the PC reads as the instruction + 4). */
function reg(g: Gen, n: number, pc: number) {
  return n === 15 ? String((pc + 4) | 0) : g.r(n);
}

export class M33Jit extends M0Jit {
  private readonly rp: RP2350;

  constructor(rp2350: RP2350) {
    super(rp2350);
    this.rp = rp2350;
    this.romSize = 0x8000;
    this.itCheck = true;
    rp2350.qmi.onTranslate = () => this.flushAll();
    const arena = (rp2350 as { arena?: RP2350['arena'] }).arena;
    if (arena && WasmBackend.enabled && typeof WebAssembly !== 'undefined')
      this.wasm = new WasmBackend(this, rp2350, arena);
  }

  /** The wasm backend blocks compile to (null: JavaScript only). */
  readonly wasm: WasmBackend | null = null;

  /** Entries of a JavaScript block before it compiles to wasm (1: compile to wasm straight away). */
  static wasmHot = 32;

  /** Compiles a hot block to wasm; it runs from its next entry on. */
  promote(b: RpBlock) {
    const ws = b.wsrc;
    b.wsrc = null;
    if (!ws || !b.valid || !this.wasm) return;
    const t = performance.now();
    const fn = this.wasm.build(b, ws);
    this.compileMs += performance.now() - t;
    if (fn) b.fn = fn;
  }

  protected override linkWasm(slot: number, b: Block) {
    this.wasm!.linkTo(slot, b);
  }

  protected override flashCode() {
    // Blocks are kept by XIP (virtual) address and read through the bus; a translation change
    // flushes them all.
    return true;
  }

  /** Instructions in one block, counting both sides of followed conditional branches. */
  static treeInsns = 128;
  /** Taken sides of conditional branches compiled into one block (besides hot ones). */
  static treeBranches = 12;
  /** Times a side exit is taken before the blocks that leave through it compile it in. */
  static sideHot = 256;
  /** Recompiles of one block start for hot side exits. */
  static maxRetires = 8;

  /*
   * Slow paths of compiled loads and stores (out of line, to keep blocks small): the XIP flash
   * window directly, else the bus with core.cycles at `cyc`; `spin` counts the access in
   * core.spinIo. Loads return int32; the block resyncs its cycle count from core.cycles.
   */
  ld32(core: CortexM33Core, a: number, cyc: number, spin: number) {
    core.cycles = cyc;
    const q = this.rp.qmi;
    const o = (a - FLASH_START_ADDRESS) >>> 0;
    if ((a & 3) === 0 && o < q.directLimit - 3) return this.flashView.getInt32(o + q.directShift, true);
    core.spinIo += spin;
    return core.jitRead32(a >>> 0) | 0;
  }
  ld16(core: CortexM33Core, a: number, cyc: number, spin: number) {
    core.cycles = cyc;
    const q = this.rp.qmi;
    const o = (a - FLASH_START_ADDRESS) >>> 0;
    if (o < q.directLimit - 1) return this.flashView.getUint16(o + q.directShift, true);
    core.spinIo += spin;
    return core.read16(a >>> 0);
  }
  ld8(core: CortexM33Core, a: number, cyc: number, spin: number) {
    core.cycles = cyc;
    const q = this.rp.qmi;
    const o = (a - FLASH_START_ADDRESS) >>> 0;
    if (o < q.directLimit) return this.flashView.getUint8(o + q.directShift);
    core.spinIo += spin;
    return core.read8(a >>> 0);
  }
  st32(core: CortexM33Core, a: number, v: number, cyc: number, spin: number) {
    core.cycles = cyc;
    core.spinIo += spin;
    core.write32(a >>> 0, v);
  }
  st16(core: CortexM33Core, a: number, v: number, cyc: number, spin: number) {
    core.cycles = cyc;
    core.spinIo += spin;
    core.write16(a >>> 0, v);
  }
  st8(core: CortexM33Core, a: number, v: number, cyc: number, spin: number) {
    core.cycles = cyc;
    core.spinIo += spin;
    core.write8(a >>> 0, v);
  }

  /** Branches whose taken side runs often: compiled first, past treeBranches. Value: serial. */
  private readonly hotSides = new Map<number, number>();
  private readonly retires = new Map<number, number>();
  private serial = 0;

  /**
   * Block `b` left sideHot times through the side exit of the conditional branch at `pc` (each
   * block counts its own exits). It is recompiled with the taken side in it (profile-guided
   * trace trees).
   */
  sideExit(b: Block, pc: number) {
    let at = this.hotSides.get(pc);
    if (at === undefined) this.hotSides.set(pc, (at = this.serial));
    // Compiled since the branch became hot: the side did not fit (or cannot be traced).
    if ((b.serial ?? 0) > at) return;
    const r = this.retires.get(b.start) ?? 0;
    if (r >= M33Jit.maxRetires) return;
    this.retires.set(b.start, r + 1);
    this.retire(b);
  }

  /**
   * Compiles a trace tree from `start`. The main path follows unconditional branches, calls and
   * returns, and the fall-through side of conditional branches; the taken sides are compiled as
   * further paths (breadth first, within the treeInsns/treeBranches budget), so the block leaves
   * only where both are out of budget.
   */
  protected override compile(start: number): Block {
    const rp = this.rp;
    const region = this.regionOf(start);
    const spans: number[] = [];
    let total = M0Jit.maxInsns > 1 ? M33Jit.treeInsns : 1;
    const pending: [Insn, Set<number>, number[]][] = [];
    const fetch = (pc: number) => {
      const hw1 = rp.readUint16(pc);
      const hw2 = hw1 >= 0xe800 ? rp.readUint16(pc + 2) : 0;
      return [hw1, hw2, hw1 >= 0xe800 ? 4 : 2];
    };
    const mk = (pc: number, hw1: number, hw2: number, size: number, d: Dec, cond: number): Insn => ({
      pc,
      hw1,
      hw2,
      size,
      tag: d[0],
      fr: d[1],
      fw: d[2],
      term: d[3],
      cond,
      liveOut: FALL,
      follow: -1,
      ret: -1,
      taken: null,
      loopRet: false,
    });
    const path = (from: number, seen: Set<number>, calls: number[]): Path => {
      const insns: Insn[] = [];
      const follows = (target: number) => target !== start && !seen.has(target) && this.regionOf(target) === region;
      const max = Math.min(M0Jit.maxInsns, total);
      spans.push(from, from);
      let pc = from;
      let ended = false;
      while (insns.length < max && !seen.has(pc) && !ended) {
        const [hw1, hw2, size] = fetch(pc);
        if (size === 2 && (hw1 & 0xff00) === 0xbf00 && hw1 & 0xf) {
          // Lockstep checking (one instruction per block): IT blocks are left to the interpreter.
          if (M0Jit.maxInsns === 1) break;
          // IT block: the IT and the instructions it covers, compiled or interpreted together.
          const first = (hw1 >>> 4) & 0xf;
          const mask = hw1 & 0xf;
          const count = mask & 1 ? 4 : mask & 2 ? 3 : mask & 4 ? 2 : 1;
          const group: Insn[] = [mk(pc, hw1, 0, 2, ['it', 0, 0, false], -1)];
          let ok = first !== 15;
          let at = pc + 2;
          for (let i = 0; i < count; i++) {
            const [h1, h2, sz] = fetch(at);
            const cond = i === 0 ? first : (first & 0xe) | ((mask >>> (4 - i)) & 1);
            const d = sz === 4 ? decode32(h1, h2) : decode16(h1, true);
            const ins = mk(at, h1, h2, sz, d, cond === 14 ? -1 : cond);
            if (d[0] === 'interp' || d[0] === 'interpEnd' || d[0] === 'stop' || d[0] === 'it' || d[0] === 'bcond' || d[0] === 'bcondw' || d[0] === 'cbz') ok = false;
            if (d[3] && (i < count - 1 || !IT_TERMS.has(d[0]))) ok = false;
            group.push(ins);
            at += sz;
          }
          for (const ins of group) {
            if (!ok) {
              ins.tag = 'interp';
              ins.fr = ins.fw = FALL;
              ins.term = false;
              ins.cond = -1;
            }
            insns.push(ins);
            seen.add(ins.pc);
          }
          spans[spans.length - 1] = at;
          const last = group[group.length - 1];
          // An unconditional branch ends the IT block (and the trace).
          if (ok && last.term && last.cond < 0) ended = true;
          pc = at;
          if (this.regionOf(pc) !== region) break;
          continue;
        }
        const d = size === 4 ? decode32(hw1, hw2) : decode16(hw1, false);
        if (d[0] === 'stop') break;
        const ins = mk(pc, hw1, hw2, size, d, -1);
        if (ins.tag === 'ldrpc') {
          // A branch to the literal's address, while the literal (code too) stays unchanged.
          const lit = (((pc + 4) & ~3) + (hw1 & 0x80 ? hw2 & 0xfff : -(hw2 & 0xfff))) >>> 0;
          const dest = (rp.readUint16(lit) | (rp.readUint16(lit + 2) << 16)) >>> 0;
          if ((dest & 1) === 0 || dest >= 0xf0000000 || this.regionOf(lit) !== region || region === 0) {
            ins.tag = 'interpEnd';
            ins.fr = ins.fw = FALL;
          } else {
            ins.ret = (dest & ~1) >>> 0;
            spans.splice(spans.length - 2, 0, lit, lit + 4);
          }
        }
        insns.push(ins);
        seen.add(pc);
        let next = pc + size;
        spans[spans.length - 1] = next;
        if (ins.tag === 'interpEnd') {
          pc = next;
          break;
        }
        if (ins.term) {
          if (M0Jit.maxInsns > 1) ins.follow = this.m33Follow(ins, start, follows, calls);
          if (ins.follow < 0) {
            pc = next;
            break;
          }
          if (ins.tag === 'bcond' || ins.tag === 'bcondw' || ins.tag === 'cbz') pending.push([ins, new Set(seen), calls.slice()]);
          next = ins.follow;
          if (next !== pc + size) spans.push(next, next);
        }
        pc = next;
        if (this.regionOf(pc) !== region) break;
      }
      total -= insns.length;
      return { insns, end: pc };
    };
    const main = path(start, new Set(), []);
    // The taken sides, nearest the block start first.
    // Hot ones (see sideExit) first and past the branch budget.
    let branches = M33Jit.treeBranches;
    const used: boolean[] = [];
    while (total > 0) {
      let i = pending.findIndex((e, j) => !used[j] && this.hotSides.has(e[0].pc));
      const hot = i >= 0;
      if (!hot) {
        if (branches <= 0) break;
        i = pending.findIndex((_, j) => !used[j]);
        if (i < 0) break;
      }
      used[i] = true;
      const [ins, seen, calls] = pending[i];
      const t = this.target(ins);
      if (t === start || seen.has(t) || this.regionOf(t) !== region) continue;
      const p = path(t, seen, calls);
      if (!p.insns.length) continue;
      ins.taken = p;
      if (!hot) branches--;
    }
    for (let j = spans.length - 2; j >= 0; j -= 2) if (spans[j] === spans[j + 1]) spans.splice(j, 2);
    const block: Block = this.wasm
      ? new RpBlock(start, spans, ++this.serial, this.wasm)
      : { fn: null, start, spans, valid: true, succPc: -1, succ: null, succPc2: -1, succ2: null, serial: ++this.serial };
    if (main.insns.length) {
      this.liveness(main.insns);
      block.fn = this.gen(main, start, block);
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

  /** Sets each instruction's liveOut flags; returns the flags live at the path's start. */
  private liveness(insns: Insn[]) {
    let live = FALL;
    for (let i = insns.length - 1; i >= 0; i--) {
      const ins = insns[i];
      ins.liveOut = live;
      if (ins.cond >= 0) {
        // Conditional: may not run, so it kills nothing; a branch in it is a side exit.
        live |= ins.fr | condFlags(ins.cond);
        if (ins.term) live = FALL;
      } else {
        live = (live & ~ins.fw) | ins.fr;
        if (ins.taken) live |= this.liveness(ins.taken.insns);
        else if (ins.follow >= 0 && ins.tag !== 'b' && ins.tag !== 'bw' && ins.tag !== 'bl' && ins.tag !== 'ldrpc') live = FALL;
      }
    }
    return live;
  }

  private m33Follow(ins: Insn, start: number, follows: (t: number) => boolean, calls: number[]) {
    const { pc, tag } = ins;
    switch (tag) {
      case 'b':
      case 'bw': {
        const t = this.target(ins);
        return follows(t) ? t : -1;
      }
      case 'bcond':
      case 'bcondw':
      case 'cbz':
        return this.target(ins) !== start && follows(pc + ins.size) ? pc + ins.size : -1;
      case 'bl': {
        const t = this.target(ins);
        if (!follows(t)) return -1;
        calls.push(pc + 4);
        return t;
      }
      case 'ldrpc':
        return follows(ins.ret) ? ins.ret : -1;
      case 'bx':
      case 'pop':
      case 'ldmpc': {
        if (!calls.length) return -1;
        const ret = calls[calls.length - 1];
        if (ret === start) ins.loopRet = true;
        if (!follows(ret)) return -1;
        calls.pop();
        ins.ret = ret;
        return ret;
      }
    }
    return -1;
  }

  /** Branch target of b / bw / bl / bcond / bcondw / cbz. */
  private target(ins: Insn) {
    const { hw1, hw2, pc, tag } = ins;
    switch (tag) {
      case 'b':
        return (pc + 4 + (((hw1 & 0x7ff) << 21) >> 20)) >>> 0;
      case 'bcond':
        return (pc + 4 + (((hw1 & 0xff) << 24) >> 23)) >>> 0;
      case 'cbz':
        return (pc + 4 + ((((hw1 >>> 3) & 0x1f) | ((hw1 >>> 4) & 0x20)) << 1)) >>> 0;
      case 'bcondw': {
        const S = (hw1 >>> 10) & 1;
        const J1 = (hw2 >>> 13) & 1;
        const J2 = (hw2 >>> 11) & 1;
        const imm = (S << 20) | (J2 << 19) | (J1 << 18) | ((hw1 & 0x3f) << 12) | ((hw2 & 0x7ff) << 1);
        return (pc + 4 + ((imm << 11) >> 11)) >>> 0;
      }
      default: {
        const S = (hw1 >>> 10) & 1;
        const J1 = (hw2 >>> 13) & 1;
        const J2 = (hw2 >>> 11) & 1;
        const I1 = ~(J1 ^ S) & 1;
        const I2 = ~(J2 ^ S) & 1;
        const imm = (S << 24) | (I1 << 23) | (I2 << 22) | ((hw1 & 0x3ff) << 12) | ((hw2 & 0x7ff) << 1);
        return (pc + 4 + ((imm << 7) >> 7)) >>> 0;
      }
    }
  }

  private gen(main: Path, start: number, block: Block) {
    const g = new Gen(this.sram.size, this.rp.qmi.directLimit, this.rp.qmi.directShift);
    g.loop = g.spin = this.loops(main, start);
    this.genPath(g, main, start);
    const selfLoop = g.loop;
    const code = g.out.join('\n');
    // Each loop-back checks for a spin, unless the iteration may change state the check
    // cannot see (FP registers, interpreted instructions); a timer wait parks to its deadline.
    const wait = this.timerWait(main, start);
    const spin = !g.fp && !g.interp
      ? (wait ? `if (jit.timerPark(core, ${wait})) { ${WB} core.cycles = c0 + x; R[15] = ${start}; return x; }` : '') +
        `${WB} core.cycles = c0 + x; core.spinCheck(${start}); if (core.waiting) { R[15] = ${start}; return x; }`
      : '';

    const regs = [...g.used].filter((n) => n < 15).sort((a, b) => a - b);
    const written = [...g.written].filter((n) => n < 15).sort((a, b) => a - b);
    const flagNames = ['N', 'Z', 'C', 'V'];
    const flagsUsed = flagNames.filter((_, i) => g.flagsUsed & (1 << i));
    const flagsWritten = flagNames.filter((_, i) => g.flagsWritten & (1 << i));
    const wb =
      written.map((n) => `R[${n}] = r${n};`).join(' ') + ' ' + flagsWritten.map((f) => `core.${f} = ${f};`).join(' ');
    const rl =
      regs.map((n) => `r${n} = R[${n}] | 0;`).join(' ') + ' ' + flagsUsed.map((f) => `${f} = core.${f};`).join(' ');
    // Exits call the next block directly once step() has linked it (not while interpreted
    // instructions may leave an IT block open, nor in lockstep).
    const linked = !g.interp && M0Jit.maxInsns > 1;
    const link = (_: string, kind: string, k: string, x: string) =>
      linked
        ? `if (${x} < limit && d < ${CHAIN_DEPTH} && !core.interruptsUpdated && !core.waiting) { ` +
          `${kind === 'I' ? 'let' : 'const'} nb = L[${k}]; if (nb !== null && nb.start === R[15] && nb.valid) return ${x} + nb.fn(core, limit - (${x}), d + 1); ` +
          (kind === 'I'
            ? `nb = jit.peek(R[15]); if (nb !== null) { L[${k}] = nb; return ${x} + nb.fn(core, limit - (${x}), d + 1); } `
            : '') +
          `jit.lnk = L; jit.lnkK = ${k}; }`
        : '';
    // The function body, with exits linked through `lk` (JavaScript, or the wasm __link intrinsic).
    const body = (lk: typeof link) => {
      const fill = (s: string) => s.split(SPIN).join(spin).split(WB).join(wb).split(RL).join(rl).replace(CHAIN, lk);
      // The shared exit tails: every path of the body ends in a return or a break to one of them.
      const tailH = g.tailH
        ? `
}
${wb} core.cycles = c0 + x + ek; R[15] = ep; ${lk('', 'H', 'el', 'x + ek')} return x + ek;`
        : '';
      const tailB = g.tailB
        ? `
}
${wb} core.cycles = c0 + x + ek; core.jitBX(ev >>> 0); ` +
          `{ const xc = core.cycles - c0; ${lk('', 'I', 'el', 'xc')} return xc; }`
        : '';
      return (
        `const R = core.registers; const c0 = core.cycles; let x = 0;
` +
        `let a = 0, o = 0, v = 0, t = 0, n = 0, res = 0, sh = 0, sc = false;
` +
        (regs.length ? `let ${regs.map((r) => `r${r} = R[${r}] | 0`).join(', ')};
` : '') +
        (flagsUsed.length ? `let ${flagsUsed.map((f) => `${f} = core.${f}`).join(', ')};
` : '') +
        (g.fp ? `const fs = core.s, ff = core.sf; let fa = 0, fb = 0, ft = 0, fq = 0;
` : '') +
        (g.tailH || g.tailB ? `let ek = 0, ep = 0, el = 0, ev = 0;
` : '') +
        (g.tailB ? `XB: {
` : '') +
        (g.tailH ? `XH: {
` : '') +
        (selfLoop ? `for (;;) {
` : '') +
        fill(code) +
        (selfLoop ? `
}` : '') +
        tailH +
        tailB
      );
    };
    // Blocks start in JavaScript; one entered wasmHot times compiles to wasm (promote()).
    let hot = '';
    if (this.wasm && !g.fp && block instanceof RpBlock) {
      const wlink = (_: string, kind: string, k: string, x: string) =>
        linked
          ? `if (${x} < limit && d < ${CHAIN_DEPTH} && !core.interruptsUpdated && !core.waiting) { ` +
            `__link(${k}, ${x}, ${kind === 'I' ? 1 : 0}); }`
          : '';
      const ws = { body: body(wlink), links: linked ? g.links : 0, sides: g.sides };
      if (M33Jit.wasmHot <= 1) {
        const fn = this.wasm.build(block, ws);
        if (fn) return fn;
      } else {
        block.wsrc = ws;
        hot = `if (++B.hits === ${M33Jit.wasmHot}) jit.promote(B);
`;
      }
    }
    const src =
      `'use strict';
` +
      (linked && g.links ? `const L = [${'null, '.repeat(g.links)}];
` : '') +
      (g.sides ? `const SC = new Int32Array(${g.sides});
` : '') +
      `return function block_${start.toString(16)}(core, limit, d) {
` +
      hot +
      body(link) +
      `
};`;
    this.onCompile?.(start, src);
    const factory = new Function('jit', 'S', 'F', 'P', 'B', 'M', 'X', src);
    return factory(this, this.sramView, this.flashView, this.codePages, block, Mul, jitFP) as (
      core: CortexM0Core,
      limit: number,
    ) => number;
  }

  /** Emits a path, then its end: a branch out, or a jump to where it stops. */
  private genPath(g: Gen, p: Path, start: number) {
    const { insns } = p;
    const last = insns[insns.length - 1];
    const ends = last.term && last.follow < 0 && last.cond < 0;
    for (const ins of insns) {
      if (ins === last && ends) break;
      if (ins.tag === 'interp' || ins.tag === 'interpEnd') {
        this.genInterp(g, ins);
        continue;
      }
      g.fresh();
      const need = ins.fw & ins.liveOut;
      g.flagsUsed |= ins.fr | need;
      g.flagsWritten |= need;
      g.extra = 0;
      if (ins.cond >= 0) {
        g.flagsUsed |= condFlags(ins.cond);
        g.cond = true;
        g.emit(`if (${condExpr(ins.cond)}) {`);
      }
      if (ins.term) {
        if (ins.taken) this.genTaken(g, ins, start);
        else if (ins.follow >= 0) this.m33Follow2(g, ins);
        else this.genExit(g, ins); // conditional (IT) branch: a side exit
      } else {
        this.m33Insn(g, ins, need);
      }
      if (ins.cond >= 0) {
        if (g.extra) g.emit(`x += ${g.extra};`);
        g.emit('}');
        g.cond = false;
        g.k += 1;
      } else {
        g.k += 1 + g.extra;
      }
    }
    if (g.stale && !g.lastInterp) g.fresh();
    if (!ends) {
      if (g.lastInterp) g.emit(`return x + ${g.k};`);
      else g.emit(g.exit(String(p.end), 0));
    } else {
      g.fresh();
      g.extra = 0;
      this.genEnd(g, last, start);
    }
  }

  /** A conditional branch with both sides compiled: the taken path, then on along the fall-through. */
  private genTaken(g: Gen, ins: Insn, start: number) {
    const k = g.k;
    g.emit(`if (${this.branchCond(g, ins)}) {`);
    g.k += 2;
    this.genPath(g, ins.taken!, start);
    g.emit('}');
    g.k = k;
    g.extra = 0;
    g.stale = false;
    g.lastInterp = false;
  }

  /** Runs one instruction in the interpreter; leaves if it branched, slept or raised an interrupt. */
  private genInterp(g: Gen, ins: Insn) {
    if (!g.lastInterp) g.emit(WB);
    const next = ins.pc + ins.size;
    g.emit(
      `${g.sync()} R[15] = ${ins.pc}; core.executeInstruction(); ${g.resync()}` +
        ` if (R[15] !== ${next} || core.waiting || core.interruptsUpdated) return x + ${g.k};`,
    );
    g.stale = true;
    g.lastInterp = true;
    g.interp = true;
  }

  /** A path's final instruction, a branch: out of the block, or back to its start. */
  private genEnd(g: Gen, ins: Insn, start: number) {
    const { tag, pc } = ins;
    const next = pc + ins.size;
    if (tag === 'b' || tag === 'bw' || tag === 'bcond' || tag === 'bcondw' || tag === 'cbz') {
      const target = this.target(ins);
      const cond = this.branchCond(g, ins);
      if (target !== start) {
        if (cond === 'true') {
          g.emit(g.exit(String(target), 2));
        } else {
          g.emit(`if (${cond}) { ${g.exit(String(target), 2)} }`);
          g.emit(g.exit(String(next), 1));
        }
        return;
      }
      g.emit(`if (${cond}) {`);
      this.loopBack(g, g.k + 2, start);
      g.emit(`}`);
      if (cond !== 'true') g.emit(g.exit(String(next), 1));
      return;
    }
    if (ins.loopRet && (tag === 'bx' || tag === 'pop' || tag === 'ldmpc')) {
      let c = 1;
      if (tag === 'bx') g.emit(`v = ${reg(g, (ins.hw1 >>> 3) & 0xf, pc)};`);
      else c = this.m33PopPc(g, ins);
      g.emit(`if ((v | 0) === ${(start | 1) | 0}) {`);
      this.loopBack(g, g.k + c, start);
      g.emit(`}`);
      g.emit(g.exitBX('v', c));
      return;
    }
    this.genExit(g, ins);
  }

  /** Goes round again from the block start, `k` cycles into the iteration, while allowed. */
  private loopBack(g: Gen, k: number, start: number) {
    g.emit(`x += ${k};`);
    g.emit(`if (x < limit && !core.interruptsUpdated && !core.waiting && B.valid) { ${SPIN} continue; }`);
    g.emit(`${WB} core.cycles = c0 + x; R[15] = ${start}; return x;`);
  }

  /** Whether some path of the tree ends in a branch or a return to the block start. */
  private loops(p: Path, start: number): boolean {
    const last = p.insns[p.insns.length - 1];
    if (last && last.term && last.follow < 0 && last.cond < 0) {
      const { tag } = last;
      if (tag === 'b' || tag === 'bw' || tag === 'bcond' || tag === 'bcondw' || tag === 'cbz') {
        if (this.target(last) === start) return true;
      } else if (last.loopRet) {
        return true;
      }
    }
    return p.insns.some((ins) => ins.taken !== null && this.loops(ins.taken, start));
  }

  /**
   * A loop that waits for a timer deadline: `ldr rD, [rB, #imm]`, then `subs rD, rD, rM` /
   * `cmp rD, rM`, then `bmi start`, with rB and the rM untouched. It leaves once the timer
   * reaches the sum of the rM. Returns the JS arguments for timerPark (address, deadline).
   */
  private timerWait(main: Path, start: number) {
    const { insns } = main;
    if (insns.length < 3 || insns.some((i) => i.size !== 2 || i.cond >= 0 || i.taken)) return null;
    const ld = insns[0].hw1;
    const br = insns[insns.length - 1];
    if ((ld & 0xf800) !== 0x6800 || br.tag !== 'bcond' || ((br.hw1 >>> 8) & 0xf) !== 4) return null;
    if (this.target(br) !== start) return null;
    const d = ld & 7;
    const b = (ld >>> 3) & 7;
    if (b === d) return null;
    const terms: number[] = [];
    for (let i = 1; i < insns.length - 1; i++) {
      const h = insns[i].hw1;
      let m: number;
      if ((h & 0xfe00) === 0x1a00 && (h & 7) === d && ((h >>> 3) & 7) === d) m = (h >>> 6) & 7;
      else if ((h & 0xffc0) === 0x4280 && (h & 7) === d && i === insns.length - 2) m = (h >>> 3) & 7;
      else return null;
      if (m === d) return null;
      terms.push(m);
    }
    return `(r${b} + ${((ld >>> 6) & 0x1f) * 4}) | 0, (${terms.map((m) => `r${m}`).join(' + ')}) | 0`;
  }

  /**
   * Parks a core that waits in a loop for a timer (TIMERAWL/TIMELR at `addr`) to reach
   * `deadline` µs, until just then. Returns whether it parked.
   */
  timerPark(core: CortexM0Core, addr: number, deadline: number) {
    const off = addr & 0x3fff;
    if (off !== 0x28 && off !== 0x0c) return false;
    if (!(this.rp.findPeripheral(addr >>> 0) instanceof RPTimer)) return false;
    const now = this.rp.clock.nanos;
    const left = (deadline - Math.floor(now / 1000)) | 0;
    if (left < 1) return false;
    this.rp.idleFor(core, left * 1000 - Math.floor(now % 1000));
    return core.waiting;
  }

  /** Flag/register test of a conditional branch ('true' for an unconditional one). */
  private branchCond(g: Gen, ins: Insn) {
    const { hw1, tag } = ins;
    switch (tag) {
      case 'bcond':
        g.flagsUsed |= ins.fr;
        return condExpr((hw1 >>> 8) & 0xf);
      case 'bcondw':
        g.flagsUsed |= ins.fr;
        return condExpr((hw1 >>> 6) & 0xf);
      case 'cbz':
        return `${g.r(hw1 & 7)} ${hw1 & 0x800 ? '!==' : '==='} 0`;
    }
    return 'true';
  }

  /** POP / LDM with the PC: loads the registers, leaves the new PC in `v`; returns the cycles. */
  private m33PopPc(g: Gen, ins: Insn) {
    const { hw1, hw2, tag } = ins;
    const p = `p${ins.pc.toString(16)}`;
    if (tag === 'pop') {
      const list = hw1 & 0xff;
      const count = popcount(list);
      g.emit(`let ${p} = ${g.r(13)};`);
      const regs = bits(list, 8);
      g.loadMany(p, regs, true);
      g.w(13, `(${p} + ${4 * regs.length + 4}) | 0`);
      return 1 + count;
    }
    // LDM(IA).W with the PC
    const Rn = hw1 & 0xf;
    const W = (hw1 & 0x20) !== 0;
    const list = hw2;
    const count = popcount(list);
    g.emit(`let ${p} = ${g.r(Rn)};`);
    if (W && !(list & (1 << Rn))) g.w(Rn, `(${p} + ${4 * count}) | 0`);
    g.loadMany(p, bits(list, 15), true);
    return 1 + count;
  }

  /** A branch the trace continues past (plus its side exit, if any). */
  private m33Follow2(g: Gen, ins: Insn) {
    const { tag, pc } = ins;
    switch (tag) {
      case 'b':
      case 'bw':
        g.extra = 1;
        return;
      case 'bcond':
      case 'bcondw':
      case 'cbz': {
        const target = this.target(ins);
        g.emit(
          `if (${this.branchCond(g, ins)}) { if (++SC[${g.sides++}] === ${M33Jit.sideHot}) jit.sideExit(B, ${ins.pc}); ` +
            `${g.exit(String(target), 2)} }`,
        );
        return;
      }
      case 'bl':
        g.w(14, String((pc + 4) | 1));
        g.emit(`core.blTaken(core, false);`);
        g.extra = 1;
        return;
      case 'ldrpc':
        g.extra = 2;
        return;
      case 'bx':
      case 'pop':
      case 'ldmpc': {
        let c = 1;
        if (tag === 'bx') g.emit(`v = ${reg(g, (ins.hw1 >>> 3) & 0xf, pc)};`);
        else c = this.m33PopPc(g, ins);
        g.emit(`if ((v & ~1) !== ${ins.ret | 0}) { ${g.exitBX('v', c)} }`);
        g.extra = c;
        return;
      }
    }
    throw new Error(`m33 jit: cannot follow ${tag}`);
  }

  /** A branch that leaves the block. */
  private genExit(g: Gen, ins: Insn) {
    const { hw1, hw2, pc, tag } = ins;
    switch (tag) {
      case 'b':
      case 'bw':
        g.emit(g.exit(String(this.target(ins)), 2));
        return;
      case 'bl':
        g.w(14, String((pc + 4) | 1));
        g.emit(g.exit(String(this.target(ins)), 2, ' core.blTaken(core, false);'));
        return;
      case 'ldrpc':
        g.emit(g.exit(String(ins.ret), 3));
        return;
      case 'bx':
        g.emit(`v = ${reg(g, (hw1 >>> 3) & 0xf, pc)};`);
        g.emit(g.exitBX('v', 1));
        return;
      case 'blx':
        g.emit(`v = ${reg(g, (hw1 >>> 3) & 0xf, pc)};`);
        g.w(14, String((pc + 2) | 1));
        g.emit(g.exit('(v & ~1) >>> 0', 2, '', true));
        return;
      case 'pop':
      case 'ldmpc': {
        const c = this.m33PopPc(g, ins);
        g.emit(g.exitBX('v', c));
        return;
      }
      case 'ldrpcr': {
        const base = reg(g, hw1 & 0xf, pc);
        if (hw1 & 0x80) g.load(4, `${base} + ${hw2 & 0xfff}`);
        else g.load(4, `${base} + (${reg(g, hw2 & 0xf, pc)} << ${(hw2 >>> 4) & 3})`);
        g.emit(g.exitBX('v', 2));
        return;
      }
      case 'tbb': {
        const Rn = hw1 & 0xf;
        const Rm = hw2 & 0xf;
        const h = (hw2 >>> 4) & 1;
        const base = reg(g, Rn, pc);
        if (h) g.load(2, `${base} + (${reg(g, Rm, pc)} << 1)`);
        else g.load(1, `${base} + ${reg(g, Rm, pc)}`);
        g.emit(g.exit(`(${pc + 4} + 2 * v) >>> 0`, 3, '', true));
        return;
      }
    }
    throw new Error(`m33 jit: no exit ${tag}`);
  }

  /**
   * FP instructions. Arithmetic has an inline fast path for round-to-nearest without
   * flush-to-zero and a normal (or exact) result, where Math.fround of the double result is the
   * correctly rounded single and only IXC can be raised; anything else calls the m33-fpu.ts code.
   */
  private genFP(g: Gen, ins: Insn, need: number) {
    const { hw1, hw2, pc, tag } = ins;
    g.fp = true;
    g.emit('if (!core.FPCA) X.start(core);');
    const L = (hw1 & 0x10) !== 0;
    const Rt = hw2 >>> 12;
    switch (tag) {
      case 'vldr':
      case 'vldm': {
        const U = (hw1 & 0x80) !== 0;
        const D = (hw1 >>> 6) & 1;
        const Rn = hw1 & 0xf;
        const dbl = (hw2 & 0x100) !== 0;
        const imm8 = hw2 & 0xff;
        const first = dbl ? ((D << 4) | Rt) * 2 : (Rt << 1) | D;
        let base: string;
        let words: number;
        if (tag === 'vldr') {
          words = dbl ? 2 : 1;
          const off = U ? imm8 * 4 : -imm8 * 4;
          base = Rn === 15 ? String((((pc + 4) & ~3) + off) | 0) : `${g.r(Rn)} + ${off}`;
        } else {
          words = dbl ? imm8 & ~1 : imm8;
          base = `p${pc.toString(16)}`;
          g.emit(`let ${base} = ${U ? g.r(Rn) : `(${g.r(Rn)} - ${imm8 * 4}) | 0`};`);
          if (hw1 & 0x20) g.w(Rn, U ? `(${base} + ${imm8 * 4}) | 0` : base);
        }
        for (let i = 0; i < words; i++) {
          if (L) {
            g.load(4, `${base} + ${4 * i}`);
            g.emit(`fs[${first + i}] = v;`);
          } else {
            g.store(4, `${base} + ${4 * i}`, `fs[${first + i}]`);
          }
        }
        return;
      }
      case 'vmov2': {
        const Rt2 = hw1 & 0xf;
        const M = (hw2 >>> 5) & 1;
        const Vm = hw2 & 0xf;
        const first = hw2 & 0x100 ? ((M << 4) | Vm) * 2 : (Vm << 1) | M;
        if (L) {
          g.w(Rt, `fs[${first}] | 0`);
          g.w(Rt2, `fs[${first + 1}] | 0`);
        } else {
          g.emit(`fs[${first}] = ${reg(g, Rt, pc)}; fs[${first + 1}] = ${reg(g, Rt2, pc)};`);
        }
        return;
      }
      case 'vmovs': {
        const idx =
          hw2 & 0x100
            ? (((((hw2 >>> 7) & 1) << 4) | (hw1 & 0xf)) * 2 + ((hw1 >>> 5) & 1))
            : ((hw1 & 0xf) << 1) | ((hw2 >>> 7) & 1);
        if (L) g.w(Rt, `fs[${idx}] | 0`);
        else g.emit(`fs[${idx}] = ${reg(g, Rt, pc)};`);
        return;
      }
      case 'vmrs': {
        const sys = hw1 & 0xf;
        if (L) {
          const v = sys === 1 ? 'core.FPSCR' : sys === 0 ? String(0x410fb000) : '0';
          if (Rt === 15) {
            g.emit(`t = ${v};`);
            g.flags(need, '(t & 0x80000000) !== 0', '(t & 0x40000000) !== 0', '(t & 0x20000000) !== 0', '(t & 0x10000000) !== 0');
          } else g.w(Rt, `${v} | 0`);
        } else if (sys === 1) {
          g.emit(`core.FPSCR = ${reg(g, Rt, pc)} & 0xf7c0009f;`);
        }
        return;
      }
      case 'vsel': {
        const cond = [0x0, 0x6, 0xa, 0xc][(hw1 >>> 4) & 3];
        const [d, n, m] = fpRegs(hw1, hw2);
        g.emit(`fs[${d}] = ${condExpr(cond)} ? fs[${n}] : fs[${m}];`);
        return;
      }
    }
    // Data processing.
    const [d, n, m] = fpRegs(hw1, hw2);
    const slow = `X.exec(core, ${hw1}, ${hw2});`;
    const fast = `(core.FPSCR & ${FP_SLOW}) === 0`;
    const normal = `(ft < 0 ? -ft : ft) >= ${MIN_NORMAL} && (ft < 0 ? -ft : ft) <= ${MAX_SINGLE}`;
    if (hw1 & 0x1000) {
      g.emit(slow);
      return;
    }
    const opc1 = ((hw1 >>> 5) & 4) | ((hw1 >>> 4) & 3);
    const op = (hw2 >>> 6) & 1;
    switch (opc1) {
      case 2: // VMUL / VNMUL: the double product is exact
        g.emit(
          `fa = ff[${n}]; fb = ff[${m}]; ft = fa * fb; fq = Math.fround(ft);` +
            `if (${fast} && ${normal}) { ff[${d}] = ${op ? '-fq' : 'fq'}; if (fq !== ft) core.FPSCR |= 16; }` +
            ` else fs[${d}] = X.mul(core, fs[${n}], fs[${m}])${op ? ' ^ 0x80000000' : ''};`,
        );
        return;
      case 3: // VADD / VSUB: inexact if the double sum is or its rounding error (TwoSum) is not 0
        g.emit(
          `fa = ff[${n}]; fb = ${op ? '-' : ''}ff[${m}]; ft = fa + fb; fq = Math.fround(ft);` +
            `if (${fast} && ${normal}) { ff[${d}] = fq; if (fq !== ft || ft - fa !== fb || ft - fb !== fa) core.FPSCR |= 16; }` +
            ` else fs[${d}] = X.${op ? 'sub' : 'add'}(core, fs[${n}], fs[${m}]);`,
        );
        return;
      case 4: // VDIV
        g.emit(
          `fa = ff[${n}]; fb = ff[${m}]; ft = fa / fb; fq = Math.fround(ft);` +
            `if (${fast} && ${normal}) { ff[${d}] = fq; if (fq !== ft) core.FPSCR |= 16; }` +
            ` else fs[${d}] = X.div(core, fs[${n}], fs[${m}]);`,
        );
        return;
      case 7:
        break;
      default:
        g.emit(slow);
        return;
    }
    if ((hw2 & 0x40) === 0) {
      // VMOV immediate
      const imm8 = ((hw1 & 0xf) << 4) | (hw2 & 0xf);
      const a = imm8 >>> 7;
      const b = (imm8 >>> 6) & 1;
      const bits = ((a << 31) | ((b ^ 1) << 30) | (b ? 0x3e000000 : 0) | ((imm8 & 0x3f) << 19)) >>> 0;
      g.emit(`fs[${d}] = ${bits};`);
      return;
    }
    const top = (hw2 >>> 7) & 1;
    switch (hw1 & 0xf) {
      case 0: // VMOV / VABS
        g.emit(`fs[${d}] = fs[${m}]${top ? ' & 0x7fffffff' : ''};`);
        return;
      case 1: // VNEG (VSQRT: slow)
        g.emit(top ? slow : `fs[${d}] = fs[${m}] ^ 0x80000000;`);
        return;
      case 4:
      case 5: // VCMP{E}, with zero for opc2 5: no flags unless a NaN is involved
        g.emit(
          `fa = ff[${d}]; fb = ${(hw1 & 0xf) === 5 ? '0' : `ff[${m}]`};` +
            `if (fa === fa && fb === fb && (core.FPSCR & ${FP_FZ}) === 0)` +
            ` core.FPSCR = ((core.FPSCR & 0x0fffffff) | (fa === fb ? 0x60000000 : fa < fb ? 0x80000000 : 0x20000000)) >>> 0;` +
            ` else ${slow}`,
        );
        return;
      case 8: // VCVT.F32.{U32,S32}: no tiny or overflowing results
        g.emit(
          `ft = fs[${m}]${top ? ' | 0' : ''}; fq = Math.fround(ft);` +
            `if ((core.FPSCR & ${FP_RMODE}) === 0) { ff[${d}] = fq; if (fq !== ft) core.FPSCR |= 16; } else ${slow}`,
        );
        return;
      case 12:
      case 13: // VCVT.{U32,S32}.F32 (round towards zero)
        if (!top) break;
        g.emit(
          `fa = ff[${m}]; ft = Math.trunc(fa);` +
            `if ((core.FPSCR & ${FP_FZ}) === 0 && ft >= ${(hw1 & 0xf) === 13 ? -0x80000000 : 0} && ft <= ${(hw1 & 0xf) === 13 ? 0x7fffffff : 0xffffffff})` +
            ` { fs[${d}] = ft; if (ft !== fa) core.FPSCR |= 16; } else ${slow}`,
        );
        return;
    }
    g.emit(slow);
  }

  private m33Insn(g: Gen, ins: Insn, need: number) {
    const { hw1: op, hw2, pc, tag } = ins;
    const lo3 = op & 7;
    const mid3 = (op >>> 3) & 7;
    const r8 = (op >>> 8) & 7;
    if (tag === 'fpdp' || tag === 'vldr' || tag === 'vldm' || tag === 'vmovs' || tag === 'vmov2' || tag === 'vmrs' || tag === 'vsel') {
      this.genFP(g, ins, need);
      return;
    }
    switch (tag) {
      case 'it':
      case 'nop':
        return;
      // ---- 16-bit ----
      case 'shi': {
        const changed = g.shiftImm(g.r(mid3), op >>> 11, (op >>> 6) & 0x1f, (need & FC) !== 0);
        g.w(lo3, 'sh');
        g.nz(need, 'sh');
        if (changed && need & FC) g.emit('C = sc;');
        return;
      }
      case 'addsub3': {
        const x = (op >>> 6) & 7;
        const a = g.r(mid3);
        switch ((op >>> 9) & 3) {
          case 0:
            g.add(need, a, g.r(x), null);
            break;
          case 1:
            g.sub(need, a, g.r(x), null);
            break;
          case 2:
            g.add(need, a, String(x), null);
            break;
          default:
            g.sub(need, a, String(x), null);
        }
        g.w(lo3, 'res');
        return;
      }
      case 'movi8':
        g.w(r8, String(op & 0xff));
        g.flags(need, 'false', String((op & 0xff) === 0), null, null);
        return;
      case 'cmpi8':
        g.sub(need, g.r(r8), String(op & 0xff), null);
        return;
      case 'addi8':
        g.add(need, g.r(r8), String(op & 0xff), null);
        g.w(r8, 'res');
        return;
      case 'subi8':
        g.sub(need, g.r(r8), String(op & 0xff), null);
        g.w(r8, 'res');
        return;
      case 'dp16': {
        const a = g.r(lo3);
        const b = g.r(mid3);
        const sub = (op >>> 6) & 0xf;
        switch (sub) {
          case 0:
            g.emit(`res = ${a} & ${b};`);
            break;
          case 1:
            g.emit(`res = ${a} ^ ${b};`);
            break;
          case 2:
          case 3:
          case 4:
          case 7:
            g.shiftReg(a, sub === 7 ? 3 : sub - 2, b, (need & FC) !== 0);
            break;
          case 5:
            g.add(need, a, b, 'C');
            g.w(lo3, 'res');
            return;
          case 6:
            g.sub(need, a, b, 'C');
            g.w(lo3, 'res');
            return;
          case 8:
            g.emit(`res = ${a} & ${b};`);
            g.nz(need, 'res');
            return;
          case 9:
            g.sub(need, '0', b, null);
            g.w(lo3, 'res');
            return;
          case 10:
            g.sub(need, a, b, null);
            return;
          case 11:
            g.add(need, a, b, null);
            return;
          case 12:
            g.emit(`res = ${a} | ${b};`);
            break;
          case 13:
            g.emit(`res = Math.imul(${a}, ${b});`);
            break;
          case 14:
            g.emit(`res = ${a} & ~${b};`);
            break;
          default:
            g.emit(`res = ~${b};`);
        }
        g.w(lo3, 'res');
        g.nz(need, 'res');
        return;
      }
      case 'addhi': {
        const Rdn = ((op >>> 4) & 8) | lo3;
        g.w(Rdn, `(${reg(g, Rdn, pc)} + ${reg(g, (op >>> 3) & 0xf, pc)}) | 0`);
        return;
      }
      case 'cmphi':
        g.sub(need, reg(g, ((op >>> 4) & 8) | lo3, pc), reg(g, (op >>> 3) & 0xf, pc), null);
        return;
      case 'movhi':
        g.w(((op >>> 4) & 8) | lo3, reg(g, (op >>> 3) & 0xf, pc));
        return;
      case 'ldrlit':
        this.genLoad(g, 4, false, String((((pc + 4) & ~3) + ((op & 0xff) << 2)) | 0), r8, true);
        g.extra = 1;
        return;
      case 'ldstr': {
        const addr = `${g.r(mid3)} + ${g.r((op >>> 6) & 7)}`;
        g.extra = 1;
        switch ((op >>> 9) & 7) {
          case 0:
            g.store(4, addr, g.r(lo3));
            return;
          case 1:
            g.store(2, addr, g.r(lo3));
            return;
          case 2:
            g.store(1, addr, g.r(lo3));
            return;
          case 3:
            this.genLoad(g, 1, true, addr, lo3);
            return;
          case 4:
            this.genLoad(g, 4, false, addr, lo3);
            return;
          case 5:
            this.genLoad(g, 2, false, addr, lo3);
            return;
          case 6:
            this.genLoad(g, 1, false, addr, lo3);
            return;
          default:
            this.genLoad(g, 2, true, addr, lo3);
            return;
        }
      }
      case 'ldsti': {
        const imm5 = (op >>> 6) & 0x1f;
        const base = g.r(mid3);
        g.extra = 1;
        switch (op >>> 11) {
          case 12:
            g.store(4, `${base} + ${imm5 << 2}`, g.r(lo3));
            return;
          case 13:
            this.genLoad(g, 4, false, `${base} + ${imm5 << 2}`, lo3);
            return;
          case 14:
            g.store(1, `${base} + ${imm5}`, g.r(lo3));
            return;
          case 15:
            this.genLoad(g, 1, false, `${base} + ${imm5}`, lo3);
            return;
          case 16:
            g.store(2, `${base} + ${imm5 << 1}`, g.r(lo3));
            return;
          default:
            this.genLoad(g, 2, false, `${base} + ${imm5 << 1}`, lo3);
            return;
        }
      }
      case 'strsp':
        g.store(4, `${g.r(13)} + ${(op & 0xff) << 2}`, g.r(r8));
        g.extra = 1;
        return;
      case 'ldrsp':
        this.genLoad(g, 4, false, `${g.r(13)} + ${(op & 0xff) << 2}`, r8);
        g.extra = 1;
        return;
      case 'adr':
        g.w(r8, String((((pc + 4) & ~3) + ((op & 0xff) << 2)) | 0));
        return;
      case 'addrsp':
        g.w(r8, `(${g.r(13)} + ${(op & 0xff) << 2}) | 0`);
        return;
      case 'spadj': {
        const imm = (op & 0x7f) << 2;
        g.w(13, `(${g.r(13)} ${op & 0x80 ? '-' : '+'} ${imm}) | 0`);
        return;
      }
      case 'ext16': {
        const v = g.r(mid3);
        const e = [`(${v} << 16) >> 16`, `(${v} << 24) >> 24`, `${v} & 0xffff`, `${v} & 0xff`][(op >>> 6) & 3];
        g.w(lo3, e);
        return;
      }
      case 'push': {
        const list = (op & 0xff) | (op & 0x100 ? 0x4000 : 0);
        const count = popcount(list);
        const p = `p${pc.toString(16)}`;
        g.emit(`let ${p} = (${g.r(13)} - ${4 * count}) | 0;`);
        g.w(13, p);
        g.storeMany(p, bits(list, 15).map((i) => g.r(i)));
        g.extra = count;
        return;
      }
      case 'pop': {
        const list = op & 0xff;
        const p = `p${pc.toString(16)}`;
        g.emit(`let ${p} = ${g.r(13)};`);
        const regs = bits(list, 8);
        g.loadMany(p, regs);
        g.w(13, `(${p} + ${4 * regs.length}) | 0`);
        g.extra = regs.length;
        return;
      }
      case 'rev16x': {
        const v = g.r(mid3);
        const sub = (op >>> 6) & 3;
        g.w(
          lo3,
          sub === 0
            ? `(${v} << 24) | ((${v} & 0xff00) << 8) | ((${v} >>> 8) & 0xff00) | (${v} >>> 24)`
            : sub === 1
              ? `((${v} & 0x00ff00ff) << 8) | ((${v} >>> 8) & 0x00ff00ff)`
              : `(((${v} << 24) >> 24) << 8) | ((${v} >>> 8) & 0xff)`,
        );
        return;
      }
      case 'stm16':
      case 'ldm16': {
        const list = op & 0xff;
        const count = popcount(list);
        const p = `p${pc.toString(16)}`;
        g.emit(`let ${p} = ${g.r(r8)};`);
        if (tag === 'stm16') g.storeMany(p, bits(list, 8).map((i) => g.r(i)));
        else g.loadMany(p, bits(list, 8));
        if (tag === 'stm16' || !(list & (1 << r8))) g.w(r8, `(${p} + ${4 * count}) | 0`);
        g.extra = count;
        return;
      }
      // ---- 32-bit ----
      case 'ldm32':
      case 'stm32': {
        const Rn = op & 0xf;
        const W = (op & 0x20) !== 0;
        const ia = ((op >>> 7) & 3) === 1;
        const list = hw2;
        const count = popcount(list);
        const p = `p${pc.toString(16)}`;
        g.emit(`let ${p} = ${ia ? g.r(Rn) : `(${g.r(Rn)} - ${4 * count}) | 0`};`);
        const wbv = ia ? `(${p} + ${4 * count}) | 0` : p;
        if (tag === 'ldm32') {
          if (W && !(list & (1 << Rn))) g.w(Rn, wbv);
          g.loadMany(p, bits(list, 15));
        } else {
          g.storeMany(p, bits(list, 15).map((i) => g.r(i)));
          if (W) g.w(Rn, wbv);
        }
        g.extra = count;
        return;
      }
      case 'ldrex': {
        // LDREX: sets the local monitor
        g.load(4, `(${g.r(op & 0xf)} + ${(hw2 & 0xff) << 2}) | 0`);
        if (g.spin) g.emit('core.spinIo++;');
        g.w(hw2 >>> 12, 'v');
        g.emit('core.exclusive = true;');
        g.extra = 1;
        return;
      }
      case 'strex': {
        // STREX: stores (status 0) only while the monitor is set (else status 1); clears it
        g.emit('n = core.exclusive ? 0 : 1; core.exclusive = false; if (n === 0) {');
        g.store(4, `(${g.r(op & 0xf)} + ${(hw2 & 0xff) << 2}) | 0`, reg(g, hw2 >>> 12, pc));
        g.emit('}');
        g.w((hw2 >>> 8) & 0xf, 'n');
        g.extra = 1;
        return;
      }
      case 'ldrexb': {
        // op3: 4/5 LDREXB/H, 8/9/10 LDAB/H/LDA, 12/13/14 LDAEXB/H/LDAEX
        const op3 = (hw2 >>> 4) & 0xf;
        const size = (op3 & 3) === 0 ? 1 : (op3 & 3) === 1 ? 2 : 4;
        g.load(size, g.r(op & 0xf));
        if (op3 !== 8 && op3 !== 9 && op3 !== 10) {
          if (g.spin) g.emit('core.spinIo++;');
          g.emit('core.exclusive = true;');
        }
        g.w(hw2 >>> 12, 'v');
        return;
      }
      case 'strexb': {
        // op3: 4/5 STREXB/H, 8/9/10 STLB/H/STL, 12/13/14 STLEXB/H/STLEX (status in Rd = hw2[3:0])
        const op3 = (hw2 >>> 4) & 0xf;
        const size = (op3 & 3) === 0 ? 1 : (op3 & 3) === 1 ? 2 : 4;
        if (op3 === 8 || op3 === 9 || op3 === 10) {
          g.store(size, g.r(op & 0xf), reg(g, hw2 >>> 12, pc));
          return;
        }
        g.emit('n = core.exclusive ? 0 : 1; core.exclusive = false; if (n === 0) {');
        g.store(size, g.r(op & 0xf), reg(g, hw2 >>> 12, pc));
        g.emit('}');
        g.w(hw2 & 0xf, 'n');
        return;
      }
      case 'ldrd': {
        const P = (op & 0x100) !== 0;
        const U = (op & 0x80) !== 0;
        const W = (op & 0x20) !== 0;
        const L = (op & 0x10) !== 0;
        const Rn = op & 0xf;
        const Rt = hw2 >>> 12;
        const Rd = (hw2 >>> 8) & 0xf;
        const imm = (hw2 & 0xff) << 2;
        const base = Rn === 15 ? String(((pc + 4) & ~3) | 0) : g.r(Rn);
        const p = `p${pc.toString(16)}`;
        g.emit(`let ${p} = (${base} ${U ? '+' : '-'} ${imm}) | 0;`);
        const addr = P ? p : `q${pc.toString(16)}`;
        if (!P) g.emit(`let ${addr} = ${base};`);
        if (L) {
          g.load(4, addr);
          g.emit(`t = v;`);
          g.load(4, `${addr} + 4`);
          if (W) g.w(Rn, p);
          g.w(Rt, 't');
          g.w(Rd, 'v');
        } else {
          if (W) g.w(Rn, p);
          g.store(4, addr, reg(g, Rt, pc));
          g.store(4, `${addr} + 4`, reg(g, Rd, pc));
        }
        g.extra = 2;
        return;
      }
      case 'dpsr':
      case 'dpmi': {
        const dop = (op >>> 5) & 0xf;
        const S = (op & 0x10) !== 0;
        const Rn = op & 0xf;
        const Rd = (hw2 >>> 8) & 0xf;
        let b: string;
        let carry: string | null = null;
        if (tag === 'dpsr') {
          const imm5 = ((hw2 >>> 10) & 0x1c) | ((hw2 >>> 6) & 3);
          const type = (hw2 >>> 4) & 3;
          const changed = g.shiftImm(reg(g, hw2 & 0xf, pc), type, imm5, S && dop <= 4 && (need & FC) !== 0);
          b = 'sh';
          if (changed) carry = 'sc';
        } else {
          const imm12 = ((op & 0x400) << 1) | ((hw2 >>> 4) & 0x700) | (hw2 & 0xff);
          const [value, c] = expandImm(imm12);
          b = String(value | 0);
          if (c !== null) carry = String(c);
        }
        const a = reg(g, Rn, pc);
        const nf = S ? need : 0;
        switch (dop) {
          case 0:
            g.emit(`res = ${a} & ${b};`);
            break;
          case 1:
            g.emit(`res = ${a} & ~${b};`);
            break;
          case 2:
            g.emit(Rn === 15 ? `res = ${b};` : `res = ${a} | ${b};`);
            break;
          case 3:
            g.emit(Rn === 15 ? `res = ~${b};` : `res = ${a} | ~${b};`);
            break;
          case 4:
            g.emit(`res = ${a} ^ ${b};`);
            break;
          case 8:
            g.add(nf, a, b, null);
            g.w(Rd, 'res');
            return;
          case 10:
            g.add(nf, a, b, 'C');
            g.w(Rd, 'res');
            return;
          case 11:
            g.sub(nf, a, b, 'C');
            g.w(Rd, 'res');
            return;
          case 13:
            g.sub(nf, a, b, null);
            g.w(Rd, 'res');
            return;
          default:
            g.sub(nf, b, a, null);
            g.w(Rd, 'res');
            return;
        }
        if (S) {
          g.nz(nf, 'res');
          if (carry !== null && nf & FC) g.emit(`C = ${carry};`);
        }
        g.w(Rd, 'res');
        return;
      }
      case 'addw':
      case 'subw': {
        const Rn = op & 0xf;
        const Rd = (hw2 >>> 8) & 0xf;
        const imm12 = ((op & 0x400) << 1) | (((hw2 >>> 12) & 7) << 8) | (hw2 & 0xff);
        const sign = tag === 'addw' ? '+' : '-';
        if (Rn === 15) g.w(Rd, String((((pc + 4) & ~3) + (tag === 'addw' ? imm12 : -imm12)) | 0));
        else g.w(Rd, `(${g.r(Rn)} ${sign} ${imm12}) | 0`);
        return;
      }
      case 'movw':
      case 'movt': {
        const Rd = (hw2 >>> 8) & 0xf;
        const imm16 = ((op & 0xf) << 12) | ((op & 0x400) << 1) | (((hw2 >>> 12) & 7) << 8) | (hw2 & 0xff);
        if (tag === 'movw') g.w(Rd, String(imm16));
        else g.w(Rd, `${(imm16 << 16) | 0} | (${g.r(Rd)} & 0xffff)`);
        return;
      }
      case 'sbfx':
      case 'ubfx':
      case 'bfi': {
        const Rn = op & 0xf;
        const Rd = (hw2 >>> 8) & 0xf;
        const lsb = (((hw2 >>> 12) & 7) << 2) | ((hw2 >>> 6) & 3);
        const field = hw2 & 0x1f;
        if (tag === 'sbfx') {
          const width = field + 1;
          g.w(Rd, `(${reg(g, Rn, pc)} << ${(32 - lsb - width) & 31}) >> ${(32 - width) & 31}`);
        } else if (tag === 'ubfx') {
          const width = field + 1;
          const v = `(${reg(g, Rn, pc)} >>> ${lsb})`;
          g.w(Rd, width >= 32 ? `${v} | 0` : `(${v} & ${2 ** width - 1}) | 0`);
        } else {
          const msb = field;
          if (msb < lsb) return;
          const width = msb - lsb + 1;
          const mask = (width === 32 ? 0xffffffff : ((1 << width) - 1) << lsb) | 0;
          const src = Rn === 15 ? '0' : `(${g.r(Rn)} << ${lsb})`;
          g.w(Rd, `(${g.r(Rd)} & ${~mask}) | (${src} & ${mask})`);
        }
        return;
      }
      case 'ldst32':
        this.genLdst32(g, ins);
        return;
      case 'shreg': {
        const o1 = (op >>> 4) & 0xf;
        const Rd = (hw2 >>> 8) & 0xf;
        const S = (o1 & 1) !== 0;
        g.shiftReg(reg(g, op & 0xf, pc), o1 >>> 1, reg(g, hw2 & 0xf, pc), S && (need & FC) !== 0);
        g.w(Rd, 'res');
        if (S) g.nz(need, 'res');
        return;
      }
      case 'ext32': {
        const o1 = (op >>> 4) & 0xf;
        const Rn = op & 0xf;
        const Rd = (hw2 >>> 8) & 0xf;
        const rot = ((hw2 >>> 4) & 3) << 3;
        const m = reg(g, hw2 & 0xf, pc);
        g.emit(rot ? `t = (${m} >>> ${rot}) | (${m} << ${32 - rot});` : `t = ${m};`);
        const base = Rn === 15 ? '0' : g.r(Rn);
        switch (o1) {
          case 0:
            g.w(Rd, `(${base} + ((t << 16) >> 16)) | 0`);
            return;
          case 1:
            g.w(Rd, `(${base} + (t & 0xffff)) | 0`);
            return;
          case 2:
            g.w(
              Rd,
              `(((${base} >>> 16) + ((t << 8) >> 24)) << 16) | ((${base} + ((t << 24) >> 24)) & 0xffff)`,
            );
            return;
          case 3:
            g.w(Rd, `(((${base} >>> 16) + ((t >>> 16) & 0xff)) << 16) | ((${base} + (t & 0xff)) & 0xffff)`);
            return;
          case 4:
            g.w(Rd, `(${base} + ((t << 24) >> 24)) | 0`);
            return;
          default:
            g.w(Rd, `(${base} + (t & 0xff)) | 0`);
            return;
        }
      }
      case 'misc32': {
        const Rd = (hw2 >>> 8) & 0xf;
        const b = reg(g, hw2 & 0xf, pc);
        const sub = ((((op >>> 4) & 0xf) & 3) << 2) | (((hw2 >>> 4) & 0xf) & 3);
        switch (sub) {
          case 4:
            g.w(Rd, `(${b} << 24) | ((${b} & 0xff00) << 8) | ((${b} >>> 8) & 0xff00) | (${b} >>> 24)`);
            return;
          case 5:
            g.w(Rd, `((${b} & 0x00ff00ff) << 8) | ((${b} >>> 8) & 0x00ff00ff)`);
            return;
          case 6:
            g.emit(`t = ${b};`);
            g.emit(`t = ((t >>> 1) & 0x55555555) | ((t & 0x55555555) << 1);`);
            g.emit(`t = ((t >>> 2) & 0x33333333) | ((t & 0x33333333) << 2);`);
            g.emit(`t = ((t >>> 4) & 0x0f0f0f0f) | ((t & 0x0f0f0f0f) << 4);`);
            g.emit(`t = ((t >>> 8) & 0x00ff00ff) | ((t & 0x00ff00ff) << 8);`);
            g.w(Rd, `(t >>> 16) | (t << 16)`);
            return;
          case 7:
            g.w(Rd, `(((${b} << 24) >> 24) << 8) | ((${b} >>> 8) & 0xff)`);
            return;
          default:
            g.w(Rd, `Math.clz32(${b})`);
            return;
        }
      }
      case 'mla': {
        const Ra = hw2 >>> 12;
        const Rd = (hw2 >>> 8) & 0xf;
        const prod = `Math.imul(${reg(g, op & 0xf, pc)}, ${reg(g, hw2 & 0xf, pc)})`;
        if (((hw2 >>> 4) & 3) === 0) g.w(Rd, Ra === 15 ? prod : `(${prod} + ${g.r(Ra)}) | 0`);
        else g.w(Rd, `(${reg(g, Ra, pc)} - ${prod}) | 0`);
        return;
      }
      case 'lmul': {
        const o1 = (op >>> 4) & 7;
        const RdLo = hw2 >>> 12;
        const RdHi = (hw2 >>> 8) & 0xf;
        const a = reg(g, op & 0xf, pc);
        const b = reg(g, hw2 & 0xf, pc);
        g.extra = 1;
        switch (o1) {
          case 1:
            g.w(RdHi, `${b} === 0 ? 0 : ${a} === -0x80000000 && ${b} === -1 ? ${a} : (${a} / ${b}) | 0`);
            g.extra = 5;
            return;
          case 3:
            g.w(RdHi, `${b} === 0 ? 0 : ((${a} >>> 0) / (${b} >>> 0)) | 0`);
            g.extra = 5;
            return;
          case 0:
          case 2:
            g.emit(`t = M.${o1 === 0 ? 's' : 'u'}(${a}, ${b}); v = M.hi;`);
            g.w(RdLo, 't');
            g.w(RdHi, 'v');
            return;
          default:
            // SMLAL / UMLAL
            g.emit(`t = M.${o1 === 4 ? 's' : 'u'}(${a}, ${b}); v = M.hi;`);
            g.emit(`res = (t >>> 0) + (${reg(g, RdLo, pc)} >>> 0);`);
            g.w(RdLo, 'res | 0');
            g.w(RdHi, `(v + ${reg(g, RdHi, pc)} + (res > 0xffffffff ? 1 : 0)) | 0`);
            return;
        }
      }
    }
    throw new Error(`m33 jit: no generator for ${tag}`);
  }

  /** Load into register `Rt`; `lit`: from a fixed address (literal pool), read now if in flash. */
  private genLoad(g: Gen, size: 1 | 2 | 4, signed: boolean, addr: string, Rt: number, lit = false) {
    if (lit && g.flashLen) {
      const at = Number(addr) >>> 0;
      let o = (at - FLASH_START_ADDRESS) >>> 0;
      if (o + size <= g.flashLen && (size !== 4 || (at & 3) === 0)) {
        o += g.flashShift;
        const f = this.flashView;
        let v = size === 4 ? f.getInt32(o, true) : size === 2 ? f.getUint16(o, true) : f.getUint8(o);
        if (signed) v = size === 2 ? (v << 16) >> 16 : (v << 24) >> 24;
        g.w(Rt, String(v));
        return;
      }
    }
    g.load(size, addr, signed);
    g.w(Rt, 'v');
  }

  private genLdst32(g: Gen, ins: Insn) {
    const { hw1, hw2, pc } = ins;
    const S = (hw1 & 0x100) !== 0;
    const A = (hw1 & 0x80) !== 0;
    const size = [1, 2, 4][(hw1 >>> 5) & 3] as 1 | 2 | 4;
    const L = (hw1 & 0x10) !== 0;
    const Rn = hw1 & 0xf;
    const Rt = hw2 >>> 12;
    g.extra = 1;
    let addr: string;
    let lit = false;
    if (Rn === 15) {
      const base = (pc + 4) & ~3;
      addr = String((A ? base + (hw2 & 0xfff) : base - (hw2 & 0xfff)) | 0);
      lit = true;
    } else if (A) {
      addr = `${g.r(Rn)} + ${hw2 & 0xfff}`;
    } else if (hw2 & 0x800) {
      const imm8 = hw2 & 0xff;
      const P = (hw2 & 0x400) !== 0;
      const U = (hw2 & 0x200) !== 0;
      const W = (hw2 & 0x100) !== 0;
      const e = `e${pc.toString(16)}`;
      const off = `(${g.r(Rn)} ${U ? '+' : '-'} ${imm8}) | 0`;
      g.emit(`let ${e} = ${P ? off : g.r(Rn)};`);
      if (W) g.w(Rn, off);
      addr = e;
    } else {
      addr = `${g.r(Rn)} + (${g.r(hw2 & 0xf)} << ${(hw2 >>> 4) & 3})`;
    }
    if (L) this.genLoad(g, size, S, addr, Rt, lit);
    else g.store(size, addr, g.r(Rt));
  }
}
