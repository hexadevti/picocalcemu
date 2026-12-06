import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PicoCalc } from './picocalc.js';
import { LCD_HEIGHT, LCD_WIDTH } from './devices/st7365p.js';

const FIRMWARE = fileURLToPath(new URL('../../../firmware/picocalc_helloworld.bin', import.meta.url));

describe.skipIf(!existsSync(FIRMWARE))('picocalc_helloworld on RP2040', () => {
  it('boots, prints to UART and draws on the LCD', () => {
    const board = new PicoCalc({ module: 'pico' });
    let uart = '';
    board.onUartByte = (b) => (uart += String.fromCharCode(b));
    board.loadFirmware(new Uint8Array(readFileSync(FIRMWARE)));

    // Hello World is drawn, the LED blinks for 500 ms, then the PSRAM test prints its banner.
    const started = performance.now();
    for (let i = 0; i < 40 && !uart.includes('Testing PSRAM'); i++) {
      board.runFor(50);
    }
    const elapsed = performance.now() - started;
    console.log(
      `simulated ${board.uptimeMs.toFixed(0)} ms in ${elapsed.toFixed(0)} ms; PSRAM transactions: ${board.psram.transactions}`,
    );

    expect(uart).toContain('Testing PSRAM');
    expect(board.lcd.displayOn).toBe(true);

    const out = new Uint32Array(LCD_WIDTH * LCD_HEIGHT);
    board.lcd.render(out);
    const lit = out.filter((p) => (p & 0xffffff) !== 0).length;
    expect(lit).toBeGreaterThan(200);

    // ASCII dump of the top text lines, for eyeballing
    const rows: string[] = [];
    for (let y = 0; y < 12; y++) {
      let row = '';
      for (let x = 0; x < 120; x++) row += out[y * LCD_WIDTH + x] & 0xffffff ? '#' : ' ';
      rows.push(row.trimEnd());
    }
    console.log(rows.join('\n'));
  });
});
