/**
 * Differential tests: random Thumb programs run on the interpreter and through the JIT must end
 * with identical registers, flags, cycle counts and memory.
 */
import { describe, expect, it } from 'vitest';
import { RP2040 } from '../rp2040.js';
import { M0Jit } from './m0-jit.js';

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

/**
 * A random loop body. Destinations are r0-r4 and r8-r12; r5 holds a small offset, r6 points at
 * scratch memory, r7 counts iterations, so the loop always terminates and stays in bounds.
 */
function randomBody(rand: (n: number) => number, length: number): number[] {
  const out: number[] = [];
  const lo = () => rand(5); // r0-r4
  const src = () => rand(6); // r0-r5
  const hi = () => 8 + rand(5); // r8-r12
  while (out.length < length) {
    switch (rand(24)) {
      case 0:
      case 1:
      case 2: // ALU register ops (AND...MVN)
        out.push(0x4000 | (rand(16) << 6) | (src() << 3) | lo());
        break;
      case 3:
        out.push((rand(2) ? 0x1800 : 0x1a00) | (src() << 6) | (src() << 3) | lo());
        break;
      case 4:
        out.push((rand(2) ? 0x1c00 : 0x1e00) | (rand(8) << 6) | (src() << 3) | lo());
        break;
      case 5:
        out.push([0x2000, 0x2800, 0x3000, 0x3800][rand(4)] | (lo() << 8) | rand(256));
        break;
      case 6:
      case 7: // LSL/LSR/ASR immediate
        out.push([0x0000, 0x0800, 0x1000][rand(3)] | (rand(32) << 6) | (src() << 3) | lo());
        break;
      case 8: {
        // ADD/CMP/MOV with high registers (PC as a source too)
        const kind = rand(3);
        const rm = rand(4) === 0 ? 15 : rand(2) ? hi() : src();
        const rdn = kind === 1 ? (rand(2) ? hi() : src()) : rand(2) ? hi() : lo();
        if (kind === 1 && rm === 15) break;
        out.push([0x4400, 0x4500, 0x4600][kind] | ((rdn & 8) << 4) | (rm << 3) | (rdn & 7));
        break;
      }
      case 9: // STR/LDR/STRB/LDRB/STRH/LDRH [r6, #imm]
        out.push([0x6000, 0x6800, 0x7000, 0x7800, 0x8000, 0x8800][rand(6)] | (rand(32) << 6) | (6 << 3) | lo());
        break;
      case 10: // register-offset loads/stores [r6, r5]
        out.push(
          [0x5000, 0x5200, 0x5400, 0x5600, 0x5800, 0x5a00, 0x5c00, 0x5e00][rand(8)] | (5 << 6) | (6 << 3) | lo(),
        );
        break;
      case 11: // SP-relative
        out.push((rand(2) ? 0x9000 : 0x9800) | (lo() << 8) | rand(64));
        break;
      case 12: {
        const list = 1 + rand(31); // r0-r4
        const lr = rand(2);
        out.push(0xb400 | list | (lr << 8), 0xbc00 | list);
        if (lr) out.push(0xb001); // ADD SP, #4: discard the pushed LR
        break;
      }
      case 13: {
        const n = 1 + rand(16);
        out.push(0xb080 | n, 0xb000 | n); // SUB SP / ADD SP
        break;
      }
      case 14:
        out.push((rand(2) ? 0xa800 : 0xa000) | (lo() << 8) | rand(256)); // ADD Rd, SP / ADR
        break;
      case 15:
        out.push([0xb200, 0xb240, 0xb280, 0xb2c0, 0xba00, 0xba40, 0xbac0][rand(7)] | (src() << 3) | lo());
        break;
      case 16: {
        // STMIA/LDMIA r6!, then rewind r6
        const list = (1 + rand(31)) & 0x1f;
        out.push((rand(2) ? 0xc000 : 0xc800) | (6 << 8) | list, 0x3e00 | (4 * popcount(list)));
        break;
      }
      case 17: // conditional skip of the next instruction (new block boundary)
        out.push(0xd000 | (rand(14) << 8), 0x4000 | (rand(16) << 6) | (src() << 3) | lo());
        break;
      case 18:
        out.push(0x4800 | (lo() << 8) | rand(16)); // LDR literal
        break;
      case 19:
        out.push(0xbf00); // NOP
        break;
      case 20: // shifts by register (amounts from r5 = 8, or random values)
      case 21:
        out.push(0x4000 | ([2, 3, 4, 7][rand(4)] << 6) | (src() << 3) | lo());
        break;
      case 22: // ADCS / SBCS
        out.push(0x4000 | ((5 + rand(2)) << 6) | (src() << 3) | lo());
        break;
      case 23: // DMB
        out.push(0xf3bf, 0x8f5f);
        break;
    }
  }
  return out;
}

