/**
 * FPv5-SP-D16 floating-point unit of the Cortex-M33: single-precision arithmetic, conversions,
 * the v8 additions (VSEL, VMAXNM/VMINNM, VRINT, VCVT with directed rounding) and the
 * load/store/transfer instructions, which also move 64-bit D registers (pairs of S registers).
 * Double-precision arithmetic is UNDEFINED on this FPU; the RP2350 does that with the DCP.
 *
 * Values are computed in JS doubles and rounded with Math.fround. For one add, subtract, multiply,
 * divide or square root of two singles that is correctly rounded (a double has more than 2p+2 bits),
 * so results match the hardware bit for bit in the default round-to-nearest mode. NaNs are handled
 * at the bit level, following the ARM rules for propagation and the default NaN.
 */
import type { CortexM33Core } from './cortex-m33-core.js';

export const FPSCR_IOC = 1 << 0;
export const FPSCR_DZC = 1 << 1;
export const FPSCR_OFC = 1 << 2;
export const FPSCR_UFC = 1 << 3;
export const FPSCR_IXC = 1 << 4;
export const FPSCR_IDC = 1 << 7;
export const FPSCR_FZ = 1 << 24;
export const FPSCR_DN = 1 << 25;
export const FPSCR_AHP = 1 << 26;

const DEFAULT_NAN = 0x7fc00000;

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);
const f64 = new Float64Array(1);
const u64 = new Uint32Array(f64.buffer);

function toFloat(bits: number) {
  u32[0] = bits;
  return f32[0];
}
function toBits(value: number) {
  f32[0] = value;
  return u32[0];
}
function isNaNBits(b: number) {
  return (b & 0x7f800000) === 0x7f800000 && (b & 0x007fffff) !== 0;
}
function isSNaN(b: number) {
  return isNaNBits(b) && (b & 0x00400000) === 0;
}

/** Rounding modes, as FPSCR.RMode. */
const RN = 0;
const RP = 1;
const RM = 2;
const RZ = 3;
/** Round to nearest with ties away from zero (VRINTA / VCVTA). */
const RA = 4;

/** Rounds a double to an integer-valued double in the given mode. */
function roundInt(x: number, mode: number) {
  let r: number;
  switch (mode) {
    case RN: {
      r = Math.floor(x);
      const diff = x - r;
      if (diff > 0.5 || (diff === 0.5 && r % 2 !== 0)) r += 1;
      break;
    }
    case RP:
      r = Math.ceil(x);
      break;
    case RM:
      r = Math.floor(x);
      break;
    case RZ:
      r = Math.trunc(x);
      break;
    default:
      r = x < 0 ? -Math.round(-x) : Math.round(x);
      if (x < 0 && -x - Math.floor(-x) === 0.5) r = -Math.ceil(-x);
      else if (x >= 0 && x - Math.floor(x) === 0.5) r = Math.ceil(x);
  }
  if (r === 0 && (x < 0 || Object.is(x, -0))) return -0;
  return r;
}

/** The next double after x in direction dir (+1/-1). */
function nextDouble(x: number, dir: number) {
  if (x === 0) return dir > 0 ? Number.MIN_VALUE : -Number.MIN_VALUE;
  f64[0] = x;
  const up = x > 0 === dir > 0;
  let lo = u64[0];
  let hi = u64[1];
  if (up) {
    lo = (lo + 1) >>> 0;
    if (lo === 0) hi++;
  } else {
    if (lo === 0) hi--;
    lo = (lo - 1) >>> 0;
  }
  u64[0] = lo;
  u64[1] = hi;
  return f64[0];
}

/**
 * a*b+c for single-precision inputs, as a double that rounds (in any mode) to the same single as
 * the exact result. a*b is exact in a double; the sum's rounding error is recovered with TwoSum and,
 * when the double sum sits exactly on a single or on a midpoint between two, it is nudged off it.
 */
function fusedMulAdd(a: number, b: number, c: number) {
  const p = a * b;
  const s = p + c;
  if (!Number.isFinite(s)) return s;
  const bb = s - p;
  const err = p - (s - bb) + (c - bb);
  if (err === 0) return s;
  const r = Math.fround(s);
  let onGrid = r === s;
  if (!onGrid) {
    const nb = s > r ? nextSingle(r) : prevSingle(r);
    onGrid = (r + nb) / 2 === s;
  }
  return onGrid ? nextDouble(s, err > 0 ? 1 : -1) : s;
}

