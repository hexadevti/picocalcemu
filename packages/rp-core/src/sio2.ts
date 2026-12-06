import type { Coprocessor } from './cortex-m33-core.js';
import { IRQ } from './irq.js';
import { RPSIO } from './sio.js';

/*
 * RP2350 SIO. Most of the block matches the RP2040 one (FIFOs, spinlocks, interpolators), but:
 * - the GPIO registers are interleaved lo/hi (OUT 0x10, HI_OUT 0x14, OUT_SET 0x18, ...), and the
 *   hi word holds GPIO 32-47 in bits 15:0, USB DP/DM in 25:24 and the QSPI pins in 31:26;
 * - the hardware divider is gone (0x60-0x7c are reserved);
 * - new: doorbells (0x180-0x18c), the RISC-V machine timer (0x1a4-0x1bc), and the TMDS encoder
 *   (0x1c0-0x1fc, not modelled);
 * - one SIO_IRQ_FIFO per core instead of SIO_IRQ_PROCn (the IRQ remap in RP2350 handles that).
 * The GPIO coprocessor (cp0) reaches the same GPIO state through `gpioCoprocessor`.
 */

// RP2040-layout offsets of the GPIO registers, which the base class implements.
const RP2040_GPIO_LO = 0x10;
const RP2040_GPIO_HI = 0x30;

const GPIO_HI_IN = 0x008;
const GPIO_FIRST = 0x010;
const GPIO_LAST = 0x04c;
const DIV_FIRST = 0x060;
const DIV_LAST = 0x07c;
const DOORBELL_OUT_SET = 0x180;
const DOORBELL_OUT_CLR = 0x184;
const DOORBELL_IN_SET = 0x188;
const DOORBELL_IN_CLR = 0x18c;
const PERI_NONSEC = 0x190;
const RISCV_SOFTIRQ = 0x1a0;
const MTIME_CTRL = 0x1a4;
const MTIME = 0x1b0;
const MTIMEH = 0x1b4;
const MTIMECMP = 0x1b8;
const MTIMECMPH = 0x1bc;
const TMDS_FIRST = 0x1c0;
const TMDS_LAST = 0x1fc;

/** Bits of the hi GPIO word that hold the QSPI pins (SCK, CSn, SD0-3). */
const QSPI_SHIFT = 26;
/** GPIO 32-47 (RP2350B) and the USB DP/DM bits. */
const HI_GPIO_MASK = 0x0300ffff;

/** Register kinds in the order the RP2040 and RP2350 layouts list them. */
const enum Kind {
  OUT = 0,
  OUT_SET = 1,
  OUT_CLR = 2,
  OUT_XOR = 3,
  OE = 4,
  OE_SET = 5,
  OE_CLR = 6,
  OE_XOR = 7,
}

/** GPIO coprocessor op1 order (put, xor, set, clr) to the register-kind order (put, set, clr, xor). */
const COPROC_KIND = [0, 3, 1, 2];

export class RPSIO2 extends RPSIO {
  /** GPIO 32-47 and USB DP/DM output values and enables (the hi word, without the QSPI bits). */
  hiOut = 0;
  hiOe = 0;
  /** Doorbells raised for each core. */
  readonly doorbell = [0, 0];
  periNonsec = 0;
  riscvSoftirq = 0;
  mtimeCtrl = 0xd;
  private mtimeOffset = 0;
  readonly mtimecmp = [0xffffffff, 0xffffffff];
  readonly mtimecmph = [0xffffffff, 0xffffffff];

