import { BasePeripheral, Peripheral } from './peripheral.js';

const FRCE_ON = 0x00;
const FRCE_OFF = 0x04;
const WDSEL = 0x08;
const DONE = 0x0c;

const PSM_BITS_MASK = 0x0001ffff;
const PSM_PROC1 = 1 << 16;

export class RPPSM extends BasePeripheral implements Peripheral {
  /** Domain mask and the PROC1 bit: RP2040 0x1ffff/bit 16, RP2350 0x1ffffff/bit 24. */
  bitsMask = PSM_BITS_MASK;
  proc1Bit = PSM_PROC1;
  private frceOn = 0;
  private frceOff = 0;
  private wdsel = 0;

  readUint32(offset: number) {
    switch (offset) {
      case FRCE_ON:
        return this.frceOn;
      case FRCE_OFF:
        return this.frceOff;
      case WDSEL:
        return this.wdsel;
      case DONE:
        // Domains are ready unless forced off (FRCE_ON overrides FRCE_OFF)
        return (this.bitsMask & ~this.frceOff) | (this.frceOn & this.frceOff);
    }
    return super.readUint32(offset);
  }

  writeUint32(offset: number, value: number) {
    switch (offset) {
      case FRCE_ON:
        this.frceOn = value & this.bitsMask;
        break;
      case FRCE_OFF:
        this.frceOff = value & this.bitsMask;
        this.rp2040.setCore1Off(!!(this.frceOff & this.proc1Bit));
        break;
      case WDSEL:
        this.wdsel = value & this.bitsMask;
        break;
      default:
        super.writeUint32(offset, value);
        break;
    }
  }
}
