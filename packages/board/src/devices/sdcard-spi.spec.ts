import { describe, expect, it } from 'vitest';
import { crc16, crc7Byte, MemoryBlockDevice, SdCardSpi } from './sdcard-spi';

/** Minimal host-side SPI-mode driver, shaped like ChaN's mmc_pico / carlk3 sd_spi. */
class Host {
  constructor(readonly card: SdCardSpi) {
    card.select(true);
  }
  x(v = 0xff) {
    return this.card.transfer(v);
  }
  cmd(index: number, arg: number) {
    const frame = new Uint8Array([0x40 | index, arg >>> 24, (arg >>> 16) & 0xff, (arg >>> 8) & 0xff, arg & 0xff, 0]);
    frame[5] = crc7Byte(frame, 5);
    for (const b of frame) this.x(b);
    for (let i = 0; i < 10; i++) {
      const r = this.x();
      if (!(r & 0x80)) return r;
    }
    throw new Error(`no response to CMD${index}`);
  }
  readBlock(len: number) {
    let t = 0xff;
    for (let i = 0; i < 100 && t === 0xff; i++) t = this.x();
    expect(t).toBe(0xfe);
    const data = new Uint8Array(len);
    for (let i = 0; i < len; i++) data[i] = this.x();
    const crc = (this.x() << 8) | this.x();
    expect(crc).toBe(crc16(data));
    return data;
  }
  waitReady() {
    for (let i = 0; i < 100; i++) if (this.x() === 0xff) return;
    throw new Error('busy');
  }
  writeBlock(token: number, data: Uint8Array) {
    this.x();
    this.x(token);
    for (const b of data) this.x(b);
    const crc = crc16(data);
    this.x(crc >> 8);
    this.x(crc & 0xff);
    const resp = this.x() & 0x1f;
    this.waitReady();
    return resp;
  }
  init() {
    for (let i = 0; i < 10; i++) this.x();
    expect(this.cmd(0, 0)).toBe(0x01);
    expect(this.cmd(8, 0x1aa)).toBe(0x01);
    expect([this.x(), this.x(), this.x(), this.x()]).toEqual([0, 0, 1, 0xaa]);
    expect(this.cmd(59, 1)).toBe(0x01);
    let r = 1;
    for (let i = 0; i < 10 && r; i++) {
      this.cmd(55, 0);
      r = this.cmd(41, 0x40000000);
    }
    expect(r).toBe(0);
    expect(this.cmd(58, 0)).toBe(0);
    const ocr = [this.x(), this.x(), this.x(), this.x()];
    expect(ocr[0] & 0x40).toBe(0x40); // CCS: block addressed
  }
}

describe('SdCardSpi', () => {
  it('initialises and reports capacity in CSD', () => {
    const dev = MemoryBlockDevice.ofSize(64 * 1024 * 1024);
    const host = new Host(new SdCardSpi(dev));
    host.init();
    expect(host.cmd(9, 0)).toBe(0);
    const csd = host.readBlock(16);
    expect(csd[0] >> 6).toBe(1);
    const cSize = ((csd[7] & 0x3f) << 16) | (csd[8] << 8) | csd[9];
    expect((cSize + 1) * 1024).toBe(dev.sectorCount);
    expect(csd[15]).toBe(crc7Byte(csd, 15));
  });

  it('answers ACMD51 (SCR) and CMD6 (SWITCH_FUNC), which ESP-IDF sdspi needs', () => {
    const host = new Host(new SdCardSpi(MemoryBlockDevice.ofSize(4 * 1024 * 1024)));
    host.init();
    expect(host.cmd(55, 0)).toBe(0);
    expect(host.cmd(51, 0)).toBe(0);
    const scr = host.readBlock(8);
    expect(scr[0] & 0xf).toBe(2); // SD_SPEC 2.00+
    expect((scr[1] >> 4) & 7).toBe(3); // SDHC security
    expect(host.cmd(6, 0x00fffff1)).toBe(0); // check: high speed
    const st = host.readBlock(64);
    expect(st[13] & 2).toBe(2);
    expect(st[16] & 0xf).toBe(1);
  });

  it('writes and reads single and multiple blocks', () => {
    const dev = MemoryBlockDevice.ofSize(4 * 1024 * 1024);
    const card = new SdCardSpi(dev);
    const host = new Host(card);
    host.init();

    const a = new Uint8Array(512).map((_, i) => i * 7);
    expect(host.cmd(24, 10)).toBe(0);
    expect(host.writeBlock(0xfe, a)).toBe(0x05);
    expect(dev.data.subarray(10 * 512, 11 * 512)).toEqual(a);

    expect(host.cmd(17, 10)).toBe(0);
    expect(host.readBlock(512)).toEqual(a);

    // multi-block write of 3 sectors at 100
    expect(host.cmd(25, 100)).toBe(0);
    for (let s = 0; s < 3; s++) {
      expect(host.writeBlock(0xfc, new Uint8Array(512).fill(s + 1))).toBe(0x05);
    }
    host.x();
    host.x(0xfd);
    host.waitReady();

    expect(host.cmd(18, 100)).toBe(0);
    for (let s = 0; s < 3; s++) expect(host.readBlock(512)[0]).toBe(s + 1);
    expect(host.cmd(12, 0)).toBe(0);
    host.waitReady();

    // still in sync afterwards
    expect(host.cmd(17, 101)).toBe(0);
    expect(host.readBlock(512)[511]).toBe(2);
    expect(card.writeCount).toBe(4);
  });

  it('rejects data with a bad CRC when CRC checking is on', () => {
    const host = new Host(new SdCardSpi(MemoryBlockDevice.ofSize(1024 * 1024)));
    host.init();
    expect(host.cmd(24, 1)).toBe(0);
    host.x();
    host.x(0xfe);
    for (let i = 0; i < 512; i++) host.x(1);
    host.x(0);
    host.x(0);
    expect(host.x() & 0x1f).toBe(0x0b);
  });
});