function popcount(n: number) {
  let c = 0;
  for (; n; n &= n - 1) c++;
  return c;
}

/** body; SUBS r7, #1; BNE start; B next; NOP; NOP; next: */
function program(body: number[]) {
  const code = [...body, 0x3f01];
  const bnePc = CODE + code.length * 2;
  const off = (CODE - (bnePc + 4)) / 2;
  code.push(0xd100 | (off & 0xff), 0xe001, 0xbf00, 0xbf00); // BNE start; B next (over two NOPs)
  const end = CODE + code.length * 2;
  code.push(0xbe00); // next: BKPT, which the JIT leaves to the interpreter: traces stop here
  return { code, end };
}

function setup(seed: number, code: number[], iterations: number, withJit: boolean) {
  const rp = new RP2040();
  const jit = withJit ? new M0Jit(rp) : null;
  const rand = lcg(seed * 7919);
  for (let i = 0; i < 0x2000; i++) rp.sram[SCRATCH - 0x20000000 + i] = rand(256);
  for (let i = 0; i < 0x400; i++) rp.sram[STACK - 0x20000000 - 0x200 + i] = rand(256);
  code.forEach((op, i) => {
    rp.sram[CODE - 0x20000000 + i * 2] = op & 0xff;
    rp.sram[CODE - 0x20000000 + i * 2 + 1] = op >> 8;
  });
  const core = rp.core;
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
  core.cycles = 0;
  return { rp, core, jit };
}

function state(rp: RP2040) {
  const c = rp.core;
  return {
    regs: Array.from(c.registers),
    flags: [c.N, c.Z, c.C, c.V],
    cycles: c.cycles,
  };
}

function runPair(seed: number, bodyLength: number, iterations: number, limit: () => number) {
  const rand = lcg(seed);
  const { code, end } = program(randomBody(rand, bodyLength));
  const ref = setup(seed, code, iterations, false);
  let guard = 0;
  while (ref.core.PC !== end && guard++ < 1e6) ref.core.executeInstruction();
  const dut = setup(seed, code, iterations, true);
  guard = 0;
  while (dut.core.PC !== end && guard++ < 1e6) dut.jit!.step(dut.core, limit());
  expect(dut.jit!.compiled).toBeGreaterThan(0);
  expect(state(dut.rp)).toEqual(state(ref.rp));
  expect(Buffer.compare(Buffer.from(dut.rp.sram), Buffer.from(ref.rp.sram))).toBe(0);
}

