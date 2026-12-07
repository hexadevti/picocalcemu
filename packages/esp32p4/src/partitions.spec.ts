import { describe, expect, it } from 'vitest';
import { Esp32P4 } from './esp32p4.js';
import { bootAppOffset } from './partitions.js';

/** A flash with PicoMultiLoader's layout: otadata, a factory app and one OTA slot. */
function flash() {
  const f = new Uint8Array(4 << 20).fill(0xff);
  const dv = new DataView(f.buffer);
  const rows: [number, number, number, number][] = [
    [1, 0x00, 0xf000, 0x2000], // otadata
    [0, 0x00, 0x20000, 0x200000], // factory
    [0, 0x10, 0x220000, 0x100000], // ota_0
  ];
  rows.forEach(([type, sub, off, size], i) => {
    const o = 0x8000 + i * 32;
    f.set([0xaa, 0x50, type, sub], o);
    dv.setUint32(o + 4, off, true);
    dv.setUint32(o + 8, size, true);
  });
  f[0x20000] = 0xe9;
  return f;
}

/** Writes an otadata entry the way esp_ota_set_boot_partition does. */
function select(f: Uint8Array, entry: number, seq: number) {
  const dv = new DataView(f.buffer);
  const o = 0xf000 + entry * 0x1000;
  dv.setUint32(o, seq, true);
  let c = 0;
  for (let i = 0; i < 4; i++) {
    c ^= f[o + i];
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  dv.setUint32(o + 28, ~c >>> 0, true);
}

describe('boot partition choice', () => {
  it('starts the factory app while otadata is blank', () => {
    expect(bootAppOffset(flash())).toBe(0x20000);
  });

  // Regression: PicoMultiLoader flashes an app into ota_0 and selects it in otadata; booting the
  // first app in the table started the loader again.
  it('starts the OTA slot otadata selects', () => {
    const f = flash();
    f[0x220000] = 0xe9;
    select(f, 0, 1);
    expect(bootAppOffset(f)).toBe(0x220000);
  });

  it('ignores an otadata entry with a bad CRC or an empty slot', () => {
    const f = flash();
    select(f, 0, 1);
    expect(bootAppOffset(f)).toBe(0x20000); // ota_0 holds no image
    f[0x220000] = 0xe9;
    f[0xf000 + 28] ^= 1;
    expect(bootAppOffset(f)).toBe(0x20000);
  });

  it('falls back to 0x10000 without a partition table', () => {
    expect(bootAppOffset(new Uint8Array(1 << 20).fill(0xff))).toBe(0x10000);
  });
});

describe('bootApp', () => {
  // Regression: the ROM's default g_rom_flashchip.chip_size (2 MB) made ESP-IDF cap the flash
  // size, and esp_ota_begin on a partition past 2 MB failed with ESP_ERR_INVALID_ARG.
  it('reports the whole flash as the chip size', () => {
    const soc = new Esp32P4({ flashSize: 16 << 20, psramSize: 1 << 20 });
    const chip = 0x4ff40000;
    soc.bus.write32(0x4ffbffe8, chip); // rom_spiflash_legacy_data
    soc.flash.u8.set([0xe9, 0], 0x10000); // an app with no segments
    soc.bootApp(0x10000);
    expect(soc.bus.read32(chip + 4)).toBe(16 << 20);
  });
});