  /** The GPIO coprocessor (cp0) that each M33 core sees: single-cycle access to the SIO GPIO registers. */
  readonly gpioCoprocessor: Coprocessor = {
    mcr: (_core, op1, _crn, crm, _op2, value) => {
      const oe = crm === 4 || crm === 5;
      if (op1 <= 3) {
        this.gpioOp(crm & 1 ? 1 : 0, COPROC_KIND[op1] + (oe ? 4 : 0), value);
      } else if (op1 >= 5) {
        // single-bit xor/set/clr on pin `value`
        this.bitOp(value, COPROC_KIND[op1 - 4] + (oe ? 4 : 0), true);
      }
    },
    mrc: (_core, _op1, _crn, crm) => {
      switch (crm) {
        case 0:
          return this.readGpio(0, Kind.OUT);
        case 1:
          return this.readGpio(1, Kind.OUT);
        case 4:
          return this.readGpio(0, Kind.OE);
        case 5:
          return this.readGpio(1, Kind.OE);
        case 8:
          return this.rp2040.gpioValues >>> 0;
        case 9:
          return this.hiIn();
      }
      return 0;
    },
    mcrr: (_core, op1, crm, lo, hi) => {
      const oe = crm === 4 ? 4 : 0;
      if (op1 <= 3) {
        const kind = COPROC_KIND[op1] + oe;
        this.gpioOp(0, kind, lo);
        this.gpioOp(1, kind, hi);
      } else if (op1 === 4) {
        // bit put: lo = pin, hi = value
        this.bitOp(lo, (hi & 1 ? Kind.OUT_SET : Kind.OUT_CLR) + oe, true);
      } else if (op1 <= 7) {
        // conditional bit xor/set/clr
        this.bitOp(lo, COPROC_KIND[op1 - 4] + oe, (hi & 1) !== 0);
      } else if (op1 <= 11) {
        // indexed: lo = value, hi = register index (0 = lo word, 1 = hi word)
        this.gpioOp(hi & 1, COPROC_KIND[op1 - 8] + oe, lo);
      }
    },
    mrrc: (_core, _op1, crm) => {
      switch (crm) {
        case 0:
          return [this.readGpio(0, Kind.OUT), this.readGpio(1, Kind.OUT)];
        case 4:
          return [this.readGpio(0, Kind.OE), this.readGpio(1, Kind.OE)];
        case 8:
          return [this.rp2040.gpioValues >>> 0, this.hiIn()];
      }
      return [0, 0];
    },
    cdp: () => {},
  };

  private hiIn() {
    const { qspi } = this.rp2040;
    let result = 0;
    for (let i = 0; i < qspi.length; i++) {
      if (qspi[i].inputValue) result |= 1 << (QSPI_SHIFT + i);
    }
    return result >>> 0;
  }

  private readGpio(hi: number, kind: Kind) {
    if (!hi) {
      return (kind < Kind.OE ? this.gpioValue : this.gpioOutputEnable) >>> 0;
    }
    return kind < Kind.OE
      ? (this.hiOut | (this.qspiGpioValue << QSPI_SHIFT)) >>> 0
      : (this.hiOe | (this.qspiGpioOutputEnable << QSPI_SHIFT)) >>> 0;
  }

  /** Applies a GPIO register write: `hi` selects the word, `kind` the register (see Kind). */
  private gpioOp(hi: number, kind: Kind, value: number) {
    if (!hi) {
      super.writeUint32(RP2040_GPIO_LO + kind * 4, value);
      return;
    }
    super.writeUint32(RP2040_GPIO_HI + kind * 4, value >>> QSPI_SHIFT);
    const v = value & HI_GPIO_MASK;
    const oe = kind >= Kind.OE;
    let reg = oe ? this.hiOe : this.hiOut;
    switch (kind & 3) {
      case 0:
        reg = v;
        break;
      case 1:
        reg |= v;
        break;
      case 2:
        reg &= ~v;
        break;
      case 3:
        reg ^= v;
        break;
    }
    if (oe) this.hiOe = reg;
    else this.hiOut = reg;
  }

  private bitOp(pin: number, kind: Kind, cond: boolean) {
    if (!cond) return;
    pin &= 63;
    this.gpioOp(pin >= 32 ? 1 : 0, kind, 1 << (pin & 31));
  }

  private get mtime() {
    if (!(this.mtimeCtrl & 1)) return this.mtimeOffset;
    // The RISC-V platform timer ticks at 1 MHz once TICKS is set up, as the SDK does.
    return this.mtimeOffset + Math.floor(this.rp2040.clock.nanos / 1000);
  }