function halfToFloat(h: number) {
  const sign = h & 0x8000 ? -1 : 1;
  const exp = (h >>> 10) & 0x1f;
  const frac = h & 0x3ff;
  if (exp === 0) return sign * frac * 2 ** -24;
  if (exp === 0x1f) return frac ? NaN : sign * Infinity;
  return sign * (1 + frac / 1024) * 2 ** (exp - 15);
}

export class FPContext {
  constructor(private readonly core: CortexM33Core) {}

  get fpscr() {
    return this.core.FPSCR;
  }
  raise(flags: number) {
    this.core.FPSCR |= flags;
  }
  get rmode() {
    return (this.core.FPSCR >>> 22) & 3;
  }
  get dn() {
    return (this.core.FPSCR & FPSCR_DN) !== 0;
  }
  get fz() {
    return (this.core.FPSCR & FPSCR_FZ) !== 0;
  }

  /** Input denormal flushing (FZ). Returns the operand bits to use. */
  flushIn(b: number) {
    if (this.fz && (b & 0x7f800000) === 0 && (b & 0x007fffff) !== 0) {
      this.raise(FPSCR_IDC);
      return b & 0x80000000;
    }
    return b;
  }

  /** Result NaN of an operation whose operands include a NaN (ARM FPProcessNaNs), or -1. */
  processNaNs(...ops: number[]) {
    for (const o of ops) {
      if (isSNaN(o)) {
        this.raise(FPSCR_IOC);
        return this.dn ? DEFAULT_NAN : (o | 0x00400000) >>> 0;
      }
    }
    for (const o of ops) {
      if (isNaNBits(o)) return this.dn ? DEFAULT_NAN : o >>> 0;
    }
    return -1;
  }

  /** Rounds an exact (double) result to single, with flags and flush-to-zero. */
  round(x: number) {
    if (Number.isNaN(x)) {
      this.raise(FPSCR_IOC);
      return DEFAULT_NAN;
    }
    // Tininess is detected before rounding (ARM FPRound); with FZ a tiny result is flushed to a
    // signed zero, raising only UFC.
    const tiny = x !== 0 && Math.abs(x) < 2 ** -126;
    if (tiny && this.fz) {
      this.raise(FPSCR_UFC);
      return x < 0 ? 0x80000000 : 0;
    }
    const r = this.rmode !== RN && Number.isFinite(x) ? this.directed(x) : Math.fround(x);
    // Overflow: the result rounded with an unbounded exponent exceeds the largest single.
    const ax = Math.abs(x);
    const overflow = Number.isFinite(x) && (ax >= 2 ** 128 || (ax > MAX_SINGLE && Math.abs(r) > MAX_SINGLE));
    if (overflow) this.raise(FPSCR_OFC | FPSCR_IXC);
    else if (r !== x) this.raise(tiny ? FPSCR_UFC | FPSCR_IXC : FPSCR_IXC);
    return toBits(r);
  }

  /** Rounds a double to the single on the side of the current directed rounding mode. */
  private directed(x: number) {
    const r = Math.fround(x);
    if (r === x) return x;
    const lo = r < x ? r : prevSingle(r);
    const hi = r > x ? r : nextSingle(r);
    const mode = this.rmode;
    if (mode === RP) return hi;
    if (mode === RM) return lo;
    return Math.abs(lo) < Math.abs(hi) ? lo : hi; // RZ
  }

  /** Sign of an exact zero result of a sum: -0 when rounding toward minus infinity. */
  zeroSum(x: number, a: number, b: number) {
    if (x !== 0 || this.rmode !== RM) return x;
    return Object.is(a, 0) && Object.is(b, 0) ? 0 : -0;
  }
}

const MAX_SINGLE = 3.4028234663852886e38;

function nextSingle(f: number) {
  const b = toBits(f);
  if (f === 0) return toFloat(1);
  return toFloat(f > 0 ? b + 1 : b - 1);
}
function prevSingle(f: number) {
  const b = toBits(f);
  if (f === 0) return toFloat(0x80000001);
  return toFloat(f > 0 ? b - 1 : b + 1);
}

