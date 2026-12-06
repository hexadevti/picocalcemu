import { describe, expect, it } from 'vitest';
import { keysForChar } from '../keymap.js';
import { KeyEventQueue } from './key-queue.js';
import { KeyState, REG, SouthBridge } from './southbridge.js';

/** Mimics read_i2c_kbd(): write [reg], then read 2 bytes. */
function readReg(sb: SouthBridge, reg: number): [number, number] {
  sb.i2cStart();
  sb.i2cWrite(reg);
  sb.i2cStop();
  sb.i2cRequest();
  const a = sb.i2cRead();
  const b = sb.i2cRead();
  sb.i2cStop();
  return [a, b];
}

function writeReg(sb: SouthBridge, reg: number, value: number) {
  sb.i2cStart();
  sb.i2cWrite(reg | 0x80);
  sb.i2cWrite(value);
  sb.i2cStop();
}

function drain(sb: SouthBridge) {
  const out: [number, number][] = [];
  for (;;) {
    const [state, key] = readReg(sb, REG.FIF);
    if (!state && !key) return out;
    out.push([key, state]);
  }
}

describe('SouthBridge', () => {
  it('reports version and default backlight', () => {
    const sb = new SouthBridge();
    expect(readReg(sb, REG.VER)).toEqual([0, 0x16]);
    expect(readReg(sb, REG.BKL)).toEqual([REG.BKL, 32]);
  });

  it('REG_RST resets the south bridge state only (MicroPython keyboard init sends it)', () => {
    let resets = 0;
    const sb = new SouthBridge({ onReset: () => resets++ });
    writeReg(sb, REG.BKL, 96);
    expect(readReg(sb, REG.BKL)).toEqual([REG.BKL, 96]);
    sb.i2cStart();
    sb.i2cWrite(REG.RST);
    sb.i2cStop();
    expect(resets).toBe(1);
    expect(readReg(sb, REG.BKL)).toEqual([REG.BKL, 32]);
    expect(readReg(sb, REG.VER)).toEqual([0, 0x16]);
  });

  it('reports lowercase letters with press/release', () => {
    const sb = new SouthBridge();
    let t = 100;
    sb.press('a');
    sb.process((t += 20));
    sb.release('a');
    sb.process((t += 20));
    sb.process((t += 20));
    expect(drain(sb)).toEqual([
      [0x61, KeyState.PRESSED],
      [0x61, KeyState.RELEASED],
    ]);
  });

  it('applies shift to symbols and reports modifiers', () => {
    const sb = new SouthBridge();
    let t = 100;
    sb.press('shift_l');
    sb.process((t += 20));
    sb.press('1');
    sb.process((t += 20));
    const events = drain(sb);
    expect(events).toContainEqual([0xa2, KeyState.PRESSED]);
    expect(events).toContainEqual([0x21, KeyState.PRESSED]); // '!'
  });

  it('auto-repeats held printable keys as PRESSED', () => {
    const sb = new SouthBridge();
    let t = 100;
    sb.press('x');
    for (let i = 0; i < 30; i++) sb.process((t += 20));
    const events = drain(sb);
    expect(events.length).toBeGreaterThan(3);
    expect(events.every(([k, s]) => k === 0x78 && s === KeyState.PRESSED)).toBe(true);
  });

  it('Alt+. raises the LCD backlight without reporting the key', () => {
    const sb = new SouthBridge();
    let t = 100;
    sb.press('alt');
    sb.process((t += 20));
    sb.press('period');
    sb.process((t += 20));
    sb.release('period');
    sb.process((t += 20));
    sb.process((t += 20));
    expect(sb.lcdBacklight).toBe(48);
    expect(drain(sb).some(([k]) => k === 0x2e)).toBe(false);
  });

  it('accepts keyboard backlight writes and reports battery', () => {
    const sb = new SouthBridge();
    writeReg(sb, REG.BK2, 100);
    expect(readReg(sb, REG.BK2)).toEqual([REG.BK2, 96]);
    sb.setBattery(57, true);
    expect(readReg(sb, REG.BAT)).toEqual([REG.BAT, 57 | 0x80]);
  });
});

describe('KeyEventQueue + SouthBridge', () => {
  /** Applies a burst of host events delivered at the same instant, then runs the 4 ms scan loop. */
  function run(events: [string, boolean][]) {
    const sb = new SouthBridge();
    const q = new KeyEventQueue();
    for (const [id, down] of events) q.push(id, down);
    for (let t = 4; t < 2000; t += 4) {
      q.apply(sb, t);
      sb.process(t);
    }
    return drain(sb);
  }

  it('keeps Shift+1 shifted and does not lose quick taps', () => {
    const fifo = run([
      ['shift_l', true],
      ['1', true],
      ['1', false],
      ['shift_l', false],
      ['q', true],
      ['q', false],
    ]);
    const pressed = fifo.filter(([, s]) => s === KeyState.PRESSED).map(([k]) => k);
    expect(pressed).toEqual([0xa2, '!'.charCodeAt(0), 'q'.charCodeAt(0)]);
    const released = fifo.filter(([, s]) => s === KeyState.RELEASED).map(([k]) => k);
    expect(released).toContain('q'.charCodeAt(0));
  });

  it('types the key after a shifted character unshifted (typing burst)', () => {
    const text = ':b"a*7';
    const events: [string, boolean][] = [];
    for (const ch of text) {
      const keys = keysForChar(ch)!;
      for (const k of keys) events.push([k, true]);
      for (const k of [...keys].reverse()) events.push([k, false]);
    }
    const typed = run(events)
      .filter(([k, s]) => s === KeyState.PRESSED && k < 0x80)
      .map(([k]) => String.fromCharCode(k))
      .join('');
    expect(typed).toBe(text);
  });
});
