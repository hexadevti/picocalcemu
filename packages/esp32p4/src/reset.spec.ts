import { describe, expect, it } from 'vitest';
import { Esp32P4 } from './esp32p4.js';

describe('esp_restart()', () => {
  // Regression: emu8's reboot spun forever in esp_system_reset_modules_on_exit (DMA reset-avail
  // polls) and then ignored esp_cpu_reset(0).
  it('sees every DMA engine as idle', () => {
    const { bus } = new Esp32P4({ flashSize: 1 << 20, psramSize: 1 << 20 });
    for (let k = 0; k < 3; k++) {
      expect(bus.read32(0x5008a28c + k * 4) & 1).toBe(1); // AXI-GDMA IN_RESET_AVAIL_CHn
      expect(bus.read32(0x5008a298 + k * 4) & 1).toBe(1); // AXI-GDMA OUT_RESET_AVAIL_CHn
      expect(bus.read32(0x50088524 + k * 0x100) & (1 << 23)).not.toBe(0); // 2D-DMA IN
    }
    for (let k = 0; k < 4; k++) expect(bus.read32(0x50088024 + k * 0x100) & (1 << 24)).not.toBe(0); // 2D-DMA OUT
    bus.write32(0x5008101c, 0x101);
    expect(bus.read32(0x5008101c) & 0x101).toBe(0); // DW-GDMA request completes at once
  });

  it('resets the chip on a core-0 software reset, not on core 1', () => {
    const soc = new Esp32P4({ flashSize: 1 << 20, psramSize: 1 << 20 });
    let resets = 0;
    soc.onReset = () => resets++;
    soc.bus.write32(0x50111014, 1 << 29); // core 1
    expect(resets).toBe(0);
    soc.bus.write32(0x50111014, 1 << 13); // core 0
    expect(resets).toBe(1);
    expect(soc.bus.read32(0x50111014) & ((1 << 13) | (1 << 29))).toBe(0);
  });
});
