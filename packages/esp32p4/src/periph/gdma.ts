import type { Bus } from '../bus.js';
import type { Regs } from '../regs.js';

/** Peripheral selector values (soc/gdma_channel.h): SPI and SHA on the AXI DMA, I2S on the AHB DMA. */
export const DMA_PERI = { SPI2: 1, SPI3: 2, I2S0: 3, I2S1: 4, I2S2: 5, SHA: 5 } as const;

const DW0_OWNER = 1 << 31;
const DW0_SUC_EOF = 1 << 30;
const INT = { DONE: 1 << 0, EOF: 1 << 1, TOTAL_EOF: 1 << 3 } as const;

/** Where a channel's registers sit. `int` is INT_RAW, followed by ST, ENA and CLR. */
export interface GdmaLayout {
  int(k: number, out: boolean): number;
  conf0(k: number, out: boolean): number;
  /** The link control register: STOP/START at bits 0/1 (OUT) or 1/2 (IN). */
  link(k: number, out: boolean): number;
  /** The first descriptor's address. */
  addr(k: number, out: boolean): number;
  eofDes(k: number): number;
  peri(k: number, out: boolean): number;
}

/** AXI-GDMA: one 0x68-byte block per channel, IN channels first, OUT channels at 0x138. */
export const AXI_LAYOUT: GdmaLayout = (() => {
  const b = (k: number, out: boolean) => (out ? 0x138 : 0) + k * 0x68;
  return {
    int: (k, out) => b(k, out),
    conf0: (k, out) => b(k, out) + 0x10,
    link: (k, out) => b(k, out) + 0x20,
    addr: (k, out) => b(k, out) + 0x24,
    eofDes: (k) => b(k, true) + 0x2c,
    peri: (k, out) => b(k, out) + 0x44,
  };
})();

/** AHB-GDMA: interrupt blocks at 0x0/0x30, channel blocks every 0xc0, link addresses at 0x3ac/0x3b8. */
export const AHB_LAYOUT: GdmaLayout = {
  int: (k, out) => (out ? 0x30 : 0) + k * 0x10,
  conf0: (k, out) => (out ? 0xd0 : 0x70) + k * 0xc0,
  link: (k, out) => (out ? 0xe0 : 0x80) + k * 0xc0,
  addr: (k, out) => (out ? 0x3b8 : 0x3ac) + k * 4,
  eofDes: (k) => 0xe8 + k * 0xc0,
  peri: (k, out) => (out ? 0x100 : 0xa0) + k * 0xc0,
};

/**
 * A general-purpose DMA (3 TX + 3 RX channels) at descriptor level: a peripheral pulls a whole TX
 * link list (until a SUC_EOF descriptor) or one descriptor at a time, or pushes received bytes into
 * an RX list.
 */
export class Gdma {
  /** Next descriptor per channel once started ([0..2] in, [3..5] out), or 0. */
  private link = [0, 0, 0, 0, 0, 0];

  constructor(
    readonly r: Regs,
    readonly bus: Bus,
    private readonly irq: (ch: number, out: boolean, on: boolean) => void,
    private readonly L: GdmaLayout = AXI_LAYOUT,
    readonly channels = 3,
  ) {
    for (let k = 0; k < channels; k++) {
      for (const out of [false, true]) {
        const idx = (out ? 3 : 0) + k;
        const lk = L.link(k, out);
        // OUT: STOP bit 0, START bit 1, RESTART bit 2. IN: AUTO_RET bit 0 (a setting), then
        // STOP bit 1, START bit 2, RESTART bit 3.
        const sh = out ? 0 : 1;
        r.onWrite(lk, (v) => {
          r.set(lk, v & ~(0x7 << sh));
          if (v & (1 << sh)) this.link[idx] = 0; // stop
          if (v & (2 << sh)) this.link[idx] = r.get(L.addr(k, out)) & ~3; // start
        });
        r.onWrite(L.conf0(k, out), (v) => {
          if (v & 1) this.link[idx] = 0; // reset
        });
        const i = L.int(k, out);
        r.onRead(i + 0x4, () => r.get(i) & r.get(i + 0x8));
        r.onWrite(i + 0x8, () => this.update(k, out));
        r.onWrite(i + 0xc, (v) => {
          r.set(i, r.get(i) & ~v);
          r.set(i + 0xc, 0);
          this.update(k, out);
        });
      }
    }
  }

