// Regression tests for peripheral fixes found while bringing up PicoCalc firmware (picolua, helloworld).
import { describe, expect, it } from 'vitest';
import { MockClock } from '../clock/mock-clock.js';
import { RP2040 } from '../rp2040.js';
import { DREQChannel } from './dma.js';
import type { PIOStateMachineHLE } from './pio.js';

const CLOCKS_BASE = 0x40008000;
const FC0_SRC = CLOCKS_BASE + 0x94;
const FC0_STATUS = CLOCKS_BASE + 0x98;
const FC0_RESULT = CLOCKS_BASE + 0x9c;
const FC0_MIN_KHZ = CLOCKS_BASE + 0x84;

const DMA = 0x50000000;
const CH0_READ_ADDR = DMA + 0x00;
const CH0_WRITE_ADDR = DMA + 0x04;
const CH0_TRANS_COUNT = DMA + 0x08;
const CH0_CTRL_TRIG = DMA + 0x0c;
const DMA_TIMER0 = DMA + 0x420;
const EN = 1;
const SIZE_WORD = 2 << 2;
const INCR_READ = 1 << 4;
const TREQ_TIMER0 = 0x3b;

const PIO0 = 0x50200000;
const FDEBUG = PIO0 + 0x008;
const FDEBUG_TXSTALL = 1 << 24;

describe('FC0 frequency counter', () => {
  it('measures the selected source and reports DONE | PASS', () => {
    const rp = new RP2040(new MockClock());
    rp.writeUint32(FC0_SRC, 5); // xosc
    expect(rp.readUint32(FC0_STATUS) & 0x11).toBe(0x11);
    expect(rp.readUint32(FC0_RESULT) >>> 5).toBe(Math.floor(rp.xoscFreq / 1000));
    rp.writeUint32(FC0_SRC, 9); // clk_sys: runs from ROSC after reset
    expect(rp.readUint32(FC0_RESULT) >>> 5).toBe(Math.floor(rp.roscFreq / 1000));
  });

  it('flags a source below MIN_KHZ as SLOW | FAIL', () => {
    const rp = new RP2040(new MockClock());
    rp.writeUint32(FC0_MIN_KHZ, 0x1000000);
    rp.writeUint32(FC0_SRC, 9);
    const status = rp.readUint32(FC0_STATUS);
    expect(status & (1 << 16)).toBeTruthy(); // FAIL
    expect(status & (1 << 20)).toBeTruthy(); // SLOW
    expect(status & 1).toBe(0); // not PASS
  });
});

describe('DMA pacing', () => {
  function startChannel(rp: RP2040, treq: number, count: number) {
    rp.writeUint32(CH0_READ_ADDR, 0x20000000);
    rp.writeUint32(CH0_WRITE_ADDR, 0x20001000);
    rp.writeUint32(CH0_TRANS_COUNT, count);
    rp.writeUint32(CH0_CTRL_TRIG, EN | SIZE_WORD | INCR_READ | (0 << 11) | (treq << 15));
  }

  it('paces a timer TREQ at clk_sys * X / Y', () => {
    const clock = new MockClock();
    const rp = new RP2040(clock);
    rp.writeUint32(DMA_TIMER0, (1 << 16) | 125); // 125 MHz / 125 = one transfer per microsecond
    startChannel(rp, TREQ_TIMER0, 100);
    clock.advance(10.5);
    expect(rp.readUint32(CH0_TRANS_COUNT)).toBe(90);
  });

  it('grants one transfer per PWM wrap pulse', () => {
    const clock = new MockClock();
    const rp = new RP2040(clock);
    const dreq = DREQChannel.DREQ_PWM_WRAP5;
    startChannel(rp, dreq, 10);
    for (let i = 0; i < 3; i++) {
      rp.dma.setDREQ(dreq);
      clock.advance(1);
    }
    expect(rp.readUint32(CH0_TRANS_COUNT)).toBe(7);
  });
});

describe('PIO HLE', () => {
  it('reports TX stall while an HLE machine has an empty TX FIFO', () => {
    const rp = new RP2040(new MockClock());
    const words: number[] = [];
    const hle: PIOStateMachineHLE = {
      onTxWrite(sm) {
        while (!sm.txFIFO.empty) words.push(sm.hlePullTx());
      },
    };
    rp.pio[0].machines[2].hle = hle;
    rp.writeUint32(FDEBUG, 0xffffffff); // clear sticky bits
    expect(rp.readUint32(FDEBUG) & (FDEBUG_TXSTALL << 2)).toBeTruthy();
    rp.writeUint32(PIO0 + 0x010 + 2 * 4, 0xabcd); // TXF2
    expect(words).toEqual([0xabcd]);
    expect(rp.readUint32(FDEBUG) & (FDEBUG_TXSTALL << 2)).toBeTruthy();
    expect(rp.readUint32(FDEBUG) & (FDEBUG_TXSTALL << 1)).toBe(0); // non-HLE machine untouched
  });
});

describe('SPI with TX and RX DMA', () => {
  it('does not overrun the RX FIFO when both channels start together', () => {
    const clock = new MockClock();
    const rp = new RP2040(clock);
    const SPI0 = 0x4003c000;
    const N = 64;
    rp.spi[0].onTransmit = (v) => rp.spi[0].completeTransmit(v ^ 0xff);
    rp.writeUint32(SPI0 + 0x00, 7); // CR0: 8-bit frames
    rp.writeUint32(SPI0 + 0x24, 3); // DMACR: RX + TX DMA
    rp.writeUint32(SPI0 + 0x04, 2); // CR1: SSE
    for (let i = 0; i < N; i++) rp.writeUint8(0x20000000 + i, i);
    const chan = (ch: number, rd: number, wr: number, ctrl: number) => {
      const base = DMA + ch * 0x40;
      rp.writeUint32(base + 0x00, rd);
      rp.writeUint32(base + 0x04, wr);
      rp.writeUint32(base + 0x08, N);
      rp.writeUint32(base + 0x10, ctrl | (ch << 11)); // AL1_CTRL: no trigger
    };
    chan(0, 0x20000000, SPI0 + 0x08, EN | INCR_READ | (16 << 15)); // DREQ_SPI0_TX
    chan(1, SPI0 + 0x08, 0x20001000, EN | (1 << 5) | (17 << 15)); // INCR_WRITE, DREQ_SPI0_RX
    rp.writeUint32(DMA + 0x430, 0b11); // MULTI_CHAN_TRIGGER
    clock.advance(100);
    expect(rp.readUint32(DMA + 0x40 + 0x08)).toBe(0);
    for (let i = 0; i < N; i++) expect(rp.readUint8(0x20001000 + i)).toBe(i ^ 0xff);
  });

  it('still lets TX-only writes overrun the RX FIFO without stalling', () => {
    const rp = new RP2040(new MockClock());
    const SPI0 = 0x4003c000;
    let sent = 0;
    rp.spi[0].onTransmit = () => {
      sent++;
      rp.spi[0].completeTransmit(0);
    };
    rp.writeUint32(SPI0 + 0x00, 7);
    rp.writeUint32(SPI0 + 0x24, 3); // the SDK always enables both DREQs
    rp.writeUint32(SPI0 + 0x04, 2);
    for (let i = 0; i < 20; i++) rp.writeUint32(SPI0 + 0x08, i);
    expect(sent).toBe(20);
  });
});
