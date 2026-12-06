import { describe, expect, it } from 'vitest';
import { DCP } from './dcp.js';
import { RP2350 } from './rp2350.js';
import { SimulationClock } from './clock/simulation-clock.js';
import type { Coprocessor, CortexM33Core } from './cortex-m33-core.js';

const SRAM = 0x20000000;

function writeThumb(chip: RP2350, addr: number, code: number[]) {
  code.forEach((hw, i) => chip.writeUint16(addr + 2 * i, hw));
}

function run(chip: RP2350, core: 0 | 1, steps: number) {
  chip.selectCore(core);
  for (let i = 0; i < steps; i++) chip.step();
}

/** A minimal Arm executable: vector table at 0, IMAGE_DEF at 0x100, code at 0x400. */
function flashImage(chip: RP2350, code: number[]) {
  const w = (off: number, v: number) => chip.flashView.setUint32(off, v >>> 0, true);
  w(0x000, 0x20001000);
  w(0x004, 0x10000401);
  const block = [
    0xffffded3,
    0x42 | (1 << 8) | (0x1021 << 16), // IMAGE_TYPE: EXE, Arm, RP2350
    0x03 | (2 << 8), // VECTOR_TABLE
    0x10000000,
    0x44 | (3 << 8), // ENTRY_POINT pc, sp
    0x10000401,
    0x20002000,
    0xff | (6 << 8), // LAST
    0, // link to self
    0xab123579,
  ];
  block.forEach((v, i) => w(0x100 + 4 * i, v));
  code.forEach((hw, i) => chip.flashView.setUint16(0x400 + 2 * i, hw, true));
}

