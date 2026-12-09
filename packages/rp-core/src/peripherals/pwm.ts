import { IClock } from '../clock/clock.js';
import { IRQ } from '../irq.js';
import { Timer32, Timer32PeriodicAlarm, TimerMode } from '../utils/timer32.js';
import { DREQChannel } from './dma.js';
import { BasePeripheral, Peripheral } from './peripheral.js';
import type { RP2040 } from '../rp2040.js';

/** Control and status register */
const CHn_CSR = 0x00;
/**
 * INT and FRAC form a fixed-point fractional number.
 * Counting rate is system clock frequency divided by this number.
 * Fractional division uses simple 1st-order sigma-delta.
 */
const CHn_DIV = 0x04;
/** Direct access to the PWM counter */
const CHn_CTR = 0x08;
/** Counter compare values */
const CHn_CC = 0x0c;
/** Counter wrap value */
const CHn_TOP = 0x10;

/**
 * This register aliases the CSR_EN bits for all channels.
 * Writing to this register allows multiple channels to be enabled
 * or disabled simultaneously, so they can run in perfect sync.
 * For each channel, there is only one physical EN register bit,
 * which can be accessed through here or CHx_CSR.
 */
const EN = 0xa0;
/** Raw Interrupts */
const INTR = 0xa4;
/** Interrupt Enable */
const INTE = 0xa8;
/** Interrupt Force */
const INTF = 0xac;
/** Interrupt status after masking & forcing */
const INTS = 0xb0;

/**
 * Chip variant: RP2040 has 8 slices and one interrupt output; RP2350 has 12 slices (EN at 0xf0)
 * and two interrupt outputs (IRQ0_INTE/F/S at 0xf8, IRQ1_INTE/F/S at 0x104).
 */
export interface PWMConfig {
  slices: number;
  /** Number of GPIOs on the chip (slices map to GPIO 2n/2n+1, repeating every 16 pins). */
  gpioCount: number;
  /** Interrupt line for each interrupt output (RP2040 numbering, remapped by the chip). */
  irqs: number[];
}

/* CHn_CSR bits */
const CSR_PH_ADV = 1 << 7;
const CSR_PH_RET = 1 << 6;
const CSR_DIVMODE_SHIFT = 4;
const CSR_DIVMODE_MASK = 0x3;
const CSR_B_INV = 1 << 3;
const CSR_A_INV = 1 << 2;
const CSR_PH_CORRECT = 1 << 1;
const CSR_EN = 1 << 0;

enum PWMDivMode {
  FreeRunning,
  BGated,
  BRisingEdge,
  BFallingEdge,
}

class PWMChannel {
  readonly timer = new Timer32(this.clock, this.pwm.clockFreq);
  readonly alarmA = new Timer32PeriodicAlarm(this.timer, () => {
    this.setA(false);
  });
  readonly alarmB = new Timer32PeriodicAlarm(this.timer, () => {
    this.setB(false);
  });
  readonly alarmBottom = new Timer32PeriodicAlarm(this.timer, () => this.wrap());

  csr: number = 0;
  div: number = 0;
  cc: number = 0;
  top: number = 0;
  lastBValue = false;
  countingUp = true;
  ccUpdated = false;
  topUpdated = false;
  tickCounter = 0;
  divMode = PWMDivMode.FreeRunning;
  private quiet = false;

  /**
   * The slice's pins only feed something that follows the duty cycle (CC / TOP), such as an audio
   * low-pass filter, and nobody watches their logic level: skip the compare-edge alarms and pin
   * toggles, which at audio PWM rates cost tens of thousands of events per simulated second.
   * Wrap (interrupt, DREQ, double-buffered CC / TOP) still runs exactly.
   */
  get quietOutputs() {
    return this.quiet;
  }
  set quietOutputs(value: boolean) {
    this.quiet = value;
    this.alarmA.enable = !value;
    this.alarmB.enable = !value;
  }

  // GPIO pin indices: Table 525. Mapping of PWM channels to GPIO pins on RP2040
  // (RP2350: slices 8-11 are on GPIO 32-39 and 40-47 only exist on the RP2350B.)
  readonly pinA1 = this.pin(this.index < 8 ? this.index * 2 : 32 + (this.index - 8) * 2);
  readonly pinB1 = this.pinA1 < 0 ? -1 : this.pinA1 + 1;
  readonly pinA2 = this.pin(this.index < 8 ? 16 + this.index * 2 : 40 + (this.index - 8) * 2);
  readonly pinB2 = this.pinA2 < 0 ? -1 : this.pinA2 + 1;

  private pin(n: number) {
    return n + 1 < this.pwm.config.gpioCount ? n : -1;
  }

  constructor(
    private pwm: RPPWM,
    readonly clock: IClock,
    readonly index: number,
  ) {
    this.alarmA.enable = true;
    this.alarmB.enable = true;
    this.alarmBottom.enable = true;
  }

