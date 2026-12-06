import { RP2040 } from '../rp2040.js';
import { BasePeripheral, Peripheral } from './peripheral.js';

const CLK_GPOUT0_CTRL = 0x00;
const CLK_GPOUT0_DIV = 0x04;
const CLK_GPOUT0_SELECTED = 0x8;
const CLK_GPOUT1_CTRL = 0x0c;
const CLK_GPOUT1_DIV = 0x10;
const CLK_GPOUT1_SELECTED = 0x14;
const CLK_GPOUT2_CTRL = 0x18;
const CLK_GPOUT2_DIV = 0x01c;
const CLK_GPOUT2_SELECTED = 0x20;
const CLK_GPOUT3_CTRL = 0x24;
const CLK_GPOUT3_DIV = 0x28;
const CLK_GPOUT3_SELECTED = 0x2c;
const CLK_REF_CTRL = 0x30;
const CLK_REF_DIV = 0x34;
const CLK_REF_SELECTED = 0x38;
const CLK_SYS_CTRL = 0x3c;
const CLK_SYS_DIV = 0x40;
const CLK_SYS_SELECTED = 0x44;
const CLK_PERI_CTRL = 0x48;
const CLK_PERI_DIV = 0x4c;
const CLK_PERI_SELECTED = 0x50;
const CLK_USB_CTRL = 0x54;
const CLK_USB_DIV = 0x58;
const CLK_USB_SELECTED = 0x5c;
const CLK_ADC_CTRL = 0x60;
const CLK_ADC_DIV = 0x64;
const CLK_ADC_SELECTED = 0x68;
const CLK_RTC_CTRL = 0x6c;
const CLK_RTC_DIV = 0x70;
const CLK_RTC_SELECTED = 0x74;
const CLK_SYS_RESUS_CTRL = 0x78;
const CLK_SYS_RESUS_STATUS = 0x7c;
// Frequency counter (FC0)
const FC0_REF_KHZ = 0x80;
const FC0_MIN_KHZ = 0x84;
const FC0_MAX_KHZ = 0x88;
const FC0_DELAY = 0x8c;
const FC0_INTERVAL = 0x90;
const FC0_SRC = 0x94;
const FC0_STATUS = 0x98;
const FC0_RESULT = 0x9c;
const FC0_STATUS_PASS = 1 << 0;
const FC0_STATUS_DONE = 1 << 4;
const FC0_STATUS_FAIL = 1 << 16;
const FC0_STATUS_SLOW = 1 << 20;
const FC0_STATUS_FAST = 1 << 24;
const FC0_STATUS_DIED = 1 << 28;

// CLK_REF_CTRL
const CLK_REF_CTRL_SRC_MASK = 0x3;
const CLK_REF_CTRL_SRC_ROSC = 0x0;
const CLK_REF_CTRL_SRC_AUX = 0x1;
const CLK_REF_CTRL_SRC_XOSC = 0x2;
const CLK_REF_CTRL_AUXSRC_SHIFT = 5;
const CLK_REF_CTRL_AUXSRC_MASK = 0x3;
const CLK_REF_CTRL_AUXSRC_PLL_USB = 0x0;

// CLK_REF_DIV has no fractional part, only INT (bits 9:8)
const CLK_REF_DIV_INT_BITS = 0x300;

// CLK_SYS_CTRL
const CLK_SYS_CTRL_SRC_MASK = 0x1;
const CLK_SYS_CTRL_SRC_REF = 0x0;
const CLK_SYS_CTRL_AUXSRC_SHIFT = 5;
const CLK_SYS_CTRL_AUXSRC_MASK = 0x7;
const CLK_SYS_CTRL_AUXSRC_PLL_SYS = 0x0;
const CLK_SYS_CTRL_AUXSRC_PLL_USB = 0x1;
const CLK_SYS_CTRL_AUXSRC_ROSC = 0x2;
const CLK_SYS_CTRL_AUXSRC_XOSC = 0x3;