describe('RP2350', () => {
  it('boots an IMAGE_DEF from flash on core 0 and parks core 1', () => {
    const chip = new RP2350();
    flashImage(chip, [0x202a, 0xe7fe]); // movs r0, #42; b .
    chip.reset();
    // reset() erases flash; reload it and restart
    flashImage(chip, [0x202a, 0xe7fe]);
    chip.chipReset();
    run(chip, 0, 4);
    run(chip, 1, 4);
    expect(chip.core0.registers[0]).toBe(42);
    expect(chip.core0.SP).toBe(0x20002000);
    expect(chip.core0.VTOR).toBe(0x10000000);
    expect(chip.core1.PC).toBeLessThan(0x200);
  });

  it('looks up ROM functions and answers get_sys_info', () => {
    const chip = new RP2350();
    writeThumb(chip, SRAM, [
      0x2316, // movs r3, #0x16
      0x881b, // ldrh r3, [r3]
      0x2053, // movs r0, #'S'
      0x0200, // lsls r0, r0, #8
      0x3047, // adds r0, #'G'
      0x2104, // movs r1, #4 (RT_FLAG_FUNC_ARM_SEC)
      0x4798, // blx r3
      0x0004, // movs r4, r0
      0x2001, // movs r0, #1
      0x0300, // lsls r0, r0, #12
      0x2120, // movs r1, #0x20
      0x0609, // lsls r1, r1, #24
      0x4308, // orrs r0, r1  (buffer at 0x20001000)
      0x2108, // movs r1, #8
      0x2240, // movs r2, #0x40 (SYS_INFO_BOOT_INFO)
      0x47a0, // blx r4
      0xe7fe, // b .
    ]);
    chip.core0.SP = 0x20002000;
    chip.core0.PC = SRAM;
    run(chip, 0, 40);
    expect(chip.core0.registers[4] & 1).toBe(1);
    expect(chip.core0.registers[4]).toBeLessThan(0x8000);
    expect(chip.core0.registers[0]).toBe(5);
    expect(chip.readUint32(0x20001000)).toBe(0x40);
  });

  it('launches core 1 through the SIO FIFO handshake', () => {
    const chip = new RP2350();
    writeThumb(chip, SRAM + 0x100, [0x2007, 0xe7fe]); // movs r0, #7; b .
    run(chip, 1, 4); // core 1 into its wait loop
    chip.selectCore(0);
    expect(chip.sio.readUint32(0x50) & 1).toBe(1); // the ROM says hello with a 0
    expect(chip.sio.readUint32(0x58)).toBe(0);
    for (const v of [0, 0, 1, SRAM, 0x20003000, SRAM + 0x101]) {
      chip.selectCore(0);
      chip.sio.writeUint32(0x54, v);
      run(chip, 1, 3);
      chip.selectCore(0);
      expect(chip.sio.readUint32(0x58) >>> 0).toBe(v >>> 0);
    }
    run(chip, 1, 4);
    expect(chip.core1.registers[0]).toBe(7);
    expect(chip.core1.SP).toBe(0x20003000);
    expect(chip.core1.VTOR).toBe(SRAM);
  });

  it('erases and programs flash through the ROM', () => {
    const chip = new RP2350();
    let written = 0;
    chip.spiFlash.onWrite = (_off, len) => (written += len);
    chip.flash.fill(0, 0x1000, 0x2000);
    chip.writeUint32(SRAM + 0x800, 0x12345678);
    const core = chip.core0 as CortexM33Core;
    const call = (name: string, ...args: number[]) => {
      // find the stub through the ROM lookup, then run it
      const lookup = chip.readUint16(0x16) & ~1;
      args.forEach((a, i) => (core.registers[i] = a));
      writeThumb(chip, SRAM, [0x47a0, 0xe7fe]); // blx r4; b .
      core.registers[4] = romFunc(chip, name, lookup);
      args.forEach((a, i) => (core.registers[i] = a));
      core.SP = 0x20002000;
      core.PC = SRAM;
      run(chip, 0, 6);
      return core.registers[0] | 0;
    };
    expect(call('RE', 0x1000, 0x1000, 0x1000, 0x20)).toBe(0);
    expect(chip.flash[0x1000]).toBe(0xff);
    expect(call('RP', 0x1000, SRAM + 0x800, 4)).toBe(0);
    expect(chip.readUint32(0x10001000)).toBe(0x12345678);
    expect(written).toBe(0x1004);
  });

  it('serves XIP through the QMI address translation and direct mode', () => {
    const chip = new RP2350();
    chip.flashView.setUint32(0x100000, 0xcafef00d, true);
    // ATRANS0: 4 MB window 0 -> physical 1 MB
    chip.writeUint32(0x400d0034, (0x400 << 16) | 0x100);
    expect(chip.readUint32(0x10000000)).toBe(0xcafef00d);
    expect(chip.readUint16(0x10000002)).toBe(0xcafe);
    // the untranslated alias still sees physical 0
    chip.flashView.setUint32(0, 0x11223344, true);
    expect(chip.readUint32(0x1c000000)).toBe(0x11223344);

    // direct mode: JEDEC ID read on CS0
    chip.writeUint32(0x400d0000, 0x5); // EN | ASSERT_CS0N
    chip.writeUint32(0x400d0004, 0x9f | (1 << 20)); // NOPUSH
    const id: number[] = [];
    for (let i = 0; i < 3; i++) {
      chip.writeUint32(0x400d0004, 0);
      id.push(chip.readUint32(0x400d0008));
    }
    chip.writeUint32(0x400d0000, 0);
    expect(id).toEqual([0xef, 0x40, 24]);
  });

  it('maps PSRAM on CS1 when present', () => {
    const chip = new RP2350(undefined, { psramSize: 8 * 1024 * 1024 });
    chip.writeUint32(0x11000010, 0xdeadbeef);
    chip.writeUint8(0x11000014, 0x5a);
    expect(chip.readUint32(0x11000010)).toBe(0xdeadbeef);
    expect(chip.readUint8(0x11000014)).toBe(0x5a);
    expect(chip.psram![0x10]).toBe(0xef);
  });

  it('reaches the SCS (and its Non-secure alias) through the bus', () => {
    const chip = new RP2350();
    chip.writeUint32(0xe000ed08, 0x20000400);
    expect(chip.core0.VTOR).toBe(0x20000400);
    expect(chip.readUint32(0xe000ed08)).toBe(0x20000400);
    expect(chip.readUint32(0xe002ed08)).toBe(0x20000400);
    expect(chip.readUint32(0xe000ed00) >>> 0).toBe(0x411fd210); // CPUID: Cortex-M33 r1p0
  });

  it('uses the RP2350 TIMER register layout (INTR 0x3c, INTE 0x40, INTF 0x44, INTS 0x48)', () => {
    const chip = new RP2350();
    const T0 = 0x400b0000;
    chip.writeUint32(T0 + 0x2040, 1 << 3); // set INTE bit 3
    chip.writeUint32(T0 + 0x2044, 1 << 3); // force alarm 3
    expect(chip.readUint32(T0 + 0x48)).toBe(1 << 3);
    expect(chip.core0.nvicLevel[0] & (1 << 3)).toBeTruthy();
    chip.writeUint32(T0 + 0x3044, 1 << 3); // clear the force
    expect(chip.readUint32(T0 + 0x48)).toBe(0);
    expect(chip.readUint32(T0 + 0x40)).toBe(1 << 3);
    expect(chip.core0.nvicLevel[0] & (1 << 3)).toBe(0);
    // an alarm raises INTR, acknowledged with a write-1-to-clear
    chip.writeUint32(T0 + 0x1c, (chip.readUint32(T0 + 0x0c) + 10) >>> 0); // ALARM3
    (chip.clock as SimulationClock).tick(20_000);
    expect(chip.readUint32(T0 + 0x3c)).toBe(1 << 3);
    chip.writeUint32(T0 + 0x3c, 1 << 3);
    expect(chip.readUint32(T0 + 0x3c)).toBe(0);
  });

  it('stops the watchdog once it fires, so a deferred reset handler sees one trigger', () => {
    const chip = new RP2350();
    let triggers = 0;
    chip.watchdog.onWatchdogTrigger = () => triggers++;
    const WD = 0x400d8000;
    chip.writeUint32(WD + 0x04, 100); // LOAD: 100 us
    chip.writeUint32(WD + 0x00, 1 << 30); // CTRL.ENABLE
    (chip.clock as SimulationClock).tick(1_000_000); // 1 ms
    expect(triggers).toBe(1);
    expect(chip.readUint32(WD + 0x00) & (1 << 30)).toBe(0);
  });

  it('routes peripheral interrupts to RP2350 NVIC lines', () => {
    const chip = new RP2350();
    chip.writeUint32(0xe000e104, 1 << (33 - 32)); // enable UART0 (line 33) on core 0
    chip.uart[0].writeUint32(0x38, 1 << 5); // UARTIMSC: TXIM
    expect(chip.core0.nvicLevel[1] & (1 << 1)).toBeTruthy();
  });
});