  readRegister(offset: number) {
    switch (offset) {
      case CHn_CSR:
        return this.csr;
      case CHn_DIV:
        return this.div;
      case CHn_CTR:
        return this.timer.counter;
      case CHn_CC:
        return this.cc;
      case CHn_TOP:
        return this.top;
    }
    /* Shouldn't get here */
    return 0;
  }

  writeRegister(offset: number, value: number) {
    switch (offset) {
      case CHn_CSR:
        if (value & CSR_EN && !(this.csr & CSR_EN)) {
          this.updateDoubleBuffered();
        }
        // PH_ADV and PH_RET are self-clearing, so they never appear in the stored csr value
        this.csr = value & ~(CSR_PH_ADV | CSR_PH_RET);
        if (value & CSR_EN) {
          if (value & CSR_PH_ADV) {
            this.timer.advance(1);
          }
          if (value & CSR_PH_RET) {
            this.timer.advance(-1);
          }
        }
        this.divMode = (this.csr >> CSR_DIVMODE_SHIFT) & CSR_DIVMODE_MASK;
        this.setBDirection(this.divMode === PWMDivMode.FreeRunning);
        this.updateEnable();
        this.lastBValue = this.gpioBValue;
        this.timer.mode = value & CSR_PH_CORRECT ? TimerMode.ZigZag : TimerMode.Increment;
        break;
      case CHn_DIV: {
        this.div = value & 0x000f_ffff;
        const intValue = (value >> 4) & 0xff;
        const fracValue = value & 0xf;
        this.timer.prescaler = (intValue ? intValue : 256) + fracValue / 16;
        break;
      }
      case CHn_CTR:
        this.timer.set(value & 0xffff);
        break;
      case CHn_CC:
        this.cc = value;
        this.ccUpdated = true;
        this.pwm.ccListener?.(this.index);
        break;
      case CHn_TOP:
        this.top = value & 0xffff;
        this.topUpdated = true;
        break;
    }
  }

  reset() {
    this.writeRegister(CHn_CSR, 0);
    this.writeRegister(CHn_DIV, 0x01 << 4);
    this.writeRegister(CHn_CTR, 0);
    this.writeRegister(CHn_CC, 0);
    this.writeRegister(CHn_TOP, 0xffff);
    this.countingUp = true;
    this.timer.enable = false;
    this.timer.reset();
  }

  private updateDoubleBuffered() {
    if (this.ccUpdated) {
      this.alarmB.target = this.cc >>> 16;
      this.alarmA.target = this.cc & 0xffff;
      this.ccUpdated = false;
    }
    if (this.topUpdated) {
      this.timer.top = this.top;
      this.topUpdated = false;
    }
  }

  private wrap() {
    this.pwm.channelInterrupt(this.index);
    this.updateDoubleBuffered();
    if (!this.quiet && !(this.csr & CSR_PH_CORRECT)) {
      this.setA(this.alarmA.target > 0);
      this.setB(this.alarmB.target > 0);
    }
  }

  setA(value: boolean) {
    if (this.csr & CSR_A_INV) {
      value = !value;
    }
    if (this.pinA1 >= 0) this.pwm.gpioSet(this.pinA1, value);
    if (this.pinA2 >= 0) {
      this.pwm.gpioSet(this.pinA2, value);
    }
  }

  setB(value: boolean) {
    if (this.csr & CSR_B_INV) {
      value = !value;
    }
    if (this.pinB1 >= 0) this.pwm.gpioSet(this.pinB1, value);
    if (this.pinB2 >= 0) {
      this.pwm.gpioSet(this.pinB2, value);
    }
  }

  get gpioBValue() {
    return (
      (this.pinB1 >= 0 && this.pwm.gpioRead(this.pinB1)) || (this.pinB2 > 0 ? this.pwm.gpioRead(this.pinB2) : false)
    );
  }

  setBDirection(value: boolean) {
    if (this.pinB1 >= 0) this.pwm.gpioSetDir(this.pinB1, value);
    if (this.pinB2 >= 0) {
      this.pwm.gpioSetDir(this.pinB2, value);
    }
  }

  gpioBChanged() {
    const value = this.gpioBValue;
    if (value === this.lastBValue) {
      return;
    }
    this.lastBValue = value;
    switch (this.divMode) {
      case PWMDivMode.BGated:
        this.updateEnable();
        break;

      case PWMDivMode.BRisingEdge:
        if (value) {
          this.tickCounter++;
        }
        break;

      case PWMDivMode.BFallingEdge:
        if (!value) {
          this.tickCounter++;
        }
        break;
    }

    if (this.tickCounter >= this.timer.prescaler) {
      this.timer.advance(1);
      this.tickCounter -= this.timer.prescaler;
    }
  }

  updateEnable() {
    const { csr, divMode } = this;
    const enable = !!(csr & CSR_EN);
    this.timer.enable =
      enable &&
      (divMode === PWMDivMode.FreeRunning || (divMode === PWMDivMode.BGated && this.gpioBValue));
  }

  get en(): number {
    return this.csr & CSR_EN;
  }