// CLK_PERI_CTRL. clk_peri has no SRC mux and no divider: it is driven straight from AUXSRC,
// which uses its own encoding (not the CLK_SYS one).
const CLK_PERI_CTRL_ENABLE = 1 << 11;
const CLK_PERI_CTRL_KILL = 1 << 10;
const CLK_PERI_CTRL_AUXSRC_SHIFT = 5;
const CLK_PERI_CTRL_AUXSRC_MASK = 0x7;
const CLK_PERI_CTRL_AUXSRC_CLK_SYS = 0x0;
const CLK_PERI_CTRL_AUXSRC_PLL_SYS = 0x1;
const CLK_PERI_CTRL_AUXSRC_PLL_USB = 0x2;
const CLK_PERI_CTRL_AUXSRC_ROSC = 0x3;
const CLK_PERI_CTRL_AUXSRC_XOSC = 0x4;

// CLK_x_DIV: 24.8 fixed point (INT bits 31:8, FRAC bits 7:0)
const CLK_DIV_INT_SHIFT = 8;
const CLK_DIV_FRAC_MASK = 0xff;

/** Decodes a CLK_x_DIV register value. INT = 0 means divide by 2^16. */
function clockDivisor(div: number) {
  const int = div >>> CLK_DIV_INT_SHIFT;
  return int ? int + (div & CLK_DIV_FRAC_MASK) / 256 : 0x10000;
}

export class RPClocks extends BasePeripheral implements Peripheral {
  gpout0Ctrl = 0;
  gpout0Div = 0x100;
  gpout1Ctrl = 0;
  gpout1Div = 0x100;
  gpout2Ctrl = 0;
  gpout2Div = 0x100;
  gpout3Ctrl = 0;
  gpout3Div = 0x100;
  refCtrl = 0;
  refDiv = 0x100;
  periCtrl = 0;
  periDiv = 0x100;
  usbCtrl = 0;
  usbDiv = 0x100;
  sysCtrl = 0;
  sysDiv = 0x100;
  adcCtrl = 0;
  adcDiv = 0x100;
  rtcCtrl = 0;
  rtcDiv = 0x100;
  fc0RefKhz = 0;
  fc0MinKhz = 0;
  fc0MaxKhz = 0x1ffffff;
  fc0Delay = 1;
  fc0Interval = 8;
  fc0Src = 0;
  fc0Status = 0;
  fc0Result = 0;
  /** RP2350 register map: HSTX inserted at 0x54, 16.16 dividers, no RTC clock. */
  private hstx = [0, 0x10000];

  constructor(
    rp2040: RP2040,
    name: string,
    readonly rp2350 = false,
  ) {
    super(rp2040, name);
    if (rp2350) {
      this.gpout0Div = this.gpout1Div = this.gpout2Div = this.gpout3Div = 0x10000;
      this.refDiv = this.sysDiv = this.periDiv = this.usbDiv = this.adcDiv = 0x10000;
    }
  }

  /** Divisor of a CLK_x_DIV value; `intBits` is the INT field width on RP2350. */
  private divisor(div: number, rp2040IntMask = 0xffffff00, intBits = 16) {
    if (!this.rp2350) return clockDivisor(rp2040IntMask === 0xffffff00 ? div : div & rp2040IntMask);
    const int = (div >>> 16) & ((1 << intBits) - 1 || 0xffff);
    const frac = rp2040IntMask === 0xffffff00 ? (div & 0xffff) / 65536 : 0;
    return int ? int + frac : 2 ** intBits;
  }

  /** Translates an RP2350 offset into this model's (RP2040) layout; -1 for HSTX/DFT registers. */
  private mapOffset(offset: number) {
    if (!this.rp2350 || offset < 0x54) return offset;
    if (offset < 0x60) return -1; // CLK_HSTX_*
    if (offset < 0x78) return offset - 0xc; // CLK_USB_*, CLK_ADC_*
    if (offset < 0x84) return -1; // DFTCLK_*
    return offset - 0xc; // RESUS, FC0, WAKE/SLEEP, ENABLED, INT*
  }

  /** clk_ref frequency, in Hz. GPIN0/GPIN1 are not modelled and yield 0. */
  get refFreq() {
    return this.refSourceFreq / this.divisor(this.refDiv, CLK_REF_DIV_INT_BITS, 8);
  }

