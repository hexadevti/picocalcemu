/**
 * Write-only SPI driven by a PIO state machine (e.g. the pico-examples `st7789_lcd` program:
 * `out pins, 1 side 0` / `nop side 1`, used by some PicoCalc firmware for the LCD instead of SPI1).
 *
 * Running that program cycle by cycle costs two PIO steps per bit, so it is attached as a high-level
 * hook: every TX FIFO word is cut into `pull threshold` bits, in the order the OUT shifter sends
 * them, and regrouped into bytes (MSB first on the wire) for the device.
 */
import type { PIOStateMachineHLE, StateMachine } from '@picocalc/rp-core';

const SHIFTCTRL_OUT_SHIFTDIR = 1 << 19;

export class PioSpiOut implements PIOStateMachineHLE {
  private acc = 0;
  private bits = 0;

  /** @param onByte receives each complete byte as it leaves the state machine */
  constructor(private readonly onByte: (value: number) => void) {}

  reset() {
    this.acc = 0;
    this.bits = 0;
  }

  onTxWrite(sm: StateMachine) {
    const shiftRight = (sm.shiftCtrl & SHIFTCTRL_OUT_SHIFTDIR) !== 0;
    const threshold = (sm.shiftCtrl >>> 25) & 0x1f || 32;
    while (!sm.txFIFO.empty) {
      const word = sm.hlePullTx() >>> 0;
      if (threshold === 8 && !shiftRight) {
        // Fast path for the common case: one byte per FIFO write, MSB first.
        if (this.bits === 0) {
          this.onByte(word >>> 24);
          continue;
        }
      }
      for (let i = 0; i < threshold; i++) {
        const bit = shiftRight ? (word >>> i) & 1 : (word >>> (31 - i)) & 1;
        this.acc = (this.acc << 1) | bit;
        if (++this.bits === 8) {
          this.onByte(this.acc & 0xff);
          this.acc = 0;
          this.bits = 0;
        }
      }
    }
  }
}