  private update(k: number, out: boolean) {
    const i = this.L.int(k, out);
    this.irq(k, out, (this.r.get(i) & this.r.get(i + 0x8)) !== 0);
  }

  private raise(k: number, out: boolean, bits: number) {
    const i = this.L.int(k, out);
    this.r.set(i, this.r.get(i) | bits);
    this.update(k, out);
  }

  /** The started channel connected to `peri`, or -1. */
  private find(peri: number, out: boolean): number {
    for (let k = 0; k < this.channels; k++)
      if ((this.r.get(this.L.peri(k, out)) & 0x3f) === peri && this.link[(out ? 3 : 0) + k]) return k;
    return -1;
  }

  /** Reads the TX link list of the channel feeding `peri`, up to `max` bytes or the EOF descriptor. */
  txPull(peri: number, max: number): Uint8Array {
    const k = this.find(peri, true);
    if (k < 0) return new Uint8Array(0);
    const bus = this.bus;
    const chunks: Uint8Array[] = [];
    let total = 0;
    let d = this.link[3 + k];
    let last = d;
    for (let guard = 0; d && guard < 4096 && total < max; guard++) {
      const dw0 = bus.read32(d) >>> 0;
      const len = (dw0 >>> 12) & 0xfff;
      const buf = bus.read32(d + 4) >>> 0;
      const n = Math.min(len, max - total);
      const c = new Uint8Array(n);
      for (let i = 0; i < n; i++) c[i] = bus.read8(buf + i);
      chunks.push(c);
      total += n;
      bus.write32(d, (dw0 & ~DW0_OWNER) >>> 0);
      last = d;
      const next = bus.read32(d + 8) >>> 0;
      if (dw0 & DW0_SUC_EOF) {
        d = 0;
        break;
      }
      d = next;
    }
    this.link[3 + k] = d;
    this.r.set(this.L.eofDes(k), last);
    this.raise(k, true, INT.DONE | INT.EOF | INT.TOTAL_EOF);
    const out = new Uint8Array(total);
    let o = 0;
    for (const c of chunks) {
      out.set(c, o);
      o += c.length;
    }
    return out;
  }

  /**
   * Reads the next single TX descriptor of the channel feeding `peri` (for streaming peripherals
   * like I2S, whose drivers keep a descriptor ring going). Returns null when no channel is running.
   */
  txPullOne(peri: number): Uint8Array | null {
    const k = this.find(peri, true);
    if (k < 0) return null;
    const bus = this.bus;
    const d = this.link[3 + k];
    const dw0 = bus.read32(d) >>> 0;
    const len = (dw0 >>> 12) & 0xfff;
    const buf = bus.read32(d + 4) >>> 0;
    const c = new Uint8Array(len);
    for (let i = 0; i < len; i++) c[i] = bus.read8(buf + i);
    bus.write32(d, (dw0 & ~DW0_OWNER) >>> 0);
    this.link[3 + k] = bus.read32(d + 8) >>> 0;
    this.r.set(this.L.eofDes(k), d);
    this.raise(k, true, INT.DONE | (dw0 & DW0_SUC_EOF ? INT.EOF : 0) | (this.link[3 + k] ? 0 : INT.TOTAL_EOF));
    return c;
  }

  /** Writes received bytes into the RX link list of the channel serving `peri`. */
  rxPush(peri: number, data: ArrayLike<number>) {
    const k = this.find(peri, false);
    if (k < 0) return;
    const bus = this.bus;
    let d = this.link[k];
    let o = 0;
    for (let guard = 0; d && guard < 4096; guard++) {
      const dw0 = bus.read32(d) >>> 0;
      const size = dw0 & 0xfff;
      const buf = bus.read32(d + 4) >>> 0;
      const n = Math.min(size, data.length - o);
      for (let i = 0; i < n; i++) bus.write8(buf + i, data[o + i]);
      o += n;
      const done = o >= data.length;
      bus.write32(d, ((dw0 & 0xfff) | (n << 12) | (done ? DW0_SUC_EOF : 0)) >>> 0);
      d = bus.read32(d + 8) >>> 0;
      if (done) break;
    }
    this.link[k] = d;
    this.raise(k, false, INT.DONE | INT.EOF);
  }
}