const contexts = new WeakMap<CortexM33Core, FPContext>();
function ctx(core: CortexM33Core) {
  let c = contexts.get(core);
  if (!c) {
    c = new FPContext(core);
    contexts.set(core, c);
  }
  return c;
}

/** Executes one FP instruction (coprocessor 10/11 space). Returns false if it is undefined. */
export function executeFP(core: CortexM33Core, hw1: number, hw2: number, pc: number): boolean {
  if ((hw1 & 0xfe00) === 0xec00) return loadStore(core, hw1, hw2, pc);
  if ((hw1 & 0xef00) === 0xee00) {
    if (hw2 & 0x10) return transfer(core, hw1, hw2);
    return hw1 & 0x1000 ? dataProcessingV8(core, hw1, hw2) : dataProcessing(core, hw1, hw2);
  }
  return false;
}

function loadStore(core: CortexM33Core, hw1: number, hw2: number, pc: number): boolean {
  if (hw1 & 0x1000) return false;
  const R = core.registers;
  const s = core.s;
  const P = (hw1 & 0x100) !== 0;
  const U = (hw1 & 0x80) !== 0;
  const D = (hw1 >>> 6) & 1;
  const W = (hw1 & 0x20) !== 0;
  const L = (hw1 & 0x10) !== 0;
  const Rn = hw1 & 0xf;
  const Vd = hw2 >>> 12;
  const dbl = (hw2 & 0x100) !== 0;
  const imm8 = hw2 & 0xff;

  if (!P && !U && !W) {
    // 64-bit transfers between two core registers and two S registers / one D register.
    if (!D) return false;
    if ((hw2 & 0xd0) !== 0x10) return false;
    const Rt = Vd;
    const Rt2 = Rn;
    const M = (hw2 >>> 5) & 1;
    const Vm = hw2 & 0xf;
    const first = dbl ? ((M << 4) | Vm) * 2 : (Vm << 1) | M;
    if (first > 30) return false;
    if (L) {
      R[Rt] = s[first];
      R[Rt2] = s[first + 1];
    } else {
      s[first] = R[Rt];
      s[first + 1] = R[Rt2];
    }
    return true;
  }

  const first = dbl ? ((D << 4) | Vd) * 2 : (Vd << 1) | D;
  if (P && !W) {
    // VLDR / VSTR
    const base = Rn === 15 ? (pc + 4) & ~3 : R[Rn];
    const addr = (U ? base + imm8 * 4 : base - imm8 * 4) >>> 0;
    const words = dbl ? 2 : 1;
    for (let i = 0; i < words; i++) {
      if (L) s[first + i] = core.read32(addr + 4 * i);
      else core.write32(addr + 4 * i, s[first + i]);
    }
    return true;
  }
  // VLDM / VSTM / VPUSH / VPOP
  if (P === U) return false;
  const words = dbl ? imm8 & ~1 : imm8;
  if (words === 0 || first + words > 32) return false;
  const base = R[Rn];
  const start = (U ? base : base - imm8 * 4) >>> 0;
  if (W) R[Rn] = U ? base + imm8 * 4 : start;
  for (let i = 0; i < words; i++) {
    if (L) s[first + i] = core.read32(start + 4 * i);
    else core.write32(start + 4 * i, s[first + i]);
  }
  return true;
}

