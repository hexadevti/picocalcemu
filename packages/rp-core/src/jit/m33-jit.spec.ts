/**
 * Differential tests: random Thumb-2 programs run on the Cortex-M33 interpreter and through the
 * M33 JIT must end with identical registers, flags, cycle counts and memory.
 */
import { describe, expect, it } from 'vitest';
import { RP2350 } from '../rp2350.js';
import { M0Jit } from './m0-jit.js';
import { M33Jit } from './m33-jit.js';

const CODE = 0x20000100;
const SCRATCH = 0x20010000;
const STACK = 0x20020000;

function lcg(seed: number) {
  let s = seed >>> 0 || 1;
  return (n: number) => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return n ? s % n : s;
  };
}

function popcount(n: number) {
  let c = 0;
  for (; n; n &= n - 1) c++;
  return c;
}

const DEST = [0, 1, 2, 3, 4, 8, 9, 10, 11, 12];
const SRC = [0, 1, 2, 3, 4, 5, 8, 9, 10, 11, 12];

/** Instruction generators; each returns halfwords. r5 = 8, r6 -> scratch, r7 = loop counter. */
function gens(rand: (n: number) => number, withFp = false) {
  const d = () => DEST[rand(DEST.length)];
  const s = () => SRC[rand(SRC.length)];
  const lo = () => rand(5);
  const slo = () => rand(6);
  const list16 = () => 1 + rand(31);
  const list32 = () => {
    let l = 0;
    while (!l) for (const r of DEST) if (rand(3) === 0) l |= 1 << r;
    return l;
  };
  /** Instructions that are valid both inside and outside IT blocks (no branches). */
  const plain: (() => number[])[] = [
    () => [0x4000 | (rand(16) << 6) | (slo() << 3) | lo()], // ALU register ops
    () => [(rand(2) ? 0x1800 : 0x1a00) | (slo() << 6) | (slo() << 3) | lo()],
    () => [(rand(2) ? 0x1c00 : 0x1e00) | (rand(8) << 6) | (slo() << 3) | lo()],
    () => [[0x2000, 0x2800, 0x3000, 0x3800][rand(4)] | (lo() << 8) | rand(256)],
    () => [[0x0000, 0x0800, 0x1000][rand(3)] | (rand(32) << 6) | (slo() << 3) | lo()],
    () => [[0x6000, 0x6800, 0x7000, 0x7800, 0x8000, 0x8800][rand(6)] | (rand(32) << 6) | (6 << 3) | lo()],
    () => [[0x5000, 0x5200, 0x5400, 0x5600, 0x5800, 0x5a00, 0x5c00, 0x5e00][rand(8)] | (5 << 6) | (6 << 3) | lo()],
    () => [(rand(2) ? 0x9000 : 0x9800) | (lo() << 8) | rand(64)],
    () => {
      const kind = rand(3);
      const rm = rand(2) ? d() : s();
      const rdn = rand(2) ? d() : lo();
      return [[0x4400, 0x4500, 0x4600][kind] | ((rdn & 8) << 4) | (rm << 3) | (rdn & 7)];
    },
    () => [[0xb200, 0xb240, 0xb280, 0xb2c0, 0xba00, 0xba40, 0xbac0][rand(7)] | (slo() << 3) | lo()],
    // ---- 32-bit ----
    () => {
      // data processing, modified immediate (incl. TST/TEQ/CMN/CMP, MOV/MVN)
      const op = [0, 1, 2, 3, 4, 8, 10, 11, 13, 14][rand(10)];
      const S = rand(2);
      const cmp = S && (op === 0 || op === 4 || op === 8 || op === 13) && rand(3) === 0;
      const Rn = (op === 2 || op === 3) && rand(3) === 0 ? 15 : s();
      const imm12 = rand(4096);
      return [
        0xf000 | ((imm12 >>> 11) << 10) | (op << 5) | (S << 4) | Rn,
        (((imm12 >>> 8) & 7) << 12) | ((cmp ? 15 : d()) << 8) | (imm12 & 0xff),
      ];
    },
    () => {
      // data processing, shifted register
      const op = [0, 1, 2, 3, 4, 8, 10, 11, 13, 14][rand(10)];
      const S = rand(2);
      const cmp = S && (op === 0 || op === 4 || op === 8 || op === 13) && rand(3) === 0;
      const Rn = (op === 2 || op === 3) && rand(3) === 0 ? 15 : s();
      const imm5 = rand(4) === 0 ? 0 : rand(32);
      return [
        0xea00 | (op << 5) | (S << 4) | Rn,
        ((imm5 >>> 2) << 12) | ((cmp ? 15 : d()) << 8) | ((imm5 & 3) << 6) | (rand(4) << 4) | s(),
      ];
    },
    () => {
      const imm12 = rand(4096);
      const Rn = rand(4) === 0 ? 15 : s();
      return [(rand(2) ? 0xf200 : 0xf2a0) | ((imm12 >>> 11) << 10) | Rn, (((imm12 >>> 8) & 7) << 12) | (d() << 8) | (imm12 & 0xff)];
    },
    () => {
      const imm16 = rand(65536);
      return [
        (rand(2) ? 0xf240 : 0xf2c0) | ((imm16 >>> 11) & 1) << 10 | (imm16 >>> 12),
        (((imm16 >>> 8) & 7) << 12) | (d() << 8) | (imm16 & 0xff),
      ];
    },
    () => {
      // SBFX / UBFX / BFI / BFC
      const kind = rand(3);
      const lsb = rand(32);
      const width = 1 + rand(32 - lsb);
      const field = kind === 2 ? lsb + width - 1 : width - 1;
      const Rn = kind === 2 && rand(3) === 0 ? 15 : s();
      return [[0xf340, 0xf3c0, 0xf360][kind] | Rn, ((lsb >>> 2) << 12) | (d() << 8) | ((lsb & 3) << 6) | field];
    },
    () => [0xfa00 | (rand(8) << 4) | s(), 0xf000 | (d() << 8) | s()], // shifts by register
    () => {
      // SXTAH..UXTAB (and SXTH etc. with Rn = 15)
      const Rn = rand(2) ? 15 : s();
      return [0xfa00 | (rand(6) << 4) | Rn, 0xf080 | (d() << 8) | (rand(4) << 4) | s()];
    },
    () => {
      const m = s();
      const [o1, o2] = [[9, 8], [9, 9], [9, 10], [9, 11], [11, 8]][rand(5)];
      return [0xfa00 | (o1 << 4) | m, 0xf000 | (d() << 8) | (o2 << 4) | m];
    },
    () => {
      const mls = rand(2);
      const Ra = !mls && rand(3) === 0 ? 15 : s(); // MUL / MLA / MLS
      return [0xfb00 | s(), (Ra << 12) | (d() << 8) | (mls << 4) | s()];
    },
    () => {
      const lo = d();
      let hi = d();
      if (hi === lo) hi = lo === 0 ? 1 : 0;
      const op = [0x80, 0xa0, 0xc0, 0xe0][rand(4)];
      return [0xfb00 | op | s(), (lo << 12) | (hi << 8) | s()];
    },
    () => [(rand(2) ? 0xfb90 : 0xfbb0) | s(), 0xf0f0 | (d() << 8) | s()], // SDIV / UDIV
    () => {
      // LDR/STR.W [r6, #imm12] / [r6, r5, LSL #n] / [r6, #-imm8]
      const size = rand(3);
      const L = rand(2);
      const S = L && size < 2 ? rand(2) : 0;
      const hw1 = 0xf800 | (S << 8) | (size << 5) | (L << 4) | 6;
      switch (rand(3)) {
        case 0:
          return [hw1 | 0x80, (d() << 12) | rand(0x400)];
        case 1:
          return [hw1, (d() << 12) | (rand(4) << 4) | 5];
        default:
          return [hw1, (d() << 12) | 0xc00 | rand(256)];
      }
    },
    () => {
      // pre/post-indexed with writeback, then r6 is restored
      const size = rand(3);
      const L = rand(2);
      const imm = rand(64) * 4;
      const P = rand(2);
      const U = rand(2);
      return [
        0xf800 | (size << 5) | (L << 4) | 6,
        (d() << 12) | 0x900 | (P << 10) | (U << 9) | imm,
        U ? 0xf2a6 : 0xf206, // SUBW / ADDW r6, r6, #imm
        0x0600 | imm,
      ];
    },
    () => {
      // LDRD / STRD [r6, #+-imm]
      const t = d();
      let t2 = d();
      if (t2 === t) t2 = t === 0 ? 1 : 0;
      return [0xe940 | (rand(2) << 7) | (rand(2) << 4) | 6, (t << 12) | (t2 << 8) | rand(64)];
    },
    () => {
      // STM/LDM IA/DB r6(!), then r6 is restored
      const list = list32();
      const db = rand(2);
      const W = rand(2);
      const out = [(db ? 0xe900 : 0xe880) | (W << 5) | (rand(2) << 4) | 6, list];
      if (W) out.push(db ? 0xf206 : 0xf2a6, 0x0000 | (4 * popcount(list)));
      return out;
    },
    () => [0x4800 | (lo() << 8) | rand(16)], // LDR literal
    () => [0xbf00],
  ];
  /** Instructions the JIT leaves to the interpreter. */
  const interp: (() => number[])[] = [
    () => [0xfa80 | s(), 0xf080 | (d() << 8) | s()], // QADD
    () => [0xf300 | s(), (d() << 8) | rand(32)], // SSAT
    () => [0xfa80 | s(), 0xf040 | (d() << 8) | s()], // UADD8 (sets GE)
    () => [0xf3ef, 0x8000 | (d() << 8)], // MRS Rd, APSR (reads flags)
    () => [0xf380 | s(), 0x8800], // MSR APSR_nzcvq, Rn (writes flags)
  ];
  /** FP instructions (single instructions, so they may sit in IT blocks). */
  const sreg = () => rand(32);
  /** Vd/Vn/Vm fields of an S register: [4-bit field, extra bit]. */
  const sv = (r: number) => [r >>> 1, r & 1];
  const dp3 = (hw1: number, op: number) => {
    const [vd, D] = sv(sreg());
    const [vn, N] = sv(sreg());
    const [vm, M] = sv(sreg());
    return [hw1 | (D << 6) | vn, 0x0a00 | (vd << 12) | (N << 7) | (op << 6) | (M << 5) | vm];
  };
  const dp2 = (opc2: number, top: number) => {
    const [vd, D] = sv(sreg());
    const [vm, M] = sv(opc2 === 5 ? 0 : sreg());
    return [0xeeb0 | (D << 6) | opc2, 0x0a40 | (vd << 12) | (top << 7) | (M << 5) | vm];
  };
  const fp: (() => number[])[] = [
    () => dp3(0xee30, rand(2)), // VADD / VSUB
    () => dp3(0xee30, rand(2)),
    () => dp3(0xee20, rand(2)), // VMUL / VNMUL
    () => dp3(0xee20, 0),
    () => dp3(0xee80, 0), // VDIV
    () => dp3([0xee00, 0xee10, 0xeea0, 0xee90][rand(4)], rand(2)), // VMLA.. / VFMA..
    () => dp2([0, 0, 1, 1, 4, 5, 8, 12, 13, 6, 7, 2, 3][rand(13)], rand(2)),
    () => dp2(rand(2) ? 4 : 5, rand(2)), // VCMP{E}
    () => dp2(8, rand(2)), // VCVT.F32.{U32,S32}
    () => dp2(12 + rand(2), 1), // VCVT.{U32,S32}.F32
    () => {
      // VMOV immediate
      const [vd, D] = sv(sreg());
      const imm = rand(256);
      return [0xeeb0 | (D << 6) | (imm >>> 4), 0x0a00 | (vd << 12) | (imm & 0xf)];
    },
    () => {
      // VSEL / VMAXNM / VMINNM / VRINT{A,N,P,M} / VCVT{A,N,P,M}
      const [vd, D] = sv(sreg());
      const [vn, N] = sv(sreg());
      const [vm, M] = sv(sreg());
      switch (rand(4)) {
        case 0:
          return [0xfe00 | (rand(4) << 4) | (D << 6) | vn, 0x0a00 | (vd << 12) | (N << 7) | (M << 5) | vm];
        case 1:
          return [0xfe80 | (D << 6) | vn, 0x0a00 | (vd << 12) | (N << 7) | (rand(2) << 6) | (M << 5) | vm];
        case 2:
          return [0xfeb8 | (D << 6) | rand(4), 0x0a40 | (vd << 12) | (M << 5) | vm];
        default:
          return [0xfebc | (D << 6) | rand(4), 0x0a40 | (vd << 12) | (rand(2) << 7) | (M << 5) | vm];
      }
    },
    () => {
      // VMOV Sn <-> Rt
      const L = rand(2);
      const [vn, N] = sv(sreg());
      return [0xee00 | (L << 4) | vn, 0x0a10 | ((L ? d() : s()) << 12) | (N << 7)];
    },
    () => {
      // VMOV Dd[x] <-> Rt
      const L = rand(2);
      return [0xee00 | (rand(2) << 5) | (L << 4) | rand(16), 0x0b10 | ((L ? d() : s()) << 12)];
    },
    () => {
      // VMOV Rt, Rt2 <-> Sm, Sm+1 / Dm
      const L = rand(2);
      const t = L ? d() : s();
      let t2 = L ? d() : s();
      if (L && t2 === t) t2 = t === 0 ? 1 : 0;
      const dbl = rand(2);
      const [vm, M] = sv(rand(dbl ? 32 : 31));
      return [0xec40 | (L << 4) | t2, (dbl ? 0x0b10 : 0x0a10) | (t << 12) | (M << 5) | vm];
    },
    () => {
      // VMRS APSR_nzcv / Rt, FPSCR / VMSR FPSCR, Rt
      const k = rand(3);
      if (k === 0) return [0xeef1, 0xfa10];
      return k === 1 ? [0xeef1, 0x0a10 | (d() << 12)] : [0xeee1, 0x0a10 | (s() << 12)];
    },
    () => {
      // VLDR / VSTR [r6, #+-imm] (single or double), or a literal
      const dbl = rand(2);
      const [vd, D] = dbl ? [rand(16), 0] : sv(sreg());
      const L = rand(2);
      const lit = L && rand(4) === 0;
      return [0xed00 | (rand(2) << 7) | (D << 6) | (L << 4) | (lit ? 15 : 6), (dbl ? 0x0b00 : 0x0a00) | (vd << 12) | rand(64)];
    },
    () => {
      // VLDM / VSTM r6 (IA, no writeback)
      const first = rand(32);
      const n = 1 + rand(32 - first);
      const [vd, D] = sv(first);
      return [0xec80 | (D << 6) | (rand(2) << 4) | 6, 0x0a00 | (vd << 12) | n];
    },
  ];
  /** FP sequences of several instructions (not for IT blocks). */
  const fpSeq: (() => number[])[] = [
    () => {
      // VPUSH {list}; ...; VPOP {list}
      const first = rand(32);
      const n = 1 + rand(Math.min(8, 32 - first));
      const [vd, D] = sv(first);
      return [0xed2d | (D << 6), 0x0a00 | (vd << 12) | n, ...fp[rand(4)](), 0xecbd | (D << 6), 0x0a00 | (vd << 12) | n];
    },
    () => [...fp[rand(fp.length)](), ...fp[rand(fp.length)](), ...fp[rand(fp.length)]()],
    // VCMP{E}; VMRS APSR_nzcv; an IT block on the result
    () => [...dp2(rand(2) ? 4 : 5, rand(2)), 0xeef1, 0xfa10, ...itBlock()],
  ];
  if (withFp) plain.push(...fp, ...fp);
  const pick = (gs: (() => number[])[]) => gs[rand(gs.length)]();
  /** An IT block with 1-4 instructions; maybe one the JIT interprets, maybe a skip branch. */
  const itBlock = (): number[] => {
    const firstcond = rand(14);
    const count = 1 + rand(4);
    const body: number[][] = [];
    let mask = 0;
    const bits: number[] = [];
    for (let i = 1; i < count; i++) bits.push(rand(2));
    // mask: bits for instructions 2..count (1 = same as firstcond's low bit), then a stop bit
    for (let i = 0; i < count - 1; i++) {
      const same = bits[i];
      const bit = same ? firstcond & 1 : (firstcond & 1) ^ 1;
      mask |= bit << (3 - i);
    }
    mask |= 1 << (4 - count);
    const kind = rand(4);
    for (let i = 0; i < count; i++) {
      if (i === count - 1 && kind === 0) {
        body.push([0xe000]); // B to the next instruction + 2: skips one NOP
      } else if (kind === 1 && i === 0) {
        body.push(pick(interp));
      } else {
        body.push(pick(plain));
      }
    }
    const out = [0xbf00 | (firstcond << 4) | mask, ...body.flat()];
    if (kind === 0) out.push(0xbf00);
    return out;
  };
  return { plain, interp, itBlock, pick, fpSeq };
}

