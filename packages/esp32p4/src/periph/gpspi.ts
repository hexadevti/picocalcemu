import type { Regs } from '../regs.js';
import type { Gdma } from './gdma.js';

const W0 = 0x98;
const TRANS_DONE = 1 << 12;

/**
 * A general-purpose SPI controller (GPSPI2/3) in master mode. A USR transaction runs at once:
 * command, address, then the data phase from W0..W15 or the GDMA TX list, with MISO bytes going
 * back to the buffer or the GDMA RX list. TRANS_DONE follows after the transaction's wire time.
 */
export class GpSpi {
  /** Full-duplex byte exchange with whatever is selected on the bus. */
  device: (mosi: number) => number = () => 0xff;
  private doneAt = 0;

  constructor(
    readonly r: Regs,
    private readonly dma: Gdma,
    private readonly peri: number,
    private readonly irq: (on: boolean) => void,
    private readonly now: () => number,
    private readonly after: (cycles: number, fn: () => void) => void,
    /** CPU cycles per SPI bit (400 MHz / 40 MHz). */
    public bitCycles = 10,
  ) {
    r.onWrite(0x0, (v) => {
      r.set(0x0, v & ~(1 << 23)); // UPDATE applies at once
      if (v & (1 << 24)) this.exec();
    });
    r.onRead(0x40, () => r.get(0x3c) & r.get(0x34));
    r.onWrite(0x34, () => this.update());
    r.onWrite(0x38, (v) => {
      r.set(0x3c, r.get(0x3c) & ~v);
      r.set(0x38, 0);
      this.update();
    });
    r.onWrite(0x44, (v) => {
      r.set(0x3c, r.get(0x3c) | v);
      r.set(0x44, 0);
      this.update();
    });
  }

  private update() {
    this.irq((this.r.get(0x3c) & this.r.get(0x34)) !== 0);
  }

  private exec() {
    const r = this.r;
    const user = r.get(0x10);
    const user1 = r.get(0x14);
    const user2 = r.get(0x18);
    const dmaConf = r.get(0x30);
    const dev = this.device;
    let bits = 0;
    const sendBits = (value: number, n: number) => {
      // Command and address go out MSB first, a byte at a time (all real users have n % 8 == 0).
      for (let s = n - 8; s >= 0; s -= 8) dev((value >>> s) & 0xff);
      bits += n;
    };
    if (user & (1 << 31)) {
      const n = ((user2 >>> 28) & 0xf) + 1;
      // The command is stored LSB-first-byte-swapped for 16-bit commands: send its low byte first.
      const v = user2 & 0xffff;
      sendBits(n > 8 ? ((v & 0xff) << 8) | (v >>> 8) : v, n);
    }
    if (user & (1 << 30)) sendBits(r.get(0x4) >>> 0, ((user1 >>> 27) & 0x1f) + 1);
    if (user & (1 << 29)) bits += (user1 & 0xff) + 1;
    const nBytes = ((r.get(0x1c) & 0x3ffff) + 1 + 7) >> 3;
    const mosi = (user & (1 << 27)) !== 0;
    const miso = (user & (1 << 28)) !== 0;
    if (mosi || miso) {
      const dmaTx = mosi && (dmaConf & (1 << 28)) !== 0;
      const dmaRx = miso && (dmaConf & (1 << 27)) !== 0;
      const tx = dmaTx ? this.dma.txPull(this.peri, nBytes) : null;
      const hiOut = user & (1 << 25) ? 32 : 0;
      const hiIn = user & (1 << 24) ? 32 : 0;
      const rx = new Uint8Array(miso ? nBytes : 0);
      // Full duplex (DOUTDIN) exchanges data both ways at once; half duplex runs MOSI then MISO.
      const duplex = (user & 1) !== 0;
      if (mosi) {
        for (let i = 0; i < nBytes; i++) {
          const b = tx ? (tx[i] ?? 0) : this.wbuf(hiOut + i);
          const got = dev(b);
          if (miso && duplex) rx[i] = got;
        }
        bits += nBytes * 8;
      }
      if (miso && !(mosi && duplex)) {
        for (let i = 0; i < nBytes; i++) rx[i] = dev(0xff);
        bits += nBytes * 8;
      }
      if (miso) {
        if (dmaRx) this.dma.rxPush(this.peri, rx);
        else for (let i = 0; i < rx.length && hiIn + i < 64; i++) this.setWbuf(hiIn + i, rx[i]);
      }
    }
    const dt = Math.max(1, bits * this.bitCycles);
    const at = this.now() + dt;
    this.doneAt = at;
    this.after(dt, () => {
      if (this.doneAt !== at) return;
      r.set(0x0, r.get(0x0) & ~(1 << 24));
      r.set(0x3c, r.get(0x3c) | TRANS_DONE);
      this.update();
    });
  }

  private wbuf(i: number) {
    return (this.r.get(W0 + (i & ~3)) >>> ((i & 3) * 8)) & 0xff;
  }

  private setWbuf(i: number, b: number) {
    const o = W0 + (i & ~3);
    const sh = (i & 3) * 8;
    this.r.set(o, (this.r.get(o) & ~(0xff << sh)) | (b << sh));
  }
}