  private setMtime(value: number) {
    this.mtimeOffset = value - (this.mtimeCtrl & 1 ? Math.floor(this.rp2040.clock.nanos / 1000) : 0);
  }

  private updateDoorbellIrqs() {
    for (const core of [0, 1]) {
      this.rp2040.setInterruptFor(core, IRQ.SIO_BELL, this.doorbell[core] !== 0);
    }
  }

  override readUint32(offset: number) {
    if (offset >= GPIO_FIRST && offset <= GPIO_LAST) {
      const kind = (offset - GPIO_FIRST) >> 3;
      // the SET/CLR/XOR aliases read as zero
      if (kind === Kind.OUT || kind === Kind.OE) return this.readGpio((offset >> 2) & 1, kind);
      return 0;
    }
    if (offset >= DIV_FIRST && offset <= DIV_LAST) return 0;
    if (offset >= TMDS_FIRST && offset <= TMDS_LAST) return 0;
    const me = this.coreIndex;
    switch (offset) {
      case GPIO_HI_IN:
        return this.hiIn();
      case DOORBELL_OUT_SET:
      case DOORBELL_OUT_CLR:
        return this.doorbell[1 - me];
      case DOORBELL_IN_SET:
      case DOORBELL_IN_CLR:
        return this.doorbell[me];
      case PERI_NONSEC:
        return this.periNonsec;
      case RISCV_SOFTIRQ:
        return this.riscvSoftirq;
      case MTIME_CTRL:
        return this.mtimeCtrl;
      case MTIME:
        return this.mtime >>> 0;
      case MTIMEH:
        return Math.floor(this.mtime / 0x100000000) >>> 0;
      case MTIMECMP:
        return this.mtimecmp[me];
      case MTIMECMPH:
        return this.mtimecmph[me];
    }
    return super.readUint32(offset);
  }

  override writeUint32(offset: number, value: number) {
    if (offset >= GPIO_FIRST && offset <= GPIO_LAST) {
      this.gpioOp((offset >> 2) & 1, (offset - GPIO_FIRST) >> 3, value);
      return;
    }
    if ((offset >= DIV_FIRST && offset <= DIV_LAST) || (offset >= TMDS_FIRST && offset <= TMDS_LAST)) {
      return;
    }
    const me = this.coreIndex;
    switch (offset) {
      case DOORBELL_OUT_SET:
        this.doorbell[1 - me] |= value & 0xff;
        this.updateDoorbellIrqs();
        return;
      case DOORBELL_OUT_CLR:
        this.doorbell[1 - me] &= ~value;
        this.updateDoorbellIrqs();
        return;
      case DOORBELL_IN_SET:
        this.doorbell[me] |= value & 0xff;
        this.updateDoorbellIrqs();
        return;
      case DOORBELL_IN_CLR:
        this.doorbell[me] &= ~value;
        this.updateDoorbellIrqs();
        return;
      case PERI_NONSEC:
        this.periNonsec = value;
        return;
      case RISCV_SOFTIRQ:
        this.riscvSoftirq = value & 0x303;
        return;
      case MTIME_CTRL: {
        const now = this.mtime;
        this.mtimeCtrl = value & 0xf;
        this.setMtime(now);
        return;
      }
      case MTIME:
        this.setMtime(Math.floor(this.mtime / 0x100000000) * 0x100000000 + (value >>> 0));
        return;
      case MTIMEH:
        this.setMtime((value >>> 0) * 0x100000000 + (this.mtime % 0x100000000));
        return;
      case MTIMECMP:
        this.mtimecmp[me] = value >>> 0;
        return;
      case MTIMECMPH:
        this.mtimecmph[me] = value >>> 0;
        return;
    }
    super.writeUint32(offset, value);
  }

  reset() {
    this.doorbell[0] = this.doorbell[1] = 0;
    this.hiOut = this.hiOe = 0;
    this.updateDoorbellIrqs();
  }
}
