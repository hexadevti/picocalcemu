import { describe, expect, it } from 'vitest';
import { MemoryBlockDevice, SdCardSpi } from './devices/sdcard-spi.js';
import { keysForChar } from './keymap.js';
import { PicoCalc } from './picocalc.js';

describe('SD card detect (GP22, active low)', () => {
  it('follows card insertion and removal', () => {
    const board = new PicoCalc({ module: 'pico' });
    // The raw pin level: inputValue is also gated by the pad's input enable, which firmware sets.
    const det = board.mcu.gpio[22] as unknown as { rawInputValue: boolean };
    expect(det.rawInputValue).toBe(true); // no card: pulled high
    board.sdCard = new SdCardSpi(MemoryBlockDevice.ofSize(1 << 20));
    expect(det.rawInputValue).toBe(false);
    board.sdCard = null;
    expect(det.rawInputValue).toBe(true);
  });
});

describe('keysForChar', () => {
  it('maps letters, shifted symbols and control characters to keys', () => {
    expect(keysForChar('a')).toHaveLength(1);
    expect(keysForChar('A')).toEqual(['shift_l', ...keysForChar('a')!]);
    expect(keysForChar('!')).toEqual(['shift_l', ...keysForChar('1')!]);
    expect(keysForChar('\n')).toEqual(['enter']);
    expect(keysForChar('\b')).toEqual(['backspace']);
    expect(keysForChar('é')).toBeUndefined();
  });

  it('can type every printable ASCII character', () => {
    const missing = [];
    for (let c = 0x20; c < 0x7f; c++) if (!keysForChar(String.fromCharCode(c))) missing.push(String.fromCharCode(c));
    expect(missing).toEqual([]);
  });
});

describe('power-on reset', () => {
  it('clears the watchdog scratch registers, which only survive a watchdog reboot', () => {
    for (const module of ['pico', 'pico2'] as const) {
      const board = new PicoCalc({ module });
      // uf2loader leaves its magic here to start the flashed app instead of its menu.
      board.mcu.watchdog.scratchData[3] = 0xe98cc638;
      board.reset();
      expect([...board.mcu.watchdog.scratchData]).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    }
  });
});
