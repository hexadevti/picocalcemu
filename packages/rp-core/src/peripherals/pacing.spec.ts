// Speed features that must not change what firmware observes: idle-poll parking and timed SPI bursts.
import { describe, expect, it } from 'vitest';
import { MockClock } from '../clock/mock-clock.js';
import { RP2040 } from '../rp2040.js';

const SIO = 0xd0000000;
const FIFO_ST = SIO + 0x50;
const FIFO_WR = SIO + 0x54;
const TIMERAWL = 0x40054028;

const SPI0 = 0x4003c000;
const SSPDR = SPI0 + 0x08;
const SSPSR = SPI0 + 0x0c;
const BSY = 1 << 4;
const DMA = 0x50000000;

describe('RP2040.idlePoll', () => {
  it('parks a core polling an empty FIFO and wakes it when the other core pushes', () => {
    const rp = new RP2040(new MockClock());
    for (let i = 0; i < 8; i++) rp.readUint32(FIFO_ST);
    expect(rp.core0.waiting).toBe(false);
    rp.readUint32(FIFO_ST); // the 8th repeat within POLL_PARK_GAP cycles parks it
    expect(rp.core0.waiting).toBe(true);
    rp.selectCore(1);
    rp.writeUint32(FIFO_WR, 1);
    rp.selectCore(0);
    expect(rp.core0.waiting).toBe(false);
    expect(rp.readUint32(FIFO_ST) & 1).toBe(1);
  });

  it('wakes a core parked on the timer once the next microsecond starts', () => {
    const clock = new MockClock();
    const rp = new RP2040(clock);
    for (let i = 0; i < 9; i++) rp.readUint32(TIMERAWL);
    expect(rp.core0.waiting).toBe(true);
    clock.advance(1);
    expect(rp.core0.waiting).toBe(false);
  });

  it('does not park a core whose polls are far apart', () => {
    const rp = new RP2040(new MockClock());
    for (let i = 0; i < 20; i++) {
      rp.readUint32(FIFO_ST);
      rp.core0.cycles += 100;
    }
    expect(rp.core0.waiting).toBe(false);
  });
});