function transfer(core: CortexM33Core, hw1: number, hw2: number): boolean {
  const R = core.registers;
  const Rt = hw2 >>> 12;
  const L = (hw1 & 0x10) !== 0;
  const opc1 = (hw1 >>> 5) & 7;
  if (hw1 & 0x1000) return false;
  if ((hw2 & 0x100) === 0) {
    // cp10
    if (opc1 === 0) {
      // VMOV Sn <-> Rt
      const n = ((hw1 & 0xf) << 1) | ((hw2 >>> 7) & 1);
      if (L) R[Rt] = core.s[n];
      else core.s[n] = R[Rt];
      return true;
    }
    if (opc1 === 7) {
      const reg = hw1 & 0xf;
      if (L) {
        // VMRS
        const v = reg === 1 ? core.FPSCR : reg === 0 ? 0x410fb000 : 0;
        if (Rt === 15) core.APSR = (core.APSR & 0x0fffffff) | (v & 0xf0000000);
        else R[Rt] = v >>> 0;
      } else if (reg === 1) {
        core.FPSCR = R[Rt] & 0xf7c0009f;
      }
      return true;
    }
    return false;
  }
  // cp11: VMOV Dd[x] <-> Rt (32-bit only)
  if ((opc1 & 6) !== 0 || (hw2 & 0x60) !== 0) return false;
  const d = (((hw2 >>> 7) & 1) << 4) | (hw1 & 0xf);
  const idx = d * 2 + ((hw1 >>> 5) & 1);
  if (idx > 31) return false;
  if (L) R[Rt] = core.s[idx];
  else core.s[idx] = R[Rt];
  return true;
}

function regs(hw1: number, hw2: number) {
  const d = (((hw2 >>> 12) & 0xf) << 1) | ((hw1 >>> 6) & 1);
  const n = ((hw1 & 0xf) << 1) | ((hw2 >>> 7) & 1);
  const m = ((hw2 & 0xf) << 1) | ((hw2 >>> 5) & 1);
  return [d, n, m];
}

const neg = (b: number) => (b ^ 0x80000000) >>> 0;

function fpMul(c: FPContext, a: number, b: number) {
  a = c.flushIn(a);
  b = c.flushIn(b);
  const nan = c.processNaNs(a, b);
  if (nan >= 0) return nan;
  return c.round(toFloat(a) * toFloat(b));
}
/** a + b, or a - b with sub (FPSub negates b only after NaN processing). */
function fpAdd(c: FPContext, a: number, b: number, sub = false) {
  a = c.flushIn(a);
  b = c.flushIn(b);
  const nan = c.processNaNs(a, b);
  if (nan >= 0) return nan;
  if (sub) b = neg(b);
  const fa = toFloat(a);
  const fb = toFloat(b);
  return c.round(c.zeroSum(fusedMulAdd(fa, 1, fb), fa, fb));
}
function fpDiv(c: FPContext, a: number, b: number) {
  a = c.flushIn(a);
  b = c.flushIn(b);
  const nan = c.processNaNs(a, b);
  if (nan >= 0) return nan;
  const fa = toFloat(a);
  const fb = toFloat(b);
  if (fb === 0 && Number.isFinite(fa) && fa !== 0) c.raise(FPSCR_DZC);
  return c.round(fa / fb);
}
/** FPMulAdd(addend, a, b): fused addend + a*b. */
function fpMulAdd(c: FPContext, addend: number, a: number, b: number) {
  addend = c.flushIn(addend);
  a = c.flushIn(a);
  b = c.flushIn(b);
  const fa = toFloat(a);
  const fb = toFloat(b);
  const infZero = (fa === 0 && !Number.isFinite(fb) && !isNaNBits(b)) || (fb === 0 && !Number.isFinite(fa) && !isNaNBits(a));
  const nan = c.processNaNs(addend, a, b);
  if (nan >= 0) {
    if (isNaNBits(addend) && !isSNaN(addend) && infZero) {
      c.raise(FPSCR_IOC);
      return DEFAULT_NAN;
    }
    return nan;
  }
  if (infZero) {
    c.raise(FPSCR_IOC);
    return DEFAULT_NAN;
  }
  const fc = toFloat(addend);
  const r = fusedMulAdd(fa, fb, fc);
  return c.round(c.zeroSum(r, fa * fb, fc));
}

