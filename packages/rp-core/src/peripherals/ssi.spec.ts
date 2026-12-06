import { describe, expect, it } from 'vitest';
import { bootromB1 } from '../bootrom.js';
import { RP2040 } from '../rp2040.js';
import { ConsoleLogger, LogLevel } from '../utils/logging.js';

const STOP = 0x20040000; // a `b .` placed in SRAM, used as the return address

function setup() {
  const rp = new RP2040();
  rp.logger = new ConsoleLogger(LogLevel.Error);
  rp.loadBootrom(bootromB1);
  rp.writeUint16(STOP, 0xe7fe);
  rp.core.SP = 0x20041000;
  return rp;
}

/** Looks a function up in the boot ROM table by its two-letter code. */
function romFunc(rp: RP2040, code: string) {
  let p = rp.readUint16(0x14);
  const want = code.charCodeAt(0) | (code.charCodeAt(1) << 8);
  for (;;) {
    const c = rp.readUint16(p);
    if (!c) throw new Error(`no ROM function ${code}`);
    if (c === want) return rp.readUint16(p + 2);
    p += 4;
  }
}

function call(rp: RP2040, code: string, ...args: number[]) {
  args.forEach((a, i) => (rp.core.registers[i] = a >>> 0));
  rp.core.LR = STOP | 1;
  rp.core.PC = romFunc(rp, code) & ~1;
  for (let i = 0; i < 5_000_000 && rp.core.PC !== STOP; i++) rp.step();
  expect(rp.core.PC).toBe(STOP);
  return rp.core.registers[0];
}

describe('SSI + SPI flash via the boot ROM', () => {
  it('erases and programs flash with flash_range_erase/program', () => {
    const rp = setup();
    const writes: number[] = [];
    rp.spiFlash.onWrite = (at, len) => writes.push(at, len);
    rp.flash.fill(0x00, 0x10000, 0x12000);
    const src = 0x20010000;
    for (let i = 0; i < 512; i++) rp.writeUint8(src + i, i & 0xff ^ 0x5a);

    call(rp, 'IF'); // connect_internal_flash
    call(rp, 'EX'); // flash_exit_xip
    call(rp, 'RE', 0x10000, 4096, 1 << 16, 0x20); // flash_range_erase(off, len, block size, block cmd)
    expect(rp.flash.subarray(0x10000, 0x11000).every((b) => b === 0xff)).toBe(true);
    expect(rp.flash[0x11000]).toBe(0x00); // the next sector is untouched
    call(rp, 'RP', 0x10000, src, 512); // flash_range_program
    call(rp, 'FC'); // flash_flush_cache
    call(rp, 'CX'); // flash_enter_cmd_xip

    for (let i = 0; i < 512; i++) expect(rp.flash[0x10000 + i]).toBe(i & 0xff ^ 0x5a);
    expect(rp.flash[0x10200]).toBe(0xff);
    expect(rp.readUint32(0x10010000)).toBe(rp.flashView.getUint32(0x10000, true));
    expect(writes.length).toBeGreaterThan(0);
  });

  it('reads the JEDEC ID through forced chip select', () => {
    const rp = setup();
    call(rp, 'IF');
    call(rp, 'EX');
    const ssi = 0x18000000;
    rp.writeUint32(0x4001800c, 2 << 8); // SS low
    for (const b of [0x9f, 0, 0, 0]) rp.writeUint32(ssi + 0x60, b);
    const id = [0, 1, 2, 3].map(() => rp.readUint32(ssi + 0x60) & 0xff);
    rp.writeUint32(0x4001800c, 3 << 8); // SS high
    expect(id.slice(1)).toEqual([0xef, 0x40, 24]);
  });
});