describe('M0Jit', { timeout: 60_000 }, () => {
  it('matches the interpreter on random loops', () => {
    for (let seed = 1; seed <= 150; seed++) {
      runPair(seed, 4 + (seed % 40), 60, () => 1000);
    }
  });

  it('matches the interpreter with small, varying cycle budgets', () => {
    const r = lcg(99);
    for (let seed = 200; seed <= 260; seed++) {
      runPair(seed, 6 + (seed % 20), 80, () => 1 + r(40));
    }
  });

  it('splits long bodies into several blocks', () => {
    for (let seed = 300; seed <= 310; seed++) {
      runPair(seed, 90, 40, () => 500);
    }
  });

  it('matches the interpreter on calls, returns and peripheral accesses', () => {
    const bl = (from: number, to: number) => {
      const off = (to - (from + 4)) >> 1;
      const s = (off >> 23) & 1;
      const j1 = ((off >> 22) & 1) ^ 1 ^ s;
      const j2 = ((off >> 21) & 1) ^ 1 ^ s;
      return [0xf000 | (s << 10) | ((off >> 11) & 0x3ff), 0xd000 | (j1 << 13) | (j2 << 11) | (off & 0x7ff)];
    };
    const F = CODE + 0x40;
    const G = CODE + 0x80;
    const H = CODE + 0x90;
    const words = new Map<number, number[]>();
    // main: BL f; SUBS r7, #1; BNE main; B next; NOP; NOP
    words.set(CODE, [...bl(CODE, F), 0x3f01, 0xd1fb, 0xe001, 0xbf00, 0xbf00]);
    words.set(F, [
      0xb510, // PUSH {r4, lr}
      0x4a07, // LDR r2, [pc, #28] -> SIO base (literal at F+0x20)
      0x6813, // LDR r3, [r2]       CPUID (SIO: 0 extra cycles)
      0x4a07, // LDR r2, [pc, #28] -> IO_BANK0 (literal at F+0x24)
      0x6811, // LDR r1, [r2]       (APB read: 3)
      0x6050, // STR r0, [r2, #4]   (APB write: 4)
      0x19c0, // ADDS r0, r0, r7
      0x4c06, // LDR r4, [pc, #24] -> G | 1 (literal at F+0x28)
      0x47a0, // BLX r4
      0x4c06, // LDR r4, [pc, #24] -> H | 1 (literal at F+0x2c)
      0x47a0, // BLX r4
      0x4448, // ADD r0, r9
      0xbd10, // POP {r4, pc}
      0xbf00,
      0xbf00,
      0xbf00,
      0xd0000000 & 0xffff, 0xd0000000 >>> 16,
      0x40014000 & 0xffff, 0x40014000 >>> 16,
      (G | 1) & 0xffff, (G | 1) >>> 16,
      (H | 1) & 0xffff, (H | 1) >>> 16,
    ]);
    words.set(G, [0x1c49, 0x4770]); // ADDS r1, r1, #1; BX LR
    words.set(H, [0x4689, 0x46f7]); // MOV r9, r1; MOV PC, LR
    const code: number[] = [];
    for (const [at, ws] of words) ws.forEach((w, i) => (code[(at - CODE) / 2 + i] = w));
    for (let i = 0; i < code.length; i++) code[i] ??= 0xbf00;
    const end = CODE + 14;
    code[(end - CODE) / 2] = 0xbe00; // BKPT: traces stop here
    const run = (withJit: boolean) => {
      const s = setup(5, code, 50, withJit);
      let guard = 0;
      while (s.core.PC !== end && guard++ < 1e5) {
        if (s.jit) s.jit.step(s.core, 37);
        else s.core.executeInstruction();
      }
      return s;
    };
    const ref = run(false);
    const dut = run(true);
    expect(dut.jit!.compiled).toBeGreaterThan(4);
    expect(state(dut.rp)).toEqual(state(ref.rp));
    expect(Buffer.compare(Buffer.from(dut.rp.sram), Buffer.from(ref.rp.sram))).toBe(0);
  });

  it('traces through calls and returns, leaving when a return goes elsewhere', () => {
    const bl = (from: number, to: number) => {
      const off = (to - (from + 4)) >> 1;
      const s = (off >> 23) & 1;
      const j1 = ((off >> 22) & 1) ^ 1 ^ s;
      const j2 = ((off >> 21) & 1) ^ 1 ^ s;
      return [0xf000 | (s << 10) | ((off >> 11) & 0x3ff), 0xd000 | (j1 << 13) | (j2 << 11) | (off & 0x7ff)];
    };
    const F = CODE + 0x20;
    const G = CODE + 0x40;
    const code: number[] = [];
    const put = (at: number, ws: number[]) => ws.forEach((w, i) => (code[(at - CODE) / 2 + i] = w));
    // main: BL f; SUBS r7, #1; BNE main; B next; NOP; NOP; next: BKPT
    put(CODE, [...bl(CODE, F), 0x3f01, 0xd1fb, 0xe001, 0xbf00, 0xbf00, 0xbe00]);
    // f: PUSH {lr}; BL g; ADDS r0, #1; ADDS r0, #2; POP {pc}
    put(F, [0xb500, ...bl(F + 2, G), 0x3001, 0x3002, 0xbd00]);
    // g: ADDS r0, r0, r7; CMP r7, #5; BNE out; MOV r3, lr; ADDS r3, #2; MOV lr, r3; out: BX LR
    // (when r7 is 5, g returns past f's ADDS r0, #1)
    put(G, [0x19c0, 0x2f05, 0xd102, 0x4673, 0x3302, 0x469e, 0x4770]);
    for (let i = 0; i < code.length; i++) code[i] ??= 0xbf00;
    const end = CODE + 14;
    for (const limit of [1000, 23, 7]) {
      const run = (withJit: boolean) => {
        const s = setup(9, code, 30, withJit);
        let guard = 0;
        while (s.core.PC !== end && guard++ < 1e5) {
          if (s.jit) s.jit.step(s.core, limit);
          else s.core.executeInstruction();
        }
        return s;
      };
      const ref = run(false);
      const dut = run(true);
      expect(state(dut.rp)).toEqual(state(ref.rp));
      expect(Buffer.compare(Buffer.from(dut.rp.sram), Buffer.from(ref.rp.sram))).toBe(0);
    }
  });

  it('recompiles SRAM code after a store into it', () => {
    const rp = new RP2040();
    const jit = new M0Jit(rp);
    const core = rp.core;
    const ret = 0x20000200;
    rp.writeUint16(ret, 0xbe00); // BKPT: the JIT stops before it
    // start: MOVS r0, #1; BX LR
    rp.writeUint16(CODE, 0x2001);
    rp.writeUint16(CODE + 2, 0x4770);
    const call = () => {
      core.PC = CODE;
      core.registers[14] = ret | 1;
      while (core.PC !== ret) jit.step(core, 100);
      return core.registers[0];
    };
    for (let i = 0; i < 40; i++) expect(call()).toBe(1);
    expect(jit.compiled).toBe(1);
    rp.writeUint16(CODE, 0x2002); // MOVS r0, #2
    expect(call()).toBe(2);
    for (let i = 0; i < 40; i++) expect(call()).toBe(2);
    expect(jit.compiled).toBe(2);
  });

  it('drops flash code when flash changes', () => {
    const rp = new RP2040();
    const jit = new M0Jit(rp);
    const core = rp.core;
    const at = 0x10001000;
    const ret = 0x20000200;
    rp.writeUint16(ret, 0xbe00); // BKPT: the JIT stops before it
    rp.flash.set([0x05, 0x20, 0x70, 0x47], at - 0x10000000); // MOVS r0, #5; BX LR
    const call = () => {
      core.PC = at;
      core.registers[14] = ret | 1;
      while (core.PC !== ret) jit.step(core, 100);
      return core.registers[0];
    };
    for (let i = 0; i < 40; i++) expect(call()).toBe(5);
    rp.spiFlash.onChange?.();
    rp.flash[at - 0x10000000] = 0x07; // MOVS r0, #7
    expect(call()).toBe(7);
  });

  it('runs code entered with the Thumb bit set in PC, as after exception entry', () => {
    const rp = new RP2040();
    const jit = new M0Jit(rp);
    const core = rp.core;
    const ret = 0x20000200;
    rp.writeUint16(ret, 0xbe00); // BKPT: the JIT stops before it
    rp.writeUint16(CODE, 0x2003); // MOVS r0, #3
    rp.writeUint16(CODE + 2, 0x4770); // BX LR
    for (let i = 0; i < 40; i++) {
      core.registers[0] = 0;
      core.PC = CODE | 1;
      core.registers[14] = ret | 1;
      while (core.PC !== ret) jit.step(core, 100);
      expect(core.registers[0]).toBe(3);
    }
    expect(jit.compiled).toBe(1);
  });

  it('keeps cycles a peripheral charges directly (SIO divider)', () => {
    const run = (withJit: boolean) => {
      const rp = new RP2040();
      const jit = withJit ? new M0Jit(rp) : null;
      const core = rp.core;
      const ret = 0x20000200;
      rp.writeUint16(ret, 0xbe00); // BKPT: the JIT stops before it
      // STR r0, [r2, #0x60]; STR r1, [r2, #0x64]; LDR r3, [r2, #0x70]; BX LR
      [0x6610, 0x6651, 0x6f13, 0x4770].forEach((op, i) => rp.writeUint16(CODE + 2 * i, op));
      let total = 0;
      for (let i = 0; i < 40; i++) {
        core.registers[0] = 100 + i;
        core.registers[1] = 7;
        core.registers[2] = 0xd0000000;
        core.PC = CODE;
        core.registers[14] = ret | 1;
        while (core.PC !== ret) total += jit ? jit.step(core, 100) : core.executeInstruction();
        expect(core.registers[3]).toBe(Math.floor((100 + i) / 7));
      }
      return { total, cycles: core.cycles };
    };
    const ref = run(false);
    expect(run(true)).toEqual(ref);
    expect(ref.total).toBe(ref.cycles);
  });
});