  set en(value: number) {
    if (value && !(this.csr & CSR_EN)) {
      this.updateDoubleBuffered();
    }
    if (value) {
      this.csr |= CSR_EN;
    } else {
      this.csr &= ~CSR_EN;
    }
    this.updateEnable();
  }
}

export class RPPWM extends BasePeripheral implements Peripheral {
  readonly channels: PWMChannel[];
  private intRaw = 0;
  /** Enable and force masks per interrupt output. */
  private intEnable = [0, 0];
  private intForce = [0, 0];
  private readonly intMask: number;
  /** Offset of the EN register (the slice registers come first). */
  private readonly enOffset: number;

  gpioValue = 0;
  gpioDirection = 0;
  /** Called after any slice's CC register is written (audio uses it to average the duty). */
  ccListener: ((slice: number) => void) | null = null;

  constructor(
    rp2040: RP2040,
    name: string,
    readonly config: PWMConfig = { slices: 8, gpioCount: 30, irqs: [IRQ.PWM_WRAP] },
  ) {
    super(rp2040, name);
    this.intMask = (1 << config.slices) - 1;
    this.enOffset = config.slices * 0x14;
    this.channels = [];
    for (let i = 0; i < config.slices; i++) {
      this.channels.push(new PWMChannel(this, rp2040.clock, i));
    }
  }

  /** Interrupt status (after masking and forcing) of output 0. */
  get intStatus() {
    return this.intStatusOf(0);
  }

  intStatusOf(irq: number) {
    return (this.intRaw & this.intEnable[irq]) | this.intForce[irq];
  }

  readUint32(offset: number) {
    const en = this.enOffset;
    if (offset < en) {
      const channel = Math.floor(offset / 0x14);
      return this.channels[channel].readRegister(offset % 0x14);
    }
    if (offset === en) {
      let value = 0;
      for (let i = 0; i < this.channels.length; i++) value |= (this.channels[i].en ? 1 : 0) << i;
      return value;
    }
    if (offset === en + 4) return this.intRaw;
    const reg = (offset - en - 8) >>> 2;
    const irq = Math.floor(reg / 3);
    if (irq < this.config.irqs.length) {
      switch (reg % 3) {
        case 0:
          return this.intEnable[irq];
        case 1:
          return this.intForce[irq];
        case 2:
          return this.intStatusOf(irq);
      }
    }
    return super.readUint32(offset);
  }

  writeUint32(offset: number, value: number) {
    const en = this.enOffset;
    if (offset < en) {
      const channel = Math.floor(offset / 0x14);
      return this.channels[channel].writeRegister(offset % 0x14, value);
    }
    if (offset === en) {
      for (let i = 0; i < this.channels.length; i++) this.channels[i].en = value & (1 << i);
      return;
    }
    if (offset === en + 4) {
      this.intRaw &= ~(value & this.intMask);
      this.checkInterrupts();
      return;
    }
    const reg = (offset - en - 8) >>> 2;
    const irq = Math.floor(reg / 3);
    if (irq < this.config.irqs.length && reg % 3 !== 2) {
      if (reg % 3 === 0) this.intEnable[irq] = value & this.intMask;
      else this.intForce[irq] = value & this.intMask;
      this.checkInterrupts();
      return;
    }
    super.writeUint32(offset, value);
  }

  get clockFreq() {
    return this.rp2040.clkSys;
  }

  channelInterrupt(index: number) {
    this.intRaw |= 1 << index;
    this.checkInterrupts();

    // We also set the DMA Request (DREQ) for the channel
    this.rp2040.dma.setDREQ(
      index < 8 ? DREQChannel.DREQ_PWM_WRAP0 + index : DREQChannel.DREQ_PWM_WRAP8 + index - 8,
    );
  }

  checkInterrupts() {
    const { irqs } = this.config;
    for (let i = 0; i < irqs.length; i++) {
      this.rp2040.setInterrupt(irqs[i], !!this.intStatusOf(i));
    }
  }

  gpioSet(index: number, value: boolean) {
    const bit = 1 << index;
    const newGpioValue = value ? this.gpioValue | bit : this.gpioValue & ~bit;
    if (this.gpioValue != newGpioValue) {
      this.gpioValue = newGpioValue;
      this.rp2040.gpio[index].checkForUpdates();
    }
  }

  gpioSetDir(index: number, output: boolean) {
    const bit = 1 << index;
    const newGpioDirection = output ? this.gpioDirection | bit : this.gpioDirection & ~bit;
    if (this.gpioDirection != newGpioDirection) {
      this.gpioDirection = newGpioDirection;
      this.rp2040.gpio[index].checkForUpdates();
    }
  }

  gpioRead(index: number) {
    return this.rp2040.gpio[index].inputValue;
  }

  gpioOnInput(index: number) {
    if (this.gpioDirection && 1 << index) {
      return;
    }
    for (const channel of this.channels) {
      if (channel.pinB1 === index || channel.pinB2 === index) {
        channel.gpioBChanged();
      }
    }
  }

  reset() {
    this.gpioDirection = 0xffffffff;
    for (const channel of this.channels) {
      channel.reset();
    }
  }
}
