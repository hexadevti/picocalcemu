import type { Regs } from '../regs.js';

/** A device on an I2C bus, driven at transaction level. */
export interface I2cTarget {
  /** Address phase (START or repeated START, then the address byte). Returns ACK. */
  start(read: boolean): boolean;
  /** A data byte from the controller. Returns ACK. */
  write(b: number): boolean;
  /** A data byte for the controller. */
  read(): number;
  /** STOP. */
  stop(): void;
}

/** INT_RAW bits the model raises. */
const INT = { END_DETECT: 1 << 3, TRANS_COMPLETE: 1 << 7, NACK: 1 << 10 } as const;
const OP = { WRITE: 1, STOP: 2, READ: 3, END: 4, RSTART: 6 } as const;
const CMD0 = 0x58;

/**
 * The HP I2C controller in master mode: firmware fills the TX FIFO (DATA), writes up to 8
 * commands (COMD0..7: RSTART / WRITE n / READ n / STOP / END), and sets CTR.TRANS_START. The
 * commands run at once against the attached targets; the done interrupt follows after the time the
 * bytes take on the wire.
 */
export class I2cController {
  readonly targets = new Map<number, I2cTarget>();
  private tx: number[] = [];
  private rx: number[] = [];
  private cur: I2cTarget | null = null;
  private expectAddr = true;
  private busyUntil = 0;

  constructor(
    readonly r: Regs,
    private readonly irq: (on: boolean) => void,
    private readonly now: () => number,
    private readonly after: (cycles: number, fn: () => void) => void,
    /** CPU cycles per bit on the wire. */
    private readonly bitCycles = 1000,
  ) {
    r.onWrite(0x1c, (v) => {
      if (this.tx.length < 32) this.tx.push(v & 0xff);
    });
    r.onRead(0x1c, () => this.rx.shift() ?? 0);
    r.onRead(0x8, () => {
      const busy = this.now() < this.busyUntil ? 1 << 4 : 0;
      return (Math.min(this.rx.length, 63) << 8) | (Math.min(this.tx.length, 63) << 18) | busy;
    });
    r.onWrite(0x18, (v) => {
      if (v & (1 << 12)) this.rx = [];
      if (v & (1 << 13)) this.tx = [];
    });
    r.onWrite(0x4, (v) => {
      r.set(0x4, v & ~((1 << 5) | (1 << 10) | (1 << 11)));
      if (v & (1 << 10)) {
        this.cur = null;
        this.expectAddr = true;
      }
      if (v & (1 << 5)) this.exec();
    });
    r.onWrite(0x80, (v) => r.set(0x80, v & ~1)); // bus clear: done at once
    r.onRead(0x2c, () => r.get(0x20) & r.get(0x28));
    r.onWrite(0x28, () => this.update());
    r.onWrite(0x24, (v) => {
      r.set(0x20, r.get(0x20) & ~v);
      r.set(0x24, 0);
      this.update();
    });
  }

  private update() {
    this.irq((this.r.get(0x20) & this.r.get(0x28)) !== 0);
  }

  private raise(bits: number, delay: number) {
    this.busyUntil = this.now() + delay;
    this.after(delay, () => {
      this.r.set(0x20, this.r.get(0x20) | bits);
      this.update();
    });
  }

  private exec() {
    const r = this.r;
    let bits = 2; // START + its gap
    for (let i = 0; i < 8; i++) {
      const cmd = r.get(CMD0 + i * 4);
      const op = (cmd >>> 11) & 7;
      const n = cmd & 0xff;
      const ackCheck = (cmd >>> 8) & 1;
      r.set(CMD0 + i * 4, (cmd | 0x80000000) >>> 0);
      switch (op) {
        case OP.RSTART:
          this.expectAddr = true;
          bits += 2;
          break;
        case OP.WRITE:
          for (let k = 0; k < n; k++) {
            const b = this.tx.shift() ?? 0xff;
            bits += 9;
            let ack: boolean;
            if (this.expectAddr) {
              this.expectAddr = false;
              const t = this.targets.get(b >>> 1);
              ack = t ? t.start((b & 1) === 1) : false;
              this.cur = ack ? t! : null;
            } else ack = this.cur ? this.cur.write(b) : false;
            if (!ack && ackCheck) {
              this.cur?.stop();
              this.cur = null;
              this.expectAddr = true;
              this.raise(INT.NACK, bits * this.bitCycles);
              return;
            }
          }
          break;
        case OP.READ:
          for (let k = 0; k < n; k++) {
            this.rx.push(this.cur ? this.cur.read() & 0xff : 0xff);
            bits += 9;
          }
          break;
        case OP.STOP:
          this.cur?.stop();
          this.cur = null;
          this.expectAddr = true;
          this.raise(INT.TRANS_COMPLETE, (bits + 2) * this.bitCycles);
          return;
        case OP.END:
          this.raise(INT.END_DETECT, bits * this.bitCycles);
          return;
        default:
          return;
      }
    }
  }
}