function dataProcessing(core: CortexM33Core, hw1: number, hw2: number): boolean {
  if (hw2 & 0x100) return false; // double precision: not on this FPU
  const c = ctx(core);
  const s = core.s;
  const [d, n, m] = regs(hw1, hw2);
  const opc1 = ((hw1 >>> 5) & 4) | ((hw1 >>> 4) & 3);
  const op = (hw2 >>> 6) & 1;
  let result: number;
  switch (opc1) {
    case 0: {
      // VMLA / VMLS
      const p = fpMul(c, s[n], s[m]);
      result = fpAdd(c, s[d], op ? neg(p) : p);
      break;
    }
    case 1: {
      // VNMLS (op 0): -d + n*m;  VNMLA (op 1): -d - n*m
      const p = fpMul(c, s[n], s[m]);
      result = fpAdd(c, neg(s[d]), op ? neg(p) : p);
      break;
    }
    case 2: // VMUL / VNMUL
      result = fpMul(c, s[n], s[m]);
      if (op) result = neg(result);
      break;
    case 3: // VADD / VSUB
      result = fpAdd(c, s[n], s[m], op !== 0);
      break;
    case 4:
      if (op) return false;
      result = fpDiv(c, s[n], s[m]);
      break;
    case 5: // VFNMS (op 0): -d + n*m;  VFNMA (op 1): -d - n*m
      result = fpMulAdd(c, neg(s[d]), op ? neg(s[n]) : s[n], s[m]);
      break;
    case 6: // VFMA (op 0) / VFMS (op 1)
      result = fpMulAdd(c, s[d], op ? neg(s[n]) : s[n], s[m]);
      break;
    default:
      return other(core, c, hw1, hw2, d, m, hw1 & 0xf, (hw2 >>> 6) & 3);
  }
  s[d] = result;
  return true;
}

function other(
  core: CortexM33Core,
  c: FPContext,
  hw1: number,
  hw2: number,
  d: number,
  m: number,
  opc2: number,
  opc3: number,
): boolean {
  const s = core.s;
  if ((opc3 & 1) === 0) {
    // VMOV immediate
    const imm8 = ((hw1 & 0xf) << 4) | (hw2 & 0xf);
    const a = imm8 >>> 7;
    const b = (imm8 >>> 6) & 1;
    s[d] = ((a << 31) | ((b ^ 1) << 30) | (b ? 0x3e000000 : 0) | ((imm8 & 0x3f) << 19)) >>> 0;
    return true;
  }
  const top = (hw2 >>> 7) & 1; // bit 7: VABS/VSQRT, E, T, op...
  const vm = s[m];
  switch (opc2) {
    case 0:
      if (top) s[d] = (vm & 0x7fffffff) >>> 0; // VABS
      else s[d] = vm; // VMOV reg
      return true;
    case 1:
      if (top) {
        // VSQRT
        const a = c.flushIn(vm);
        const nan = c.processNaNs(a);
        if (nan >= 0) s[d] = nan;
        else {
          const f = toFloat(a);
          if (f < 0) {
            c.raise(FPSCR_IOC);
            s[d] = DEFAULT_NAN;
          } else s[d] = c.round(Math.sqrt(f));
        }
      } else s[d] = (vm ^ 0x80000000) >>> 0; // VNEG
      return true;
    case 2: {
      // VCVTB/VCVTT.F32.F16
      const h = top ? vm >>> 16 : vm & 0xffff;
      if ((h & 0x7c00) === 0x7c00 && h & 0x3ff) {
        if (!(h & 0x200)) c.raise(FPSCR_IOC);
        s[d] = c.dn ? DEFAULT_NAN : (((h & 0x8000) << 16) | 0x7fc00000 | ((h & 0x1ff) << 13)) >>> 0;
      } else {
        s[d] = toBits(halfToFloat(h));
      }
      return true;
    }
    case 3: {
      // VCVTB/VCVTT.F16.F32
      const h = floatToHalf(c, c.flushIn(vm));
      const old = s[d];
      s[d] = top ? ((old & 0xffff) | (h << 16)) >>> 0 : ((old & 0xffff0000) | h) >>> 0;
      return true;
    }
    case 4:
    case 5: {
      // VCMP / VCMPE (opc2 5: against zero)
      const a = c.flushIn(s[d]);
      const b = opc2 === 5 ? 0 : c.flushIn(vm);
      let nzcv: number;
      if (isNaNBits(a) || isNaNBits(b)) {
        nzcv = 0x3;
        if (top || isSNaN(a) || isSNaN(b)) c.raise(FPSCR_IOC);
      } else {
        const fa = toFloat(a);
        const fb = toFloat(b);
        nzcv = fa === fb ? 0x6 : fa < fb ? 0x8 : 0x2;
      }
      core.FPSCR = ((core.FPSCR & 0x0fffffff) | (nzcv << 28)) >>> 0;
      return true;
    }
    case 6: // VRINTR (bit7 0) / VRINTZ (bit7 1)
      s[d] = vrint(c, vm, top ? RZ : c.rmode, false);
      return true;
    case 7: // VRINTX
      if (top) return false; // VCVT between single and double
      s[d] = vrint(c, vm, c.rmode, true);
      return true;
    case 8: {
      // VCVT.F32.{S32,U32}
      const v = top ? vm | 0 : vm >>> 0;
      s[d] = c.round(v);
      return true;
    }
    case 10:
    case 11:
    case 14:
    case 15: {
      // VCVT between float and fixed point
      const toFixed = (opc2 & 4) !== 0;
      const unsigned = (opc2 & 1) !== 0;
      const size = top ? 32 : 16;
      const imm = ((hw2 & 0xf) << 1) | ((hw2 >>> 5) & 1);
      const frac = size - imm;
      if (frac < 0) return false;
      const dv = s[d];
      if (toFixed) {
        const r = floatToInt(c, c.flushIn(dv), frac, size, unsigned, RZ);
        s[d] = size === 16 ? (unsigned ? r & 0xffff : ((r << 16) >> 16) >>> 0) : r;
      } else {
        let v = size === 16 ? dv & 0xffff : dv;
        if (!unsigned) v = size === 16 ? (v << 16) >> 16 : v | 0;
        else v = v >>> 0;
        s[d] = c.round(v / 2 ** frac);
      }
      return true;
    }
    case 12:
    case 13: {
      // VCVT{R}.{U32,S32}.F32
      const mode = top ? RZ : c.rmode;
      s[d] = floatToInt(c, c.flushIn(vm), 0, 32, opc2 === 12, mode);
      return true;
    }
  }
  return false;
}