function randomBody(rand: (n: number) => number, length: number, withFp = false) {
  const { plain, interp, itBlock, pick, fpSeq } = gens(rand, withFp);
  const out: number[] = [];
  while (out.length < length) {
    const r = rand(20);
    if (withFp && r < 3) out.push(...pick(fpSeq));
    else if (r < 13) out.push(...pick(plain));
    else if (r < 15) out.push(...itBlock());
    else if (r === 15) out.push(...pick(interp));
    else if (r === 16) {
      // conditional skip of the next (16-bit) instruction: Bcond / B<c>.W / CBZ / CBNZ
      const k = rand(3);
      if (k === 0) out.push(0xd000 | (rand(14) << 8));
      else if (k === 1) out.push(0xf000 | (rand(14) << 6), 0x8001, 0xbf00);
      else out.push((rand(2) ? 0xb100 : 0xb900) | lo(rand));
      out.push(0x4000 | (rand(16) << 6) | (rand(6) << 3) | rand(5));
    } else if (r === 17) {
      const list = 1 + rand(31);
      const lr = rand(2);
      out.push(0xb400 | list | (lr << 8), 0xbc00 | list);
      if (lr) out.push(0xb001);
    } else if (r === 18) {
      const n = 1 + rand(16);
      out.push(0xb080 | n, 0xb000 | n);
    } else {
      const list = 1 + rand(31);
      out.push((rand(2) ? 0xc000 : 0xc800) | (6 << 8) | list, 0x3e00 | (4 * popcount(list)));
    }
  }
  return out;
}