  /** clk_sys frequency, in Hz. GPIN0/GPIN1 are not modelled and yield 0. */
  get sysFreq() {
    return this.sysSourceFreq / this.divisor(this.sysDiv);
  }

  /**
   * clk_peri frequency, in Hz. Feeds the UART and SPI baud rate generators. Returns 0 while
   * the clock generator is stopped, and for the GPIN0/GPIN1 sources we do not model.
   */
  get periFreq() {
    const { rp2040 } = this;
    if (!(this.periCtrl & CLK_PERI_CTRL_ENABLE) || this.periCtrl & CLK_PERI_CTRL_KILL) {
      return 0;
    }
    // RP2350 added a 2-bit integer divider to clk_peri
    const div = this.rp2350 ? this.divisor(this.periDiv, 0x300, 2) : 1;
    return this.periSourceFreq / div;
  }

  private get periSourceFreq() {
    const { rp2040 } = this;
    switch ((this.periCtrl >>> CLK_PERI_CTRL_AUXSRC_SHIFT) & CLK_PERI_CTRL_AUXSRC_MASK) {
      case CLK_PERI_CTRL_AUXSRC_CLK_SYS:
        return this.sysFreq;
      case CLK_PERI_CTRL_AUXSRC_PLL_SYS:
        return rp2040.pllSys.frequency;
      case CLK_PERI_CTRL_AUXSRC_PLL_USB:
        return rp2040.pllUsb.frequency;
      case CLK_PERI_CTRL_AUXSRC_ROSC:
        return rp2040.roscFreq;
      case CLK_PERI_CTRL_AUXSRC_XOSC:
        return rp2040.xoscFreq;
      default:
        return 0;
    }
  }

  /** Frequency in Hz of a clock that the frequency counter can select (FC0_SRC encoding). */
  fc0SourceFreq(src: number) {
    const { rp2040 } = this;
    // clk_usb/adc/rtc: AUXSRC 0 = pll_usb, 1 = pll_sys, 2 = rosc, 3 = xosc; ENABLE = bit 11.
    const aux = (ctrl: number, div: number) => {
      if (!(ctrl & CLK_PERI_CTRL_ENABLE) || ctrl & CLK_PERI_CTRL_KILL) return 0;
      const f = [rp2040.pllUsb.frequency, rp2040.pllSys.frequency, rp2040.roscFreq, rp2040.xoscFreq][
        (ctrl >>> 5) & 7
      ];
      return (f ?? 0) / div;
    };
    switch (src) {
      case 0x01:
        return rp2040.pllSys.frequency;
      case 0x02:
        return rp2040.pllUsb.frequency;
      case 0x03:
      case 0x04:
        return rp2040.roscFreq;
      case 0x05:
        return rp2040.xoscFreq;
      case 0x08:
        return this.refFreq;
      case 0x09:
        return this.sysFreq;
      case 0x0a:
        return this.periFreq;
      case 0x0b:
        return aux(this.usbCtrl, this.divisor(this.usbDiv, 0x300, 4));
      case 0x0c:
        return aux(this.adcCtrl, this.divisor(this.adcDiv, 0x300, 4));
      case 0x0d:
        return aux(this.rtcCtrl, clockDivisor(this.rtcDiv));
      default:
        return 0; // NULL, GPIN0/1
    }
  }

  /** Runs a frequency count to completion at once (real hardware takes ~interval*2 µs). */
  private fc0Measure() {
    const hz = this.fc0SourceFreq(this.fc0Src);
    const khz = Math.min(hz / 1000, 0x1ffffff);
    this.fc0Result = ((Math.floor(khz) << 5) | Math.floor((khz % 1) * 32)) >>> 0;
    let status = FC0_STATUS_DONE;
    if (!hz) status |= FC0_STATUS_DIED | FC0_STATUS_FAIL;
    else if (khz < this.fc0MinKhz) status |= FC0_STATUS_SLOW | FC0_STATUS_FAIL;
    else if (khz > this.fc0MaxKhz) status |= FC0_STATUS_FAST | FC0_STATUS_FAIL;
    else status |= FC0_STATUS_PASS;
    this.fc0Status = status;
  }

