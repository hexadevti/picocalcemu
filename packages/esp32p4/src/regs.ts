import type { Io } from './bus.js';

/**
 * A 4 KB peripheral register block that behaves like RAM by default (a write is read back), with
 * per-register read and write hooks for the registers that do something.
 */
export class Regs implements Io {
  r: Uint32Array = new Uint32Array(1024);
  /** Set by place: one byte per word, 1 where reads must call read() (see WasmJit.mirror). */
  private hooks: Uint8Array | null = null;
  /** Hooks by word index (arrays: these are on the IO hot path). */
  private readonly rd: ((() => number) | null)[] = new Array(1024).fill(null);
  private readonly wr: (((v: number, old: number) => void) | null)[] = new Array(1024).fill(null);
  /** Offsets accessed so far (debug: which registers firmware uses). */
  touched: Set<number> | null = null;

  constructor(
    readonly name: string,
    readonly base: number,
  ) {}

  /** Read hook for the word at `off`. */
  onRead(off: number, fn: () => number) {
    this.rd[off >> 2] = fn;
    if (this.hooks) this.hooks[off >> 2] = 1;
    return this;
  }

  /** Write hook for the word at `off`: gets the merged new value (already stored) and the old one. */
  onWrite(off: number, fn: (v: number, old: number) => void) {
    this.wr[off >> 2] = fn;
    return this;
  }

  read(off: number, _size: number): number {
    const w = off & ~3;
    this.touched?.add(w);
    const h = this.rd[w >> 2];
    return h ? h() : this.r[w >> 2];
  }

  write(off: number, v: number, size: number) {
    const w = off & ~3;
    this.touched?.add(w);
    const old = this.r[w >> 2];
    let nv = v >>> 0;
    if (size !== 4) {
      const sh = (off & 3) * 8;
      const m = (size === 1 ? 0xff : 0xffff) << sh;
      nv = ((old & ~m) | ((v << sh) & m)) >>> 0;
    }
    this.r[w >> 2] = nv;
    this.wr[w >> 2]?.(nv, old);
  }

  /**
   * Moves the registers to `r` (another code reads it directly) and marks in `hooks` the words
   * with a read hook, now and later. Direct reads skip `touched`: set it before placing.
   */
  place(r: Uint32Array, hooks: Uint8Array) {
    r.set(this.r);
    this.r = r;
    this.hooks = hooks;
    for (let i = 0; i < 1024; i++) hooks[i] = this.rd[i] || this.touched ? 1 : 0;
  }

  get(off: number) {
    return this.r[off >> 2];
  }

  set(off: number, v: number) {
    this.r[off >> 2] = v >>> 0;
  }
}