function lo(rand: (n: number) => number) {
  return rand(5);
}

/** body; SUBS r7, #1; BNE.W start; B next; NOP; NOP; next: BKPT */
function program(body: number[]) {
  const code = [...body, 0x3f01];
  const at = CODE + code.length * 2;
  const off = CODE - (at + 4);
  const imm = off >> 1;
  const S = (imm >>> 19) & 1;
  code.push(
    0xf000 | (S << 10) | (1 << 6) | ((imm >>> 11) & 0x3f),
    0x8000 | (((imm >>> 18) & 1) << 13) | (((imm >>> 17) & 1) << 11) | (imm & 0x7ff),
  );
  code.push(0xe001, 0xbf00, 0xbf00);
  const end = CODE + code.length * 2;
  code.push(0xbe00);
  return { code, end };
}

function setup(seed: number, code: number[], iterations: number, withJit: boolean) {
  const rp = new RP2350();
  const jit = withJit ? new M33Jit(rp) : null;
  const rand = lcg(seed * 7919);
  for (let i = 0; i < 0x2000; i++) rp.sram[SCRATCH - 0x20000000 + i] = rand(256);
  for (let i = 0; i < 0x400; i++) rp.sram[STACK - 0x20000000 - 0x200 + i] = rand(256);
  code.forEach((op, i) => {
    rp.sram[CODE - 0x20000000 + i * 2] = op & 0xff;
    rp.sram[CODE - 0x20000000 + i * 2 + 1] = op >> 8;
  });
  const core = rp.core0;
  for (let i = 0; i < 13; i++) core.registers[i] = rand(0);
  core.registers[5] = 8;
  core.registers[6] = SCRATCH + 0x100;
  core.registers[7] = iterations;
  core.SP = STACK - 0x100;
  core.registers[14] = 0x12345679;
  core.PC = CODE;
  core.N = !!rand(2);
  core.Z = !!rand(2);
  core.C = !!rand(2);
  core.V = !!rand(2);
  const special = [
    0, 0x80000000, 0x3f800000, 0xbf800000, 0x7f800000, 0xff800000, 0x7fc00000, 0xffc00123, 0x7f800001,
    0xff812345, 0x00000001, 0x807fffff, 0x00800000, 0x80800001, 0x7f7fffff, 0xff7ffffe, 0x4b000000,
    0x4f000000, 0xcf000000, 0x4f800000, 0x3f000000, 0xbfc00000, 0x40200000, 0x5f000000, 0x0c000000,
  ];
  for (let i = 0; i < 32; i++) {
    core.s[i] = rand(2)
      ? special[rand(special.length)]
      : ((rand(2) << 31) | ((rand(3) ? 90 + rand(70) : rand(256)) << 23) | rand(0x800000)) >>> 0;
  }
  // The FP context starts with FPDSCR: sometimes a directed rounding mode, flush-to-zero, default NaN.
  core.FPDSCR = rand(2) ? 0 : (rand(16) << 22) >>> 0;
  core.cycles = 0;
  return { rp, core, jit };
}