  private get refSourceFreq() {
    const { rp2040 } = this;
    switch (this.refCtrl & CLK_REF_CTRL_SRC_MASK) {
      case CLK_REF_CTRL_SRC_ROSC:
        return rp2040.roscFreq;
      case CLK_REF_CTRL_SRC_XOSC:
        return rp2040.xoscFreq;
      case CLK_REF_CTRL_SRC_AUX: {
        const auxsrc = (this.refCtrl >>> CLK_REF_CTRL_AUXSRC_SHIFT) & CLK_REF_CTRL_AUXSRC_MASK;
        return auxsrc === CLK_REF_CTRL_AUXSRC_PLL_USB ? rp2040.pllUsb.frequency : 0;
      }
      default:
        return 0;
    }
  }

  private get sysSourceFreq() {
    const { rp2040 } = this;
    if ((this.sysCtrl & CLK_SYS_CTRL_SRC_MASK) === CLK_SYS_CTRL_SRC_REF) {
      return this.refFreq;
    }
    switch ((this.sysCtrl >>> CLK_SYS_CTRL_AUXSRC_SHIFT) & CLK_SYS_CTRL_AUXSRC_MASK) {
      case CLK_SYS_CTRL_AUXSRC_PLL_SYS:
        return rp2040.pllSys.frequency;
      case CLK_SYS_CTRL_AUXSRC_PLL_USB:
        return rp2040.pllUsb.frequency;
      case CLK_SYS_CTRL_AUXSRC_ROSC:
        return rp2040.roscFreq;
      case CLK_SYS_CTRL_AUXSRC_XOSC:
        return rp2040.xoscFreq;
      default:
        return 0;
    }
  }

  readUint32(offset: number) {
    const mapped = this.mapOffset(offset);
    if (mapped < 0) {
      return offset === 0x54 ? this.hstx[0] : offset === 0x58 ? this.hstx[1] : offset === 0x5c ? 1 : 0;
    }
    offset = mapped;
    switch (offset) {
      case CLK_GPOUT0_CTRL:
        return this.gpout0Ctrl & 0b100110001110111100000;
      case CLK_GPOUT0_DIV:
        return this.gpout0Div;
      case CLK_GPOUT0_SELECTED:
        return 1;
      case CLK_GPOUT1_CTRL:
        return this.gpout1Ctrl & 0b100110001110111100000;
      case CLK_GPOUT1_DIV:
        return this.gpout1Div;
      case CLK_GPOUT1_SELECTED:
        return 1;
      case CLK_GPOUT2_CTRL:
        return this.gpout2Ctrl & 0b100110001110111100000;
      case CLK_GPOUT2_DIV:
        return this.gpout2Div;
      case CLK_GPOUT2_SELECTED:
        return 1;
      case CLK_GPOUT3_CTRL:
        return this.gpout3Ctrl & 0b100110001110111100000;
      case CLK_GPOUT3_DIV:
        return this.gpout3Div;
      case CLK_GPOUT3_SELECTED:
        return 1;
      case CLK_REF_CTRL:
        return this.refCtrl & 0b000001100011;
      case CLK_REF_DIV:
        return this.refDiv & 0x30; // b8..9 = int divisor. no frac divisor present
      case CLK_REF_SELECTED:
        return 1 << (this.refCtrl & 0x03);
      case CLK_SYS_CTRL:
        return this.sysCtrl & 0b000011100001;
      case CLK_SYS_DIV:
        return this.sysDiv;
      case CLK_SYS_SELECTED:
        return 1 << (this.sysCtrl & 0x01);
      case CLK_PERI_CTRL:
        return this.periCtrl & 0b110011100000;
      case CLK_PERI_DIV:
        return this.periDiv;
      case CLK_PERI_SELECTED:
        return 1;
      case CLK_USB_CTRL:
        return this.usbCtrl & 0b100110000110011100000;
      case CLK_USB_DIV:
        return this.usbDiv;
      case CLK_USB_SELECTED:
        return 1;
      case CLK_ADC_CTRL:
        return this.adcCtrl & 0b100110000110011100000;
      case CLK_ADC_DIV:
        return this.adcDiv & 0x30;
      case CLK_ADC_SELECTED:
        return 1;
      case CLK_RTC_CTRL:
        return this.rtcCtrl & 0b100110000110011100000;
      case CLK_RTC_DIV:
        return this.rtcDiv & 0x30;
      case CLK_RTC_SELECTED:
        return 1;
      case CLK_SYS_RESUS_CTRL:
        return 0xff;
      case CLK_SYS_RESUS_STATUS:
        return 0; /* clock resus not implemented */
      case FC0_REF_KHZ:
        return this.fc0RefKhz;
      case FC0_MIN_KHZ:
        return this.fc0MinKhz;
      case FC0_MAX_KHZ:
        return this.fc0MaxKhz;
      case FC0_DELAY:
        return this.fc0Delay;
      case FC0_INTERVAL:
        return this.fc0Interval;
      case FC0_SRC:
        return this.fc0Src;
      case FC0_STATUS:
        return this.fc0Status;
      case FC0_RESULT:
        return this.fc0Result;
    }
    return super.readUint32(offset);
  }

