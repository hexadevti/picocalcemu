import type { Coprocessor, CortexM33Core } from './cortex-m33-core.js';

/*
 * High-level model of the RP2350 double-precision coprocessor (DCP, cp4).
 *
 * The SDK drives the DCP through the canned sequences in hardware_dcp/dcp_canned.inc.S. Each one
 * loads the operands (WXUP/WYUP/WXYU/WXIC/...), issues some datapath steps (ADD0, ADD1, NRDD, ...)
 * and reads a result (RDDA/RDDS/RDFM/RDIC/...). Instead of the real datapath, this model keeps the
 * operands as JS numbers and computes the result the final read asks for, rounded as IEEE
 * round-to-nearest-even, with denormal inputs and outputs flushed to zero as the DCP does.
 *
 * Multiplication is the exception: the core computes the 106-bit mantissa product itself (RXMS/
 * RYMS give the operand mantissas in Q62, it multiplies them and writes the product back with
 * WXMS (low 64 bits, sticky) and WXMO (high 64 bits, Q60)), and RDDM normalises and rounds that
 * product with the exponent and sign of X*Y. Software fma relies on this: it adds the third operand
 * into the product before writing it back, so RDDM rounds the value the core wrote.
 *
 * The intermediate reads used by division and square root (RYMR, RXMQ, RXMS with a shift) return
 * plausible values; their results only feed WXDD/WXDQ, which this model ignores because RDDD and
 * RDDQ compute X/Y and sqrt(X) directly.
 *
 * Interrupt handlers that use the DCP save its state with PXMD/PYMD/REFD and restore it with
 * WXMD/WYMD/WEFD when they find it engaged (PCMP.N). REFD returns a handle to a snapshot of the
 * complete model state, which WEFD restores.
 */

const TWO32 = 0x100000000;
const MIN_NORMAL_DOUBLE = 2.2250738585072014e-308;
const MIN_NORMAL_FLOAT = 1.1754943508222875e-38;

const f64 = new Float64Array(1);
const u32 = new Uint32Array(f64.buffer);
const f32 = new Float32Array(1);
const u32f = new Uint32Array(f32.buffer);

function doubleFromWords(lo: number, hi: number) {
  u32[0] = lo;
  u32[1] = hi;
  return flushDouble(f64[0]);
}

function wordsFromDouble(v: number): [number, number] {
  f64[0] = v;
  return [u32[0], u32[1]];
}

function floatFromWord(w: number) {
  u32f[0] = w;
  return flushFloat(f32[0]);
}

function wordFromFloat(v: number) {
  f32[0] = flushFloat(v);
  return u32f[0];
}

function flushDouble(v: number) {
  return v !== 0 && Math.abs(v) < MIN_NORMAL_DOUBLE ? (v < 0 ? -0 : 0) : v;
}

function flushFloat(v: number) {
  const r = Math.fround(v);
  return r !== 0 && Math.abs(r) < MIN_NORMAL_FLOAT ? (r < 0 ? -0 : 0) : r;
}

function isNegative(v: number) {
  return v < 0 || Object.is(v, -0);
}

/** v * 2^e without intermediate overflow. */
function ldexp(v: number, e: number) {
  while (e > 1000) {
    v *= 2 ** 1000;
    e -= 1000;
  }
  while (e < -1000) {
    v *= 2 ** -1000;
    e += 1000;
  }
  return v * 2 ** e;
}

/** Splits a finite non-zero number into a 53-bit integer mantissa and an exponent: |v| = m * 2^(e-52), 2^52 <= m < 2^53. */
function decompose(v: number): [number, number] {
  let a = Math.abs(v);
  let e = 0;
  if (a >= 2) {
    while (a >= 2 ** 64) {
      a /= 2 ** 64;
      e += 64;
    }
    while (a >= 2) {
      a /= 2;
      e++;
    }
  } else if (a < 1) {
    while (a < 2 ** -64) {
      a *= 2 ** 64;
      e -= 64;
    }
    while (a < 1) {
      a *= 2;
      e--;
    }
  }
  return [a * 2 ** 52, e];
}

/** Rounds (hi:lo * 2^-60, with `sticky` bits below) * 2^exp to a double, nearest-even. */
function roundProduct(hi: number, lo: number, sticky: boolean, exp: number, negative: boolean) {
  const B32 = BigInt(32);
  const one = BigInt(1);
  let o = (BigInt(hi >>> 0) << B32) | BigInt(lo >>> 0);
  const zero = BigInt(0);
  if (o === zero) return negative ? -0 : 0;
  const bits = o.toString(2).length;
  let shift = bits - 53;
  if (shift > 0) {
    const s = BigInt(shift);
    const rem = o & ((one << s) - one);
    o >>= s;
    const half = one << BigInt(shift - 1);
    if (rem > half || (rem === half && (sticky || (o & one) === one))) o += one;
  } else {
    shift = 0; // fits exactly
  }
  const r = flushDouble(ldexp(Number(o), shift - 60 + exp));
  return negative ? -r : r;
}