describe('timed SPI', () => {
  // clk_peri 125 MHz / CPSR 250 = 500 kHz: an 8-bit frame takes 16 us.
  const setup = (dma: boolean) => {
    const clock = new MockClock();
    const rp = new RP2040(clock);
    const spi = rp.spi[0];
    spi.timed = true;
    spi.onTransmit = (v) => spi.completeTransmit(v ^ 0xff);
    rp.writeUint32(SPI0 + 0x00, 7); // CR0: 8-bit frames
    rp.writeUint32(SPI0 + 0x10, 250); // CPSR
    if (dma) rp.writeUint32(SPI0 + 0x24, 3); // DMACR: RX + TX DMA
    rp.writeUint32(SPI0 + 0x04, 2); // CR1: SSE
    return { clock, rp };
  };

  it('stays busy for the wire time of the queued frames', () => {
    const { clock, rp } = setup(false);
    for (let i = 0; i < 8; i++) rp.writeUint32(SSPDR, i);
    expect(rp.readUint32(SSPSR) & BSY).toBe(BSY);
    clock.advance(127);
    expect(rp.readUint32(SSPSR) & BSY).toBe(BSY);
    clock.advance(2);
    expect(rp.readUint32(SSPSR) & BSY).toBe(0);
    for (let i = 0; i < 8; i++) expect(rp.readUint32(SSPDR)).toBe(i ^ 0xff);
  });

  it('streams a DMA transfer in order, at wire speed, without RX overrun', () => {
    const { clock, rp } = setup(true);
    const N = 64;
    for (let i = 0; i < N; i++) rp.writeUint8(0x20000000 + i, i);
    const chan = (ch: number, rd: number, wr: number, ctrl: number) => {
      const base = DMA + ch * 0x40;
      rp.writeUint32(base + 0x00, rd);
      rp.writeUint32(base + 0x04, wr);
      rp.writeUint32(base + 0x08, N);
      rp.writeUint32(base + 0x10, ctrl | (ch << 11));
    };
    chan(0, 0x20000000, SSPDR, 1 | (1 << 4) | (16 << 15)); // INCR_READ, DREQ_SPI0_TX
    chan(1, SSPDR, 0x20001000, 1 | (1 << 5) | (17 << 15)); // INCR_WRITE, DREQ_SPI0_RX
    rp.writeUint32(DMA + 0x430, 0b11); // MULTI_CHAN_TRIGGER
    clock.advance(N * 16 - 20);
    expect(rp.readUint32(DMA + 0x40 + 0x08)).toBeGreaterThan(0);
    clock.advance(100);
    expect(rp.readUint32(DMA + 0x40 + 0x08)).toBe(0);
    expect(rp.readUint32(SPI0 + 0x18) & 1).toBe(0); // RIS: no RX overrun
    for (let i = 0; i < N; i++) expect(rp.readUint8(0x20001000 + i)).toBe(i ^ 0xff);
  });

  it('sends a TX-only DMA stream (an LCD) once and in order, at wire speed', () => {
    const { clock, rp } = setup(false);
    const N = 200;
    const sent: number[] = [];
    const spi = rp.spi[0];
    spi.onTransmit = (v) => {
      sent.push(v);
      spi.completeTransmit(0);
    };
    for (let i = 0; i < N; i++) rp.writeUint8(0x20000000 + i, i);
    rp.writeUint32(DMA + 0x00, 0x20000000);
    rp.writeUint32(DMA + 0x04, SSPDR);
    rp.writeUint32(DMA + 0x08, N);
    rp.writeUint32(DMA + 0x0c, 1 | (1 << 4) | (16 << 15)); // EN, INCR_READ, DREQ_SPI0_TX: trigger
    // The last frame leaves the wire N frame times (16 us each) after the first.
    clock.advance(N * 16 - 20);
    expect(rp.readUint32(SSPSR) & BSY).toBe(BSY);
    clock.advance(120);
    expect(rp.readUint32(SSPSR) & BSY).toBe(0);
    expect(sent).toEqual(Array.from({ length: N }, (_, i) => i));
    expect(rp.readUint32(DMA + 0x08)).toBe(0);
  });
});

describe('PIO cycle counter fast path', () => {
  // Arduino-Pico ccount.pio at instructions 30-31: `cnt: jmp x-- cnt` / `jmp y-- cnt`, wrap 30..31.
  const setup = (x: number, y: number) => {
    const rp = new RP2040(new MockClock());
    const pio = rp.pio[1];
    pio.instructions[30] = 0x005e;
    pio.instructions[31] = 0x009e;
    const sm = pio.machines[0];
    sm.execCtrl = 0x1ff00;
    sm.pc = 30;
    sm.x = x;
    sm.y = y;
    sm.enabled = true;
    pio.stopped = false;
    return { pio, sm };
  };

  it('matches cycle-by-cycle execution across an x underflow', () => {
    for (const [x, y, n] of [
      [5, 3, 40],
      [0, 0, 7],
      [1000, 2, 999],
      [3, 0, 1],
    ]) {
      const fast = setup(x, y);
      const slow = setup(x, y);
      expect(fast.sm.isCycleCounter).toBe(true);
      fast.pio.stepCycles(n);
      for (let i = 0; i < n; i++) slow.sm.step();
      expect([fast.sm.x, fast.sm.y, fast.sm.pc]).toEqual([slow.sm.x, slow.sm.y, slow.sm.pc]);
    }
  });

  it('does not take the fast path for other programs', () => {
    const { pio, sm } = setup(5, 5);
    pio.instructions[31] = 0x1f9e; // same jump with a delay
    expect(sm.isCycleCounter).toBe(false);
    expect(pio.needsFineStepping).toBe(true);
  });
});