function romFunc(chip: RP2350, name: string, lookup: number) {
  // Runs rom_table_lookup(code, ARM_SEC) on core 0 from SRAM + 0x40.
  const core = chip.core0;
  writeThumb(chip, SRAM + 0x40, [0x4798, 0xe7fe]); // blx r3; b .
  core.registers[0] = name.charCodeAt(0) | (name.charCodeAt(1) << 8);
  core.registers[1] = 4;
  core.registers[3] = lookup | 1;
  core.SP = 0x20002000;
  core.PC = SRAM + 0x40;
  run(chip, 0, 4);
  return core.registers[0];
}

describe('DCP', () => {
  const core = null as unknown as CortexM33Core;
  const words = (d: number) => {
    const v = new DataView(new ArrayBuffer(8));
    v.setFloat64(0, d, true);
    return [v.getUint32(0, true), v.getUint32(4, true)] as const;
  };
  const double = ([lo, hi]: [number, number]) => {
    const v = new DataView(new ArrayBuffer(8));
    v.setUint32(0, lo, true);
    v.setUint32(4, hi, true);
    return v.getFloat64(0, true);
  };
  const load = (dcp: Coprocessor, x: number, y: number) => {
    dcp.mcrr(core, 1, 0, ...words(x), false); // WXUP
    dcp.mcrr(core, 1, 1, ...words(y), false); // WYUP
  };

  it('adds and subtracts doubles', () => {
    const dcp: Coprocessor = new DCP();
    load(dcp, 1.5, 2.25);
    expect(double(dcp.mrrc(core, 1, 0, false))).toBe(3.75); // RDDA
    load(dcp, 1.5, 2.25);
    expect(double(dcp.mrrc(core, 3, 0, false))).toBe(-0.75); // RDDS
  });

  it('multiplies with the core-side mantissa product (dcp_dmul_m)', () => {
    for (const [x, y] of [
      [3, 7],
      [1.1, 2.3],
      [-1e300, 1e-301],
      [Math.PI, Math.E],
      [0.1, 0.2],
    ]) {
      const dcp: Coprocessor = new DCP();
      load(dcp, x, y);
      const [a, b] = dcp.mrrc(core, 0, 4, false); // RXMS
      const [c, d] = dcp.mrrc(core, 0, 5, false); // RYMS
      const mx = (BigInt(b >>> 0) << BigInt(32)) | BigInt(a >>> 0);
      const my = (BigInt(d >>> 0) << BigInt(32)) | BigInt(c >>> 0);
      const p = mx * my;
      const mask = (BigInt(1) << BigInt(32)) - BigInt(1);
      const w = (s: number) => Number((p >> BigInt(s)) & mask);
      dcp.mcrr(core, 2, 0, w(0), w(32), false); // WXMS
      dcp.mcrr(core, 3, 0, w(64), w(96), false); // WXMO
      dcp.cdp(core, 8, 0, 0, 0, 1, false); // NRDD
      expect(double(dcp.mrrc(core, 5, 0, false))).toBe(x * y); // RDDM
    }
  });

  it('converts and compares', () => {
    const dcp: Coprocessor = new DCP();
    dcp.mcrr(core, 7, 0, -12345, -12345, false); // WXIC
    expect(double(dcp.mrrc(core, 3, 0, false))).toBe(-12345); // RDDS
    dcp.mcrr(core, 8, 0, ...words(-2.75), false); // WXDC
    dcp.cdp(core, 8, 0, 0, 0, 2, false); // NTDC
    expect(dcp.mrc(core, 0, 0, 3, 0, false) | 0).toBe(-2); // RDIC
    load(dcp, 1, 2);
    expect(dcp.mrc(core, 0, 0, 0, 1, false) >>> 28 & 0x7).toBe(0); // X < Y: no Z, C, V
    load(dcp, 2, 2);
    expect((dcp.mrc(core, 0, 0, 0, 1, false) >>> 29) & 3).toBe(3); // Z and C
    load(dcp, NaN, 2);
    expect((dcp.mrc(core, 0, 0, 0, 1, false) >>> 28) & 1).toBe(1); // V
  });
});
