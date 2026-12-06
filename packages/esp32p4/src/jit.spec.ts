import { describe, expect, it } from 'vitest';
import { Esp32P4 } from './esp32p4.js';

describe('RvJit', () => {
  it('runs a loop whose first instruction straddles a 64 KB page boundary', () => {
    // Regression: a block starting in the last halfword of a page compiled to zero instructions,
    // and the hart called it forever (the browser worker froze; Reset did nothing).
    const soc = new Esp32P4({ flashSize: 1 << 20, psramSize: 1 << 20 });
    const { bus } = soc;
    const at = 0x4ff0fffe;
    bus.write16(at, 0x8293); // addi x5, x5, 1  (low half, end of the page)
    bus.write16(at + 2, 0x0012); // (high half, next page)
    bus.write16(at + 4, 0xf06f); // j -4
    bus.write16(at + 6, 0xffdf);
    const h = soc.harts[0];
    h.halted = false;
    h.pc = at;
    h.x[5] = 0;
    const ran = h.run(200_000);
    expect(ran).toBeGreaterThanOrEqual(200_000);
    expect(h.x[5]).toBeGreaterThan(90_000);
    // The loop head got hot and the compiler declined it (the interpreter runs it).
    expect((soc.jit as unknown as { never: Set<number> }).never.has(at)).toBe(true);
  });

  it("traces through calls and side exits with the interpreter's results and counts", () => {
    const I = (op: number, f3: number, rd: number, rs1: number, imm: number) => ((imm & 0xfff) << 20) | (rs1 << 15) | (f3 << 12) | (rd << 7) | op;
    const B = (f3: number, rs1: number, rs2: number, off: number) =>
      (((off >> 12) & 1) << 31) | (((off >> 5) & 0x3f) << 25) | (rs2 << 20) | (rs1 << 15) | (f3 << 12) | (((off >> 1) & 0xf) << 8) | (((off >> 11) & 1) << 7) | 0x63;
    const J = (rd: number, off: number) =>
      (((off >> 20) & 1) << 31) | (((off >> 1) & 0x3ff) << 21) | (((off >> 11) & 1) << 20) | (((off >> 12) & 0xff) << 12) | (rd << 7) | 0x6f;
    const prog: [number, number][] = [
      [0x00, I(0x13, 0, 5, 0, 0)], //  addi x5, x0, 0
      [0x04, I(0x13, 0, 6, 0, 100)], // addi x6, x0, 100
      [0x08, J(1, 0x20)], //           loop: jal ra, sub
      [0x0c, I(0x13, 0, 6, 6, -1)], //  addi x6, x6, -1
      [0x10, B(1, 6, 0, -8)], //        bne x6, x0, loop
      [0x14, I(0x73, 2, 0, 0, 0x340)], // done: csrr x0, mscratch (left to the interpreter: ends traces)
      [0x28, (6 << 20) | (5 << 15) | (5 << 7) | 0x33], // sub: add x5, x5, x6
      [0x2c, I(0x13, 7, 7, 5, 1)], //   andi x7, x5, 1
      [0x30, B(0, 7, 0, 8)], //         beq x7, x0, even
      [0x34, I(0x13, 0, 5, 5, 3)], //   addi x5, x5, 3
      [0x38, I(0x67, 0, 0, 1, 0)], //   even: jalr x0, 0(ra)
    ];
    const run = (jit: boolean) => {
      const was = Esp32P4.jit;
      Esp32P4.jit = jit;
      try {
        const soc = new Esp32P4({ flashSize: 1 << 20, psramSize: 1 << 20 });
        const base = 0x4ff20000;
        for (const [o, w] of prog) soc.bus.write32(base + o, w);
        const h = soc.harts[0];
        h.halted = false;
        h.pc = base;
        let count = 0;
        // One block (or instruction) per call, so the count is exact.
        while (h.pc !== base + 0x14) count += h.run(1);
        return { count, x5: h.x[5], x6: h.x[6], blocks: soc.jit.compiled };
      } finally {
        Esp32P4.jit = was;
      }
    };
    const interp = run(false);
    const jit = run(true);
    expect(jit.blocks).toBeGreaterThan(0);
    expect(interp.blocks).toBe(0);
    expect(jit.count).toBe(interp.count);
    expect(jit.x5).toBe(interp.x5);
    expect(jit.x6).toBe(0);
  });
});
