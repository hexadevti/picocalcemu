import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Esp32P4 } from '../esp32p4.js';
import { DMA_PERI } from './gdma.js';

const SHA = 0x50091000;
const AXI = 0x5008a000;
const RAM = 0x4ff40000;
const MODES = { sha1: 0, sha224: 1, sha256: 2, sha384: 3, sha512: 4 } as const;

/** The message with SHA padding, as the driver feeds it to the accelerator. */
function padded(msg: Uint8Array, blockLen: number) {
  const lenBytes = blockLen === 128 ? 16 : 8;
  const total = Math.ceil((msg.length + 1 + lenBytes) / blockLen) * blockLen;
  const out = new Uint8Array(total);
  out.set(msg);
  out[msg.length] = 0x80;
  new DataView(out.buffer).setUint32(total - 4, msg.length * 8);
  return out;
}

function digest(soc: Esp32P4, n: number) {
  return Buffer.from(Array.from({ length: n }, (_, i) => soc.bus.read8(SHA + 0x40 + i))).toString('hex');
}

describe('SHA accelerator', () => {
  const msg = new Uint8Array(300).map((_, i) => (i * 7 + 3) & 0xff);

  for (const [name, mode] of Object.entries(MODES)) {
    it(`hashes ${name} block by block from M_MEM`, () => {
      const soc = new Esp32P4({ flashSize: 1 << 20, psramSize: 1 << 20 });
      const blockLen = mode >= 3 ? 128 : 64;
      const data = padded(msg, blockLen);
      soc.bus.write32(SHA, mode);
      for (let b = 0; b < data.length; b += blockLen) {
        for (let i = 0; i < blockLen; i++) soc.bus.write8(SHA + 0x80 + i, data[b + i]);
        soc.bus.write32(SHA + (b ? 0x14 : 0x10), 1); // CONTINUE / START
        expect(soc.bus.read32(SHA + 0x18)).toBe(0); // not busy
      }
      const want = createHash(name).update(msg).digest('hex');
      expect(digest(soc, want.length / 2)).toBe(want);
    });
  }

  // ESP-IDF verifies a flashed app image (esp_ota_end) with SHA-256 over the AXI DMA.
  it('hashes sha256 blocks pulled from the AXI DMA', () => {
    const soc = new Esp32P4({ flashSize: 1 << 20, psramSize: 1 << 20 });
    const { bus } = soc;
    const data = padded(msg, 64);
    const buf = RAM + 0x100;
    data.forEach((v, i) => bus.write8(buf + i, v));
    bus.write32(RAM, (0xc0000000 | (data.length << 12) | data.length) >>> 0); // owner, EOF, length, size
    bus.write32(RAM + 4, buf);
    bus.write32(RAM + 8, 0);
    bus.write32(AXI + 0x138 + 0x44, DMA_PERI.SHA); // OUT ch0 peripheral select
    bus.write32(AXI + 0x138 + 0x24, RAM); // OUT ch0 first descriptor
    bus.write32(AXI + 0x138 + 0x20, 1 << 1); // OUT ch0 START
    bus.write32(SHA, MODES.sha256);
    bus.write32(SHA + 0xc, data.length / 64);
    bus.write32(SHA + 0x1c, 1); // DMA_START
    expect(digest(soc, 32)).toBe(createHash('sha256').update(msg).digest('hex'));
  });
});