function state(rp: RP2350) {
  const c = rp.core0;
  return {
    regs: Array.from(c.registers),
    flags: [c.N, c.Z, c.C, c.V],
    s: Array.from(c.s),
    fpscr: c.FPSCR >>> 0,
    fpca: c.FPCA,
    cycles: c.cycles,
    it: c.itstate,
  };
}

function run(seed: number, code: number[], end: number, iterations: number, limit: (() => number) | null) {
  const s = setup(seed, code, iterations, limit !== null);
  let guard = 0;
  while (s.core.PC !== end && guard++ < 1e6) {
    if (s.jit) s.jit.step(s.core, limit!());
    else s.core.executeInstruction();
  }
  expect(s.core.PC).toBe(end);
  return s;
}

function compare(seed: number, code: number[], end: number, iterations: number, limit: () => number) {
  const ref = run(seed, code, end, iterations, null);
  const dut = run(seed, code, end, iterations, limit);
  expect(dut.jit!.compiled).toBeGreaterThan(0);
  expect(state(dut.rp)).toEqual(state(ref.rp));
  expect(Buffer.compare(Buffer.from(dut.rp.sram), Buffer.from(ref.rp.sram))).toBe(0);
}

function runPair(seed: number, bodyLength: number, iterations: number, limit: () => number, withFp = false) {
  const rand = lcg(seed);
  const { code, end } = program(randomBody(rand, bodyLength, withFp));
  try {
    compare(seed, code, end, iterations, limit);
  } catch (e) {
    const hex = code.map((h) => h.toString(16).padStart(4, '0')).join(' ');
    throw new Error(`seed ${seed}: ${(e as Error).message}\ncode: ${hex}`);
  }
}