function vrint(c: FPContext, bits: number, mode: number, exact: boolean) {
  const a = c.flushIn(bits);
  const nan = c.processNaNs(a);
  if (nan >= 0) return nan;
  const f = toFloat(a);
  if (!Number.isFinite(f)) return a;
  const r = roundInt(f, mode);
  if (exact && r !== f) c.raise(FPSCR_IXC);
  return toBits(r);
}

/** FPToFixed: converts a float to a size-bit integer with `frac` fraction bits, saturating. */
function floatToInt(c: FPContext, bits: number, frac: number, size: number, unsigned: boolean, mode: number) {
  if (isNaNBits(bits)) {
    c.raise(FPSCR_IOC);
    return 0;
  }
  const f = toFloat(bits) * 2 ** frac;
  const r = Number.isFinite(f) ? roundInt(f, mode) : f;
  const max = unsigned ? 2 ** size - 1 : 2 ** (size - 1) - 1;
  const min = unsigned ? 0 : -(2 ** (size - 1));
  if (r > max) {
    c.raise(FPSCR_IOC);
    return max >>> 0;
  }
  if (r < min) {
    c.raise(FPSCR_IOC);
    return min >>> 0;
  }
  if (r !== f) c.raise(FPSCR_IXC);
  return r >>> 0;
}

function floatToHalf(c: FPContext, bits: number) {
  const sign = (bits >>> 16) & 0x8000;
  if (isNaNBits(bits)) {
    if (isSNaN(bits)) c.raise(FPSCR_IOC);
    if (c.dn) return 0x7e00;
    return sign | 0x7e00 | ((bits >>> 13) & 0x1ff);
  }
  const f = Math.abs(toFloat(bits));
  if (f === Infinity) return sign | 0x7c00;
  if (f === 0) return sign;
  // Round to a multiple of the half's ulp at this magnitude.
  const e = Math.max(Math.floor(Math.log2(f)), -14);
  let exp = e;
  if (2 ** exp > f) exp--;
  if (2 ** (exp + 1) <= f) exp++;
  exp = Math.max(exp, -14);
  const ulp = 2 ** (exp - 10);
  const mode = sign && (c.rmode === RP || c.rmode === RM) ? RP + RM - c.rmode : c.rmode;
  const q = roundInt(f / ulp, mode);
  if (q !== f / ulp) c.raise(FPSCR_IXC);
  const v = q * ulp;
  if (v >= 65520 || (v > 65504 && c.rmode !== RN)) {
    if (v > 65504) {
      c.raise(FPSCR_OFC | FPSCR_IXC);
      const toInf = c.rmode === RN || (c.rmode === RP && !sign) || (c.rmode === RM && sign);
      return sign | (toInf ? 0x7c00 : 0x7bff);
    }
  }
  if (v < 2 ** -14) {
    if (q !== f / ulp) c.raise(FPSCR_UFC);
    return sign | Math.round(v / 2 ** -24);
  }
  const ve = Math.floor(Math.log2(v));
  const realE = 2 ** ve > v ? ve - 1 : 2 ** (ve + 1) <= v ? ve + 1 : ve;
  const mant = Math.round((v / 2 ** realE - 1) * 1024);
  return sign | ((realE + 15) << 10) | mant;
}