/** Rounds to an integer, nearest-even. */
function roundEven(v: number) {
  const r = Math.round(v);
  return r - v === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

const FLAG_NEG = 0x80000000;
const FLAG_ZERO = 0x40000000;
const FLAG_INF = 0x20000000;
const FLAG_NAN = 0x10000000;

function classify(v: number) {
  let f = isNegative(v) ? FLAG_NEG : 0;
  if (Number.isNaN(v)) f |= FLAG_NAN;
  else if (v === 0) f |= FLAG_ZERO;
  else if (!Number.isFinite(v)) f |= FLAG_INF;
  return f >>> 0;
}

interface DcpState {
  x: number;
  y: number;
  /** Operands were loaded as single precision (WXYU). */
  single: boolean;
  /** Product written back by the core (WXMO high word pair, WXMS sticky). */
  productHi: number;
  productLo: number;
  sticky: boolean;
  haveProduct: boolean;
  /** Conversion rounding: NTDC truncates, NRDC rounds to nearest. */
  roundToNearest: boolean;
  engaged: boolean;
}

const SNAPSHOTS = 64;

export class DCP implements Coprocessor {
  private s: DcpState = DCP.initialState();
  private readonly snapshots: DcpState[] = [];
  private nextSnapshot = 0;

  private static initialState(): DcpState {
    return {
      x: 0,
      y: 0,
      single: false,
      productHi: 0,
      productLo: 0,
      sticky: false,
      haveProduct: false,
      roundToNearest: false,
      engaged: false,
    };
  }

  reset() {
    this.s = DCP.initialState();
    this.snapshots.length = 0;
    this.nextSnapshot = 0;
  }

  private load(x: number, y: number, single = false) {
    const s = this.s;
    s.x = x;
    s.y = y;
    s.single = single;
    s.haveProduct = false;
    s.sticky = false;
    s.engaged = true;
  }

  mcr() {
    // the DCP has no single-register writes
  }

  mcrr(_core: CortexM33Core, op1: number, crm: number, lo: number, hi: number) {
    const s = this.s;
    lo >>>= 0;
    hi >>>= 0;
    switch (op1) {
      case 0: {
        // WXMD / WYMD / WEFD: state restore
        if (crm === 0) s.x = doubleFromWords(lo, hi);
        else if (crm === 1) s.y = doubleFromWords(lo, hi);
        else if (crm === 2) {
          const snap = this.snapshots[lo % SNAPSHOTS];
          if (snap) this.s = { ...snap };
        }
        return;
      }
      case 1:
        if (crm === 0) {
          // WXUP
          s.x = doubleFromWords(lo, hi);
          s.single = false;
          s.haveProduct = false;
          s.engaged = true;
        } else if (crm === 1) {
          // WYUP
          s.y = doubleFromWords(lo, hi);
          s.haveProduct = false;
          s.engaged = true;
        } else {
          // WXYU: two floats
          this.load(floatFromWord(lo), floatFromWord(hi), true);
        }
        return;
      case 2: // WXMS: the low 64 bits of the product only matter as sticky bits
        s.sticky = (lo | hi) !== 0;
        s.engaged = true;
        return;
      case 3: // WXMO
        s.productLo = lo;
        s.productHi = hi;
        s.haveProduct = true;
        s.engaged = true;
        return;
      case 6: // WXUC
        this.load(lo, 0);
        return;
      case 7: // WXIC
        this.load(lo | 0, 0);
        return;
      case 8: // WXDC
        this.load(doubleFromWords(lo, hi), 0);
        return;
      case 9: // WXFC
        this.load(floatFromWord(lo), 0, true);
        return;
      default:
        // WXDD, WXDQ, WXFM, WXFD, WXFQ: refined results that the model computes itself
        s.engaged = true;
        return;
    }
  }

  cdp(_core: CortexM33Core, op1: number, _crd: number, _crn: number, crm: number, op2: number) {
    const s = this.s;
    if (op1 === 0 && crm === 0) {
      // INIT
      s.engaged = false;
      return;
    }
    if (op1 === 8 && crm === 0) {
      if (op2 === 2) s.roundToNearest = false; // NTDC
      else if (op2 === 3) s.roundToNearest = true; // NRDC
    }
    s.engaged = true;
  }

  private compareFlags() {
    const { x, y, engaged } = this.s;
    const n = engaged ? FLAG_NEG : 0;
    if (Number.isNaN(x) || Number.isNaN(y)) return (n | FLAG_NAN) >>> 0; // V only: neither HS nor HI
    if (x === y) return (n | FLAG_ZERO | FLAG_INF) >>> 0; // Z, C
    if (x > y) return (n | FLAG_INF) >>> 0; // C
    return n >>> 0;
  }

  private toInt(unsigned: boolean) {
    const { x, roundToNearest } = this.s;
    if (Number.isNaN(x)) return 0;
    const v = roundToNearest ? roundEven(x) : Math.trunc(x);
    if (unsigned) return v <= 0 ? 0 : v >= 0xffffffff ? 0xffffffff : v >>> 0;
    return v <= -0x80000000 ? 0x80000000 : v >= 0x7fffffff ? 0x7fffffff : v >>> 0;
  }

  private product() {
    const { x, y } = this.s;
    const s = this.s;
    if (!s.haveProduct || s.single || !Number.isFinite(x) || !Number.isFinite(y) || x === 0 || y === 0) {
      return flushDouble(x * y);
    }
    const ex = decompose(x)[1];
    const ey = decompose(y)[1];
    return roundProduct(s.productHi, s.productLo, s.sticky, ex + ey, isNegative(x) !== isNegative(y));
  }

  mrc(_core: CortexM33Core, _op1: number, _crn: number, crm: number, op2: number, two: boolean) {
    const s = this.s;
    let result = 0;
    switch (crm) {
      case 0:
        result = op2 === 1 ? this.compareFlags() : classify(s.x);
        break;
      case 2: {
        const { x, y } = s;
        switch (op2) {
          case 0:
            result = wordFromFloat(x + y);
            break;
          case 1:
            result = wordFromFloat(x - y);
            break;
          case 2:
            result = wordFromFloat(x * y);
            break;
          case 3:
            result = wordFromFloat(x / y);
            break;
          case 4:
            result = wordFromFloat(Math.sqrt(x));
            break;
          case 5:
            result = wordFromFloat(x);
            break;
        }
        break;
      }
      case 3:
        result = this.toInt(op2 === 1);
        break;
    }
    if (!two) s.engaged = false;
    return result >>> 0;
  }

  private mantissa(v: number, shift: number): [number, number] {
    if (!Number.isFinite(v) || v === 0) return [0, 0];
    // Q62 at shift 0: the 53-bit mantissa with its leading one at bit 62
    const m = decompose(v)[0] * 2 ** (10 - shift);
    const hi = Math.floor(m / TWO32);
    return [(m - hi * TWO32) >>> 0, hi >>> 0];
  }

  mrrc(_core: CortexM33Core, op1: number, crm: number, two: boolean): [number, number] {
    const s = this.s;
    switch (crm) {
      case 0: {
        // RDDA/RDDS/RDDM/RDDD/RDDQ/RDDG
        const { x, y } = s;
        let r = 0;
        switch (op1) {
          case 1:
            r = flushDouble(x + y);
            break;
          case 3:
            r = flushDouble(x - y);
            break;
          case 5:
            r = this.product();
            break;
          case 7:
            r = flushDouble(x / y);
            break;
          case 9:
            r = flushDouble(Math.sqrt(x));
            break;
          case 11:
            r = flushDouble(x);
            break;
        }
        if (!two) s.engaged = false;
        return wordsFromDouble(r);
      }
      case 1: {
        if (op1 === 1) {
          // RXYH: float mantissas in Q31
          const mx = s.x === 0 || !Number.isFinite(s.x) ? 0 : decompose(s.x)[0] / 2 ** 21;
          const my = s.y === 0 || !Number.isFinite(s.y) ? 0 : decompose(s.y)[0] / 2 ** 21;
          return [Math.floor(mx) >>> 0, Math.floor(my) >>> 0];
        }
        if (op1 === 2) {
          // RYMR: approximate reciprocal of Y's mantissa
          const my = s.y === 0 || !Number.isFinite(s.y) ? 1 : decompose(s.y)[0] / 2 ** 52;
          const r = Math.floor((1 / my) * 2 ** 31) >>> 0;
          return [r, (Math.floor(my * 2 ** 30) >>> 0)];
        }
        // RXMQ: approximate reciprocal square root of X's mantissa
        const mx = s.x <= 0 || !Number.isFinite(s.x) ? 1 : decompose(s.x)[0] / 2 ** 52;
        return [Math.floor((1 / Math.sqrt(mx)) * 2 ** 31) >>> 0, Math.floor(mx * 2 ** 30) >>> 0];
      }
      case 4:
        return this.mantissa(s.x, op1);
      case 5:
        return this.mantissa(s.y, op1);
      case 8:
        return wordsFromDouble(s.x);
      case 9:
        return wordsFromDouble(s.y);
      case 10: {
        if (two) {
          // PEFD: classification of X and Y
          return [classify(s.x), classify(s.y)];
        }
        // REFD: save the whole state and hand out a handle for WEFD
        const handle = this.nextSnapshot;
        this.snapshots[handle % SNAPSHOTS] = { ...s };
        this.nextSnapshot = (handle + 1) % SNAPSHOTS;
        s.engaged = false;
        return [handle, 0];
      }
    }
    return [0, 0];
  }
}
