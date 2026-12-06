import { describe, expect, it } from 'vitest';
import type { StateMachine } from '@picocalc/rp-core';
import { PioSpiOut } from './pio-spi-out.js';

/** Minimal stand-in for a state machine: a shift configuration and a TX FIFO of words. */
function fakeSm(shiftCtrl: number, words: number[]) {
  const queue = [...words];
  return {
    shiftCtrl,
    txFIFO: {
      get empty() {
        return queue.length === 0;
      },
    },
    hlePullTx: () => queue.shift()!,
  } as unknown as StateMachine;
}
const PULL = (n: number) => (n & 0x1f) << 25;
const SHIFT_RIGHT = 1 << 19;

describe('PioSpiOut', () => {
  it('sends the top byte of each word for an 8-bit left-shifting program', () => {
    const out: number[] = [];
    new PioSpiOut((b) => out.push(b)).onTxWrite(fakeSm(PULL(8), [0x2a000000, 0xff123456]));
    expect(out).toEqual([0x2a, 0xff]);
  });

  it('splits 16-bit pulls into two bytes, MSB first', () => {
    const out: number[] = [];
    new PioSpiOut((b) => out.push(b)).onTxWrite(fakeSm(PULL(16), [0xf81f0000]));
    expect(out).toEqual([0xf8, 0x1f]);
  });

  it('takes bits from the LSB end when shifting right', () => {
    const out: number[] = [];
    // bits leave LSB first: 0x01 -> 1,0,0,0,0,0,0,0 on the wire = 0x80
    new PioSpiOut((b) => out.push(b)).onTxWrite(fakeSm(PULL(8) | SHIFT_RIGHT, [0x01]));
    expect(out).toEqual([0x80]);
  });

  it('carries partial bytes across words and a full 32-bit threshold', () => {
    const out: number[] = [];
    const spi = new PioSpiOut((b) => out.push(b));
    spi.onTxWrite(fakeSm(PULL(4), [0xa0000000]));
    expect(out).toEqual([]);
    spi.onTxWrite(fakeSm(PULL(4), [0x50000000]));
    expect(out).toEqual([0xa5]);
    spi.onTxWrite(fakeSm(PULL(0), [0x01020304])); // threshold 0 means 32
    expect(out).toEqual([0xa5, 1, 2, 3, 4]);
  });

  it('drops a partial byte on reset', () => {
    const out: number[] = [];
    const spi = new PioSpiOut((b) => out.push(b));
    spi.onTxWrite(fakeSm(PULL(4), [0xf0000000]));
    spi.reset();
    spi.onTxWrite(fakeSm(PULL(8), [0x12000000]));
    expect(out).toEqual([0x12]);
  });
});