function dataProcessingV8(core: CortexM33Core, hw1: number, hw2: number): boolean {
  if (hw2 & 0x100) return false;
  const c = ctx(core);
  const s = core.s;
  const [d, n, m] = regs(hw1, hw2);
  if ((hw1 & 0xff80) === 0xfe00 && (hw2 & 0x50) === 0) {
    // VSEL
    const cc = (hw1 >>> 4) & 3;
    const cond = [0x0, 0x6, 0xa, 0xc][cc];
    s[d] = core.checkCondition(cond) ? s[n] : s[m];
    return true;
  }
  if ((hw1 & 0xffb0) === 0xfe80 && (hw2 & 0x10) === 0) {
    // VMAXNM / VMINNM
    const min = (hw2 & 0x40) !== 0;
    const a = c.flushIn(s[n]);
    const b = c.flushIn(s[m]);
    const qa = isNaNBits(a) && !isSNaN(a);
    const qb = isNaNBits(b) && !isSNaN(b);
    if (qa && !isNaNBits(b)) s[d] = b;
    else if (qb && !isNaNBits(a)) s[d] = a;
    else {
      const nan = c.processNaNs(a, b);
      if (nan >= 0) s[d] = nan;
      else {
        const fa = toFloat(a);
        const fb = toFloat(b);
        if (fa === 0 && fb === 0) {
          s[d] = min ? (a | b) >>> 0 : (a & b) >>> 0;
        } else {
          s[d] = (min ? fa < fb : fa > fb) ? a : b;
        }
      }
    }
    return true;
  }
  if ((hw1 & 0xffbc) === 0xfeb8 && (hw2 & 0xd0) === 0x40) {
    // VRINT{A,N,P,M}
    const rm = [RA, RN, RP, RM][hw1 & 3];
    s[d] = vrint(c, s[m], rm, false);
    return true;
  }
  if ((hw1 & 0xffbc) === 0xfebc && (hw2 & 0x50) === 0x40) {
    // VCVT{A,N,P,M}.{S32,U32}.F32
    const rm = [RA, RN, RP, RM][hw1 & 3];
    const signed = (hw2 & 0x80) !== 0;
    s[d] = floatToInt(c, c.flushIn(s[m]), 0, 32, !signed, rm);
    return true;
  }
  return false;
}

/**
 * Entry points for the M33 JIT, which compiles the common FP instructions with an inline fast path
 * (round to nearest, no flush-to-zero, normal results) and calls these for everything else.
 */
export const jitFP = {
  /** The FP context start of CortexM33Core.coprocessor, for a block whose CONTROL.FPCA is clear. */
  start(core: CortexM33Core) {
    if (core.FPCCR & 0x80000000 && !core.FPCA) {
      core.FPSCR = core.FPDSCR;
      core.FPCA = true;
    }
  },
  add: (core: CortexM33Core, a: number, b: number) => fpAdd(ctx(core), a, b),
  sub: (core: CortexM33Core, a: number, b: number) => fpAdd(ctx(core), a, b, true),
  mul: (core: CortexM33Core, a: number, b: number) => fpMul(ctx(core), a, b),
  div: (core: CortexM33Core, a: number, b: number) => fpDiv(ctx(core), a, b),
  /** A data-processing instruction (it touches only S registers and FPSCR, VSEL aside). */
  exec(core: CortexM33Core, hw1: number, hw2: number) {
    executeFP(core, hw1, hw2, 0);
  },
};
