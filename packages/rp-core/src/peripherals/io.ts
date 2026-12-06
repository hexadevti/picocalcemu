import { RP2040 } from '../rp2040.js';
import { BasePeripheral, Peripheral } from './peripheral.js';

/** IO_BANK0 interrupt register layout: groups of `words` registers, 8 pins per word. */
export interface IOLayout {
  /** Offset of the last GPIOn_CTRL register. */
  ctrlLast: number;
  /** Offset of INTR0. */
  intr0: number;
  /** Registers per group (INTR, PROC0_INTE, PROC0_INTF, PROC0_INTS, ...). */
  words: number;
}

export const IO_LAYOUT_RP2040: IOLayout = { ctrlLast: 0x0ec, intr0: 0xf0, words: 4 };
export const IO_LAYOUT_RP2350: IOLayout = { ctrlLast: 0x17c, intr0: 0x230, words: 6 };

const GROUP_INTR = 0;
const GROUP_PROC0_INTE = 1;
const GROUP_PROC0_INTF = 2;
const GROUP_PROC0_INTS = 3;

export class RPIO extends BasePeripheral implements Peripheral {
  constructor(
    rp2040: RP2040,
    name: string,
    readonly layout: IOLayout = IO_LAYOUT_RP2040,
  ) {
    super(rp2040, name);
  }

  getPinFromOffset(offset: number) {
    const gpioIndex = offset >>> 3;
    return {
      gpio: this.rp2040.gpio[gpioIndex],
      isCtrl: !!(offset & 0x4),
    };
  }

  /** Decodes an interrupt register offset into (group, first pin), or null. */
  private intReg(offset: number) {
    const { intr0, words } = this.layout;
    if (offset < intr0) return null;
    const word = (offset - intr0) >> 2;
    const group = Math.floor(word / words);
    if (group > GROUP_PROC0_INTS) return null;
    return { group, startIndex: (word % words) * 8 };
  }

  readUint32(offset: number) {
    if (offset <= this.layout.ctrlLast) {
      const { gpio, isCtrl } = this.getPinFromOffset(offset);
      if (!gpio) return 0;
      return isCtrl ? gpio.ctrl : gpio.status;
    }
    const reg = this.intReg(offset);
    if (reg) {
      const { gpio } = this.rp2040;
      let result = 0;
      for (let index = 7; index >= 0; index--) {
        const pin = gpio[index + reg.startIndex];
        result <<= 4;
        if (!pin) {
          continue;
        }
        switch (reg.group) {
          case GROUP_INTR:
            result |= pin.irqStatus;
            break;
          case GROUP_PROC0_INTE:
            result |= pin.irqEnableMask;
            break;
          case GROUP_PROC0_INTF:
            result |= pin.irqForceMask;
            break;
          case GROUP_PROC0_INTS:
            result |= (pin.irqStatus & pin.irqEnableMask) | pin.irqForceMask;
            break;
        }
      }
      return result >>> 0;
    }
    return super.readUint32(offset);
  }

  writeUint32(offset: number, value: number) {
    if (offset <= this.layout.ctrlLast) {
      const { gpio, isCtrl } = this.getPinFromOffset(offset);
      if (gpio && isCtrl) {
        gpio.ctrl = value;
        gpio.checkForUpdates();
      }
      return;
    }
    const reg = this.intReg(offset);
    if (reg) {
      const { gpio } = this.rp2040;
      for (let index = 0; index < 8; index++) {
        const pin = gpio[index + reg.startIndex];
        if (!pin) {
          continue;
        }
        const pinValue = (value >> (index * 4)) & 0xf;
        const pinRawWriteValue = (this.rawWriteValue >> (index * 4)) & 0xf;
        switch (reg.group) {
          case GROUP_INTR:
            pin.updateIRQValue(pinRawWriteValue);
            break;
          case GROUP_PROC0_INTE:
            if (pin.irqEnableMask !== pinValue) {
              pin.irqEnableMask = pinValue;
              this.rp2040.updateIOInterrupt();
            }
            break;
          case GROUP_PROC0_INTF:
            if (pin.irqForceMask !== pinValue) {
              pin.irqForceMask = pinValue;
              this.rp2040.updateIOInterrupt();
            }
            break;
        }
      }
      return;
    }

    super.writeUint32(offset, value);
  }
}
