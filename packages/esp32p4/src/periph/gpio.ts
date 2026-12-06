import type { Regs } from '../regs.js';

export const GPIO_PINS = 55;

/**
 * GPIO output/input registers (pins 0-31 in OUT/IN/ENABLE, 32-54 in OUT1/IN1/ENABLE1). Output
 * changes are reported per pin; inputs read the driven level for output pins and `input` otherwise.
 */
export class Gpio {
  /** External level per pin (pull-ups by default). */
  readonly input = new Uint8Array(GPIO_PINS).fill(1);
  onChange: (pin: number, level: boolean) => void = () => {};

  constructor(readonly r: Regs) {
    for (const [hi, base] of [
      [0, 0x4],
      [1, 0x10],
    ] as const) {
      const setOut = (v: number, old: number) => {
        r.set(base, v);
        this.changed(hi * 32, v ^ old, v);
      };
      r.onWrite(base, (v, old) => setOut(v, old));
      r.onWrite(base + 4, (v) => {
        const old = r.get(base);
        r.set(base + 4, 0);
        setOut(old | v, old);
      });
      r.onWrite(base + 8, (v) => {
        const old = r.get(base);
        r.set(base + 8, 0);
        setOut(old & ~v, old);
      });
      const en = 0x20 + hi * 0xc;
      r.onWrite(en + 4, (v) => {
        r.set(en, r.get(en) | v);
        r.set(en + 4, 0);
      });
      r.onWrite(en + 8, (v) => {
        r.set(en, r.get(en) & ~v);
        r.set(en + 8, 0);
      });
      r.onRead(0x3c + hi * 4, () => {
        const out = r.get(base);
        const oe = r.get(en);
        let v = 0;
        for (let b = 0; b < 32 && hi * 32 + b < GPIO_PINS; b++) {
          const lvl = oe & (1 << b) ? (out >>> b) & 1 : this.input[hi * 32 + b];
          v |= lvl << b;
        }
        return v >>> 0;
      });
    }
  }

  private changed(first: number, diff: number, v: number) {
    for (let b = 0; diff && b < 32; b++, diff >>>= 1)
      if (diff & 1 && first + b < GPIO_PINS) this.onChange(first + b, ((v >>> b) & 1) === 1);
  }

  /** The level the pin's output register drives. */
  out(pin: number): boolean {
    return ((this.r.get(pin < 32 ? 0x4 : 0x10) >>> (pin & 31)) & 1) === 1;
  }
}