  writeUint32(offset: number, value: number): void {
    const mapped = this.mapOffset(offset);
    if (mapped < 0) {
      if (offset === 0x54) this.hstx[0] = value;
      else if (offset === 0x58) this.hstx[1] = value;
      return;
    }
    offset = mapped;
    switch (offset) {
      case CLK_GPOUT0_CTRL:
        this.gpout0Ctrl = value;
        break;
      case CLK_GPOUT0_DIV:
        this.gpout0Div = value;
        break;
      case CLK_GPOUT1_CTRL:
        this.gpout1Ctrl = value;
        break;
      case CLK_GPOUT1_DIV:
        this.gpout1Div = value;
        break;
      case CLK_GPOUT2_CTRL:
        this.gpout2Ctrl = value;
        break;
      case CLK_GPOUT2_DIV:
        this.gpout2Div = value;
        break;
      case CLK_GPOUT3_CTRL:
        this.gpout3Ctrl = value;
        break;
      case CLK_GPOUT3_DIV:
        this.gpout3Div = value;
        break;
      case CLK_REF_CTRL:
        this.refCtrl = value;
        this.rp2040.updateClocks();
        break;
      case CLK_REF_DIV:
        this.refDiv = value;
        this.rp2040.updateClocks();
        break;
      case CLK_SYS_CTRL:
        this.sysCtrl = value;
        this.rp2040.updateClocks();
        break;
      case CLK_SYS_DIV:
        this.sysDiv = value;
        this.rp2040.updateClocks();
        break;
      case CLK_PERI_CTRL:
        this.periCtrl = value;
        this.rp2040.updateClocks();
        break;
      case CLK_PERI_DIV:
        this.periDiv = value;
        break;
      case CLK_USB_CTRL:
        this.usbCtrl = value;
        break;
      case CLK_USB_DIV:
        this.usbDiv = value;
        break;
      case CLK_ADC_CTRL:
        this.adcCtrl = value;
        break;
      case CLK_ADC_DIV:
        this.adcDiv = value;
        break;
      case CLK_RTC_CTRL:
        this.rtcCtrl = value;
        break;
      case CLK_RTC_DIV:
        this.rtcDiv = value;
        break;
      case CLK_SYS_RESUS_CTRL:
        return; /* clock resus not implemented */
      case FC0_REF_KHZ:
        this.fc0RefKhz = value & 0xfffff;
        break;
      case FC0_MIN_KHZ:
        this.fc0MinKhz = value & 0x1ffffff;
        break;
      case FC0_MAX_KHZ:
        this.fc0MaxKhz = value & 0x1ffffff;
        break;
      case FC0_DELAY:
        this.fc0Delay = value & 7;
        break;
      case FC0_INTERVAL:
        this.fc0Interval = value & 0xf;
        break;
      case FC0_SRC:
        this.fc0Src = value & 0xff;
        if (this.fc0Src) this.fc0Measure();
        else this.fc0Status = 0;
        break;
      default:
        super.writeUint32(offset, value);
        break;
    }
  }
}