describe('M33Jit', { timeout: 120_000 }, () => {
  it('matches the interpreter on random loops', () => {
    for (let seed = 1; seed <= 200; seed++) runPair(seed, 4 + (seed % 40), 50, () => 1000);
  });

  it('matches the interpreter with small, varying cycle budgets', () => {
    const r = lcg(99);
    for (let seed = 300; seed <= 380; seed++) runPair(seed, 6 + (seed % 24), 60, () => 1 + r(40));
  });

  it('matches the interpreter on random FP code', () => {
    for (let seed = 1000; seed <= 1400; seed++) runPair(seed, 6 + (seed % 40), 30, () => 1000, true);
  });

  it('matches the interpreter on random FP code with small cycle budgets', () => {
    const r = lcg(7);
    for (let seed = 2000; seed <= 2080; seed++) runPair(seed, 6 + (seed % 30), 30, () => 1 + r(30), true);
  });

  it('matches the interpreter on FP edge cases, one instruction at a time', () => {
    // s2 = op(s0, s1) (VCMP: s0 vs s1; conversions: of s1), each followed by BKPT.
    const ops = [
      [0xee30, 0x1a20], // VADD.F32 s2, s0, s1
      [0xee30, 0x1a60], // VSUB
      [0xee20, 0x1a20], // VMUL
      [0xee20, 0x1a60], // VNMUL
      [0xee80, 0x1a20], // VDIV
      [0xeea0, 0x1a20], // VFMA
      [0xee00, 0x1a20], // VMLA
      [0xeeb4, 0x0a60], // VCMP s0, s1
      [0xeeb4, 0x0ae0], // VCMPE s0, s1
      [0xeeb5, 0x0a40], // VCMP s0, #0
      [0xeeb8, 0x1ae0], // VCVT.F32.S32 s2, s1
      [0xeeb8, 0x1a60], // VCVT.F32.U32 s2, s1
      [0xeebd, 0x1ae0], // VCVT.S32.F32 s2, s1
      [0xeebc, 0x1ae0], // VCVT.U32.F32 s2, s1
      [0xeeb1, 0x1ac0], // VSQRT s2, s0
    ];
    const pool = [
      0, 0x80000000, 0x3f800000, 0xbf800000, 0x3f800001, 0x3fffffff, 0x7f800000, 0xff800000, 0x7fc00000,
      0x7f800001, 0x00000001, 0x807fffff, 0x00800000, 0x00800001, 0x00ffffff, 0x01000001, 0x1c800001,
      0x9c800003, 0x20000001, 0x5f800001, 0x7f000001, 0x7f7fffff, 0xff7fffff, 0x4b000001, 0x4f000000,
      0xcf000000, 0x4f800000, 0xcf000001, 0x3f000000, 0xbf400000, 0x4effffff, 0x34000000, 0x33800000,
      0x0c000000, 0x1f800000, 0x40490fdb,
    ];
    const r = lcg(5);
    for (let i = 0; i < 14; i++) pool.push(((r(2) << 31) | (r(256) << 23) | r(0x800000)) >>> 0);
    const hot = M0Jit.hot;
    M0Jit.hot = 1;
    try {
      const make = () => {
        const rp = new RP2350();
        ops.forEach(([h1, h2], i) => {
          const at = CODE - 0x20000000 + 8 * i;
          for (const [k, h] of [h1, h2, 0xbe00].entries()) {
            rp.sram[at + 2 * k] = h & 0xff;
            rp.sram[at + 2 * k + 1] = h >> 8;
          }
        });
        return rp;
      };
      const ref = make();
      const dut = make();
      const jit = new M33Jit(dut);
      for (const fpscr of [0, 0x00400000, 0x00800000, 0x00c00000, 0x01000000, 0x02000000, 0x10000010]) {
        for (let i = 0; i < ops.length; i++) {
          for (const a of pool) {
            for (const b of pool) {
              const results = [ref, dut].map((rp) => {
                const c = rp.core0;
                c.s[0] = a;
                c.s[1] = b;
                c.s[2] = 0x12345678;
                c.FPSCR = fpscr;
                c.FPCA = true;
                c.cycles = 0;
                c.PC = CODE + 8 * i;
                if (rp === dut) jit.step(c, 1);
                else c.executeInstruction();
                return [c.PC, c.s[2], c.FPSCR >>> 0, c.cycles];
              });
              if (results[0].join() !== results[1].join()) {
                const h = (n: number) => n.toString(16);
                throw new Error(
                  `op ${ops[i].map(h)} fpscr ${h(fpscr)} a ${h(a)} b ${h(b)}: ` +
                    `interpreter ${results[0].map(h)} jit ${results[1].map(h)}`,
                );
              }
            }
          }
        }
      }
      expect(jit.compiled).toBe(ops.length);
    } finally {
      M0Jit.hot = hot;
    }
  });

  it('splits long bodies into several blocks', () => {
    for (let seed = 500; seed <= 510; seed++) runPair(seed, 120, 30, () => 500);
  });

  it('handles calls, LDM/POP returns and table branches', () => {
    const bl = (from: number, to: number) => {
      const off = (to - (from + 4)) >> 1;
      const s = (off >> 23) & 1;
      const j1 = ((off >> 22) & 1) ^ 1 ^ s;
      const j2 = ((off >> 21) & 1) ^ 1 ^ s;
      return [0xf000 | (s << 10) | ((off >> 11) & 0x3ff), 0xd000 | (j1 << 13) | (j2 << 11) | (off & 0x7ff)];
    };
    const F = CODE + 0x40;
    const G = CODE + 0x80;
    const T = CODE + 0xc0;
    const code: number[] = [];
    const put = (at: number, ws: number[]) => ws.forEach((w, i) => (code[(at - CODE) / 2 + i] = w));
    // main: BL f; BL t; SUBS r7, #1; BNE main; B next; NOP; NOP; next: BKPT
    put(CODE, [...bl(CODE, F), ...bl(CODE + 4, T), 0x3f01, 0xd1f9, 0xe001, 0xbf00, 0xbf00, 0xbe00]);
    // f: PUSH.W {r4, r8, lr}; BL g; ADD r0, r0, r7; CMP r7, #10; IT EQ; POPEQ {r4, pc}...
    put(F, [
      0xe92d, 0x4110, // PUSH.W {r4, r8, lr}
      ...bl(F + 4, G),
      0xeb00, 0x0007, // ADD.W r0, r0, r7
      0x2f0a, // CMP r7, #10
      0xbf08, // IT EQ
      0xe8bd, 0x8110, // LDMIAEQ.W sp!, {r4, r8, pc}
      0x3001, // ADDS r0, #1
      0xe8bd, 0x8110, // LDMIA.W sp!, {r4, r8, pc}
    ]);
    // g: MUL r1, r0, r7; CMP r7, #20; ITE LT; MOVLT r2, #1; MOVGE r2, #2; BX LR
    put(G, [0xfb00, 0xf107, 0x2f14, 0xbfb4, 0x2201, 0x2202, 0x4770]);
    // t: AND r3, r7, #3; TBB [pc, r3]; table; cases add to r9, then BX LR
    put(T, [
      0xf007, 0x0303, // AND.W r3, r7, #3
      0xe8df, 0xf003, // TBB [pc, r3]
      0x0502, 0x0b08, // table: 2, 5, 8, 11 halfwords from T+8
      0xf109, 0x0901, // case 0 (T+12): ADD.W r9, r9, #1; BX LR
      0x4770,
      0xf109, 0x0902, // case 1 (T+18)
      0x4770,
      0xf109, 0x0903,
      0x4770,
      0xf109, 0x0904,
      0x4770,
    ]);
    for (let i = 0; i < code.length; i++) code[i] ??= 0xbf00;
    const end = CODE + 18;
    for (const limit of [1000, 23, 7]) compare(3, code, end, 40, () => limit);
  });

  it('follows linker veneers (LDR PC, [PC, #imm]) and chains blocks', () => {
    const bl = (from: number, to: number) => {
      const off = (to - (from + 4)) >> 1;
      const s = (off >> 23) & 1;
      const j1 = ((off >> 22) & 1) ^ 1 ^ s;
      const j2 = ((off >> 21) & 1) ^ 1 ^ s;
      return [0xf000 | (s << 10) | ((off >> 11) & 0x3ff), 0xd000 | (j1 << 13) | (j2 << 11) | (off & 0x7ff)];
    };
    const V = CODE + 0x40; // veneer: LDR.W pc, [pc, #0]; .word F | 1
    const W = CODE + 0x50; // .word G | 1 at W - 4; veneer: LDR.W pc, [pc, #-8] (U = 0)
    const F = CODE + 0x80;
    const G = CODE + 0xa0;
    const code: number[] = [];
    const put = (at: number, ws: number[]) => ws.forEach((w, i) => (code[(at - CODE) / 2 + i] = w));
    // main: BL V; BL W; SUBS r7, #1; BNE main; B next; NOP; NOP; next: BKPT
    put(CODE, [...bl(CODE, V), ...bl(CODE + 4, W), 0x3f01, 0xd1f9, 0xe001, 0xbf00, 0xbf00, 0xbe00]);
    put(V, [0xf8df, 0xf000, (F | 1) & 0xffff, (F | 1) >>> 16]);
    put(W, [0xf85f, 0xf008]);
    put(W - 4, [(G | 1) & 0xffff, (G | 1) >>> 16]);
    // f: ADD.W r9, r9, #1; BX LR    g: ADD.W r10, r10, r7; BX LR
    put(F, [0xf109, 0x0901, 0x4770]);
    put(G, [0xeb0a, 0x0a07, 0x4770]);
    for (let i = 0; i < code.length; i++) code[i] ??= 0xbf00;
    const end = CODE + 18;
    for (const limit of [1000, 23, 7]) compare(4, code, end, 60, () => limit);
  });

  it('matches the interpreter on exclusives and load-acquire/store-release', () => {
    const body = [
      0xe856, 0x0f01, // LDREX r0, [r6, #4]
      0x3001, //         ADDS r0, #1
      0xe846, 0x0101, // STREX r1, r0, [r6, #4]   (succeeds)
      0xeb09, 0x0901, // ADD.W r9, r9, r1
      0xe846, 0x0202, // STREX r2, r0, [r6, #8]   (fails: monitor already cleared)
      0xeb09, 0x0902, // ADD.W r9, r9, r2
      0xe8d6, 0x3fcf, // LDAEXB r3, [r6]
      0x3301, //         ADDS r3, #1
      0xe8c6, 0x3fc4, // STLEXB r4, r3, [r6]
      0xeb09, 0x0904, // ADD.W r9, r9, r4
      0xe8d6, 0x3f5f, // LDREXH r3, [r6]
      0x3303, //         ADDS r3, #3
      0xe8c6, 0x3f54, // STREXH r4, r3, [r6]
      0xeb09, 0x0904, // ADD.W r9, r9, r4
      0xe8d6, 0x3f8f, // LDAB r3, [r6]
      0x3301, //         ADDS r3, #1
      0xe8c6, 0x3f8f, // STLB r3, [r6]
      0xe8d6, 0x3faf, // LDA r3, [r6]
      0x3305, //         ADDS r3, #5
      0xe8c6, 0x3faf, // STL r3, [r6]
      0xe8d6, 0x3fdf, // LDAEXH r3, [r6]
      0xe8c6, 0x3fd4, // STLEXH r4, r3, [r6]
      0xe8d6, 0x3fef, // LDAEX r3, [r6]
      0xe8c6, 0x5fe4, // STLEX r4, r5, [r6]
      0xeb09, 0x0904, // ADD.W r9, r9, r4
      0x3f01, //         SUBS r7, #1
    ];
    const back = -(body.length + 2);
    const code = [...body, 0xd100 | (back & 0xff), 0xbe00]; // BNE loop; BKPT
    const end = CODE + (code.length - 1) * 2;
    for (const limit of [1000, 13, 5]) compare(5, code, end, 40, () => limit);
  });

  it('matches the interpreter on LDR PC jump tables', () => {
    const t = (off: number) => [(CODE + off + 1) & 0xffff, (CODE + off + 1) >>> 16];
    const code = [
      0x2303, //         loop: MOVS r3, #3
      0x403b, //         ANDS r3, r7
      0xa201, //         ADR r2, table
      0xf852, 0xf023, // LDR.W pc, [r2, r3, LSL #2]
      0xbf00, //         NOP
      ...t(32), ...t(36), ...t(40), ...t(44), ...t(50), // table
      0x3001, 0xe006, // ADDS r0, #1; B tail
      0x3002, 0xe004, // ADDS r0, #2; B tail
      0x3003, 0xe002, // ADDS r0, #3; B tail
      0x3101, //         ADDS r1, #1
      0xf8d2, 0xf010, // LDR.W pc, [r2, #16]   (tail)
      0x3f01, //         tail: SUBS r7, #1
      0xd1e4, //         BNE loop
      0xbe00, //         BKPT
    ];
    const end = CODE + (code.length - 1) * 2;
    for (const limit of [1000, 13, 5]) compare(5, code, end, 40, () => limit);
  });

  it('recompiles a veneer after its literal changes', () => {
    const rp = new RP2350();
    const jit = new M33Jit(rp);
    const core = rp.core0;
    const ret = 0x20000200;
    const F = CODE + 0x40;
    const G = CODE + 0x60;
    rp.writeUint16(ret, 0xbe00);
    rp.writeUint16(CODE, 0xf8df); // LDR.W pc, [pc, #0]
    rp.writeUint16(CODE + 2, 0xf000);
    rp.writeUint32(CODE + 4, F | 1);
    rp.writeUint32(F, 0x0001f240); // MOVW r0, #1
    rp.writeUint16(F + 4, 0x4770);
    rp.writeUint32(G, 0x0002f240); // MOVW r0, #2
    rp.writeUint16(G + 4, 0x4770);
    const call = () => {
      core.PC = CODE;
      core.registers[14] = ret | 1;
      while (core.PC !== ret) jit.step(core, 100);
      return core.registers[0];
    };
    for (let i = 0; i < 40; i++) expect(call()).toBe(1);
    rp.writeUint32(CODE + 4, G | 1);
    for (let i = 0; i < 40; i++) expect(call()).toBe(2);
  });

  it('recompiles SRAM code after a store into it', () => {
    const rp = new RP2350();
    const jit = new M33Jit(rp);
    const core = rp.core0;
    const ret = 0x20000200;
    rp.writeUint16(ret, 0xbe00);
    // MOVW r0, #1; BX LR
    rp.writeUint16(CODE, 0xf240);
    rp.writeUint16(CODE + 2, 0x0001);
    rp.writeUint16(CODE + 4, 0x4770);
    const call = () => {
      core.PC = CODE;
      core.registers[14] = ret | 1;
      while (core.PC !== ret) jit.step(core, 100);
      return core.registers[0];
    };
    for (let i = 0; i < 40; i++) expect(call()).toBe(1);
    rp.writeUint32(CODE, 0x0002f240); // MOVW r0, #2
    expect(call()).toBe(2);
    for (let i = 0; i < 40; i++) expect(call()).toBe(2);
    expect(jit.compiled).toBe(2);
  });

  it('runs an interpreted instruction that branches mid-block', () => {
    // LDR.W pc, [r6] (interpreted: Rt = 15) jumps to the BKPT
    const end = CODE + 0x20;
    const code = [0x3001, 0xf8d6, 0xf000, 0x3001];
    for (let i = code.length; i < 0x10; i++) code.push(0xbf00);
    code.push(0xbe00);
    const s = setup(1, code, 1, true);
    s.rp.writeUint32(SCRATCH + 0x100, end | 1);
    for (let i = 0; i < 40 && s.core.PC !== end; i++) s.jit!.step(s.core, 100);
    expect(s.core.PC).toBe(end);
  });
});
