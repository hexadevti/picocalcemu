import { describe, expect, it } from 'vitest';
import { Esp32P4 } from '../esp32p4.js';
import { DMA_PERI } from './gdma.js';

const AXI = 0x5008a000;
const RAM = 0x4ff40000;

describe('AXI-GDMA', () => {
  // Regression: the IN link register has AUTO_RET at bit 0, so START is bit 2 (OUT: bit 1).
  // Treating IN like OUT left RX channels stopped, and ESP-IDF sdspi (PicoMultiLoader) read
  // nothing back from the SD card.
  it('starts an IN channel with bit 2 and fills its descriptors', () => {
    const soc = new Esp32P4({ flashSize: 1 << 20, psramSize: 1 << 20 });
    const { bus } = soc;
    const desc = RAM;
    const buf = RAM + 0x100;
    bus.write32(desc, 64); // size 64, owner/length clear
    bus.write32(desc + 4, buf);
    bus.write32(desc + 8, 0);
    bus.write32(AXI + 0x44, DMA_PERI.SPI3); // IN ch0 peripheral select
    bus.write32(AXI + 0x24, desc); // IN ch0 first descriptor
    bus.write32(AXI + 0x20, 1 << 2); // IN ch0 START
    soc.gdma.rxPush(DMA_PERI.SPI3, [0x01, 0x00, 0x00, 0x01, 0xaa]);
    expect([0, 1, 2, 3, 4].map((i) => bus.read8(buf + i))).toEqual([0x01, 0x00, 0x00, 0x01, 0xaa]);
    expect((bus.read32(desc) >>> 12) & 0xfff).toBe(5);
    expect(bus.read32(AXI) & 2).toBe(2); // IN_SUC_EOF raw
  });

  it('ignores AUTO_RET (bit 0) on an IN channel', () => {
    const soc = new Esp32P4({ flashSize: 1 << 20, psramSize: 1 << 20 });
    const { bus } = soc;
    bus.write32(RAM, 64);
    bus.write32(RAM + 4, RAM + 0x100);
    bus.write32(RAM + 8, 0);
    bus.write32(RAM + 0x100, 0x55);
    bus.write32(AXI + 0x44, DMA_PERI.SPI3);
    bus.write32(AXI + 0x24, RAM);
    bus.write32(AXI + 0x20, 1); // AUTO_RET only: the channel stays stopped
    soc.gdma.rxPush(DMA_PERI.SPI3, [0xaa]);
    expect(bus.read8(RAM + 0x100)).toBe(0x55);
  });
});
