import { BasePeripheral, Peripheral } from './peripheral.js';

/* See RP2040 datasheet sect 4.10.13 */
const SSI_CTRLR0 = 0x00000000;
const SSI_CTRLR1 = 0x00000004;
const SSI_SSIENR = 0x00000008;
const SSI_SER = 0x00000010;
const SSI_BAUDR = 0x00000014;
const SSI_TXFTLR = 0x00000018;
const SSI_RXFTLR = 0x0000001c;
const SSI_TXFLR = 0x00000020;
const SSI_RXFLR = 0x00000024;
const SSI_SR = 0x00000028;
const SSI_SR_TFNF_BITS = 0x00000002;
const SSI_SR_TFE_BITS = 0x00000004;
const SSI_SR_RFNE_BITS = 0x00000008;
const SSI_IMR = 0x0000002c;
const SSI_DMACR = 0x0000004c;
const SSI_DMATDLR = 0x00000050;
const SSI_DMARDLR = 0x00000054;
/** Identification register */
const SSI_IDR = 0x00000058;
const SSI_VERSION_ID = 0x0000005c;
const SSI_DR0 = 0x00000060;
const SSI_DR35 = 0x000000ec;
const SSI_RX_SAMPLE_DLY = 0x000000f0;
const SSI_SPI_CTRL_R0 = 0x000000f4;
const SSI_TXD_DRIVE_EDGE = 0x000000f8;

const FIFO_DEPTH = 16;

const SECTOR_SIZE = 4096;
const PAGE_SIZE = 256;

/**
 * A W25Q-style serial NOR flash on the QSPI bus, in standard SPI mode. Programming can only clear
 * bits (as on real NOR), erases set them back to 0xff. XIP reads bypass this device and read the
 * same array directly.
 */
export class SpiFlash {
  private cmd = -1;
  private pos = 0;
  private addr = 0;
  private wel = false;
  private sr2 = 0x02; // QE set, as boot2 leaves it
  /** Called after a program or erase, with the byte range touched. */
  onWrite: ((offset: number, length: number) => void) | null = null;
  /** Like `onWrite`, for the JIT (which drops compiled flash code). */
  onChange: (() => void) | null = null;

  constructor(readonly data: Uint8Array) {}

  deselect() {
    this.cmd = -1;
    this.pos = 0;
  }

  transfer(value: number): number {
    if (this.cmd < 0) {
      this.cmd = value;
      this.pos = 0;
      this.addr = 0;
      switch (value) {
        case 0x06: // write enable
          this.wel = true;
          break;
        case 0x04: // write disable
          this.wel = false;
          break;
        case 0xc7: // chip erase
        case 0x60:
          if (this.wel) this.erase(0, this.data.length);
          break;
      }
      return 0xff;
    }
    const n = this.pos++;
    const size = this.data.length;
    switch (this.cmd) {
      case 0x05: // read status 1: never busy
        return this.wel ? 0x02 : 0x00;
      case 0x35: // read status 2
        return this.sr2;
      case 0x31: // write status 2
        if (n === 0) this.sr2 = value;
        return 0xff;
      case 0x01: // write status 1 (+2)
        if (n === 1) this.sr2 = value;
        return 0xff;
      case 0x9f: // JEDEC ID: Winbond W25Q, capacity from the array size
        return [0xef, 0x40, Math.log2(size)][n] ?? 0xff;
      case 0x4b: // unique ID: 4 dummy bytes, then 8 ID bytes
        return n < 4 ? 0xff : [0xe6, 0x61, 0x28, 0x23, 0x13, 0x4c, 0x2c, 0x2e][n - 4] ?? 0xff;
      case 0x90: // manufacturer/device ID
        return n < 3 ? 0xff : n === 3 ? 0xef : n === 4 ? 0x10 + Math.log2(size) - 17 : 0xff;
      case 0x5a: // SFDP: not provided
        return 0xff;
      case 0x03: // read data
      case 0x0b: // fast read (one dummy byte)
        if (n < 3) {
          this.addr = (this.addr << 8) | value;
          return 0xff;
        }
        if (this.cmd === 0x0b && n === 3) return 0xff;
        return this.data[this.addr++ % size];
      case 0x02: // page program
        if (n < 3) {
          this.addr = (this.addr << 8) | value;
          return 0xff;
        }
        if (this.wel) {
          const base = this.addr & ~(PAGE_SIZE - 1);
          const at = (base + ((this.addr + n - 3) & (PAGE_SIZE - 1))) % size;
          this.data[at] &= value;
          this.onWrite?.(at, 1);
          this.onChange?.();
        }
        return 0xff;
      case 0x20: // 4K sector erase
      case 0x52: // 32K block erase
      case 0xd8: // 64K block erase
        if (n < 3) {
          this.addr = (this.addr << 8) | value;
          if (n === 2 && this.wel) {
            const len = this.cmd === 0x20 ? SECTOR_SIZE : this.cmd === 0x52 ? 32768 : 65536;
            this.erase((this.addr & ~(len - 1)) % size, len);
          }
        }
        return 0xff;
    }
    return 0xff;
  }

  /** Ends a command that changes the array: the write enable latch clears, as on real flash. */
  end() {
    if (this.cmd === 0x02 || this.cmd === 0x20 || this.cmd === 0x52 || this.cmd === 0xd8) {
      this.wel = false;
    }
    if (this.cmd === 0x01 || this.cmd === 0x31 || this.cmd === 0xc7 || this.cmd === 0x60) {
      this.wel = false;
    }
    this.deselect();
  }

  private erase(offset: number, length: number) {
    this.data.fill(0xff, offset, offset + length);
    this.onWrite?.(offset, length);
    this.onChange?.();
  }
}

/**
 * The XIP SSI (DW_apb_ssi) as used for direct flash access: the boot ROM's flash functions and
 * boot2 push command bytes through DR0 and read the replies. Transfers complete instantly, so the
 * TX FIFO is always empty and every byte sent queues one byte in the RX FIFO.
 *
 * Chip select: when the boot ROM forces QSPI_SS through IO_QSPI, that decides. Otherwise the SSI
 * drives it, which ends a command when the TX FIFO drains; with instant transfers that is when
 * software has read back every reply (or the SSI is disabled).
 */
export class RPSSI extends BasePeripheral implements Peripheral {
  private txflr = 0;
  private baudr = 0;
  private crtlr0 = 0;
  private crtlr1 = 0;
  private ssienr = 0;
  private ser = 0;
  private imr = 0;
  private txftlr = 0;
  private rxftlr = 0;
  private dmacr = 0;
  private dmatdlr = 0;
  private dmardlr = 0;
  private spictlr0 = 0;
  private rxsampldly = 0;
  private txddriveedge = 0;
  private rx: number[] = [];
  private selected = false;
  /** Set by IO_QSPI: null = SS follows the SSI, true/false = forced low (selected) / high. */
  forcedSelect: boolean | null = null;
  flash: SpiFlash | null = null;

  /** Called by IO_QSPI when software changes the SS output override. */
  setForcedSelect(select: boolean | null) {
    const was = this.isSelected();
    this.forcedSelect = select;
    if (was && !this.isSelected()) this.endFrame();
  }

  private isSelected() {
    return this.forcedSelect ?? this.selected;
  }

  private endFrame() {
    this.selected = false;
    this.flash?.end();
  }

  private send(value: number) {
    if (!this.ssienr) return;
    if (this.forcedSelect === false) {
      this.pushRx(0xff);
      return;
    }
    if (this.forcedSelect === null) this.selected = true;
    const bits = ((this.crtlr0 >> 16) & 0x1f) + 1; // DFS_32
    let out = 0;
    for (let shift = bits - 8; shift >= 0; shift -= 8) {
      const b = this.flash ? this.flash.transfer((value >>> shift) & 0xff) : 0xff;
      out = (out << 8) | b;
    }
    if (bits < 8) out = (this.flash?.transfer(value & 0xff) ?? 0xff) >> (8 - bits);
    this.pushRx(out >>> 0);
  }

  private pushRx(value: number) {
    if (this.rx.length < FIFO_DEPTH) this.rx.push(value);
  }

  private popRx() {
    const value = this.rx.shift() ?? 0;
    if (!this.rx.length && this.forcedSelect === null && this.selected) this.endFrame();
    return value;
  }

  readUint32(offset: number) {
    if (offset >= SSI_DR0 && offset <= SSI_DR35) return this.popRx();
    switch (offset) {
      case SSI_TXFLR:
        return this.txflr;
      case SSI_RXFLR:
        return this.rx.length;
      case SSI_CTRLR0:
        return this.crtlr0;
      case SSI_CTRLR1:
        return this.crtlr1;
      case SSI_SSIENR:
        return this.ssienr;
      case SSI_SER:
        return this.ser;
      case SSI_BAUDR:
        return this.baudr;
      case SSI_TXFTLR:
        return this.txftlr;
      case SSI_RXFTLR:
        return this.rxftlr;
      case SSI_SR:
        return SSI_SR_TFE_BITS | SSI_SR_TFNF_BITS | (this.rx.length ? SSI_SR_RFNE_BITS : 0);
      case SSI_IMR:
        return this.imr;
      case SSI_DMACR:
        return this.dmacr;
      case SSI_DMATDLR:
        return this.dmatdlr;
      case SSI_DMARDLR:
        return this.dmardlr;
      case SSI_IDR:
        return 0x51535049;
      case SSI_VERSION_ID:
        return 0x3430312a;
      case SSI_RX_SAMPLE_DLY:
        return this.rxsampldly;
      case SSI_TXD_DRIVE_EDGE:
        return this.txddriveedge;
      case SSI_SPI_CTRL_R0:
        return this.spictlr0;
    }
    if (offset >= 0x30 && offset <= 0x48) return 0; // interrupt status and clear registers
    return super.readUint32(offset);
  }

  writeUint32(offset: number, value: number) {
    if (offset >= SSI_DR0 && offset <= SSI_DR35) {
      this.send(value);
      return;
    }
    switch (offset) {
      case SSI_CTRLR0:
        this.crtlr0 = value;
        return;
      case SSI_CTRLR1:
        this.crtlr1 = value;
        return;
      case SSI_SSIENR:
        this.ssienr = value & 1;
        if (!this.ssienr) {
          this.rx.length = 0;
          if (this.selected) this.endFrame();
        }
        return;
      case SSI_SER:
        this.ser = value;
        return;
      case SSI_BAUDR:
        this.baudr = value;
        return;
      case SSI_TXFTLR:
        this.txftlr = value;
        return;
      case SSI_RXFTLR:
        this.rxftlr = value;
        return;
      case SSI_IMR:
        this.imr = value;
        return;
      case SSI_DMACR:
        this.dmacr = value;
        return;
      case SSI_DMATDLR:
        this.dmatdlr = value;
        return;
      case SSI_DMARDLR:
        this.dmardlr = value;
        return;
      case SSI_RX_SAMPLE_DLY:
        this.rxsampldly = value & 0xff;
        return;
      case SSI_TXD_DRIVE_EDGE:
        this.txddriveedge = value & 0xff;
        return;
      case SSI_SPI_CTRL_R0:
        this.spictlr0 = value;
        return;
    }
    if (offset >= 0x30 && offset <= 0x48) return;
    super.writeUint32(offset, value);
  }
}

/**
 * IO_QSPI: only the parts that matter to the flash. The boot ROM drives QSPI_SS by hand through
 * GPIO_QSPI_SS_CTRL.OUTOVER (2 = low, 3 = high) to frame its flash commands.
 */
export class RPIOQSPI extends BasePeripheral implements Peripheral {
  private ctrl = new Uint32Array(6);

  constructor(
    rp2040: ConstructorParameters<typeof BasePeripheral>[0],
    name: string,
    private ssi: RPSSI,
    /** Index of the SS pin: 1 on RP2040 (SCLK, SS, SD0..3), 3 on RP2350 (USB DP/DM come first). */
    private ssPin = 1,
  ) {
    super(rp2040, name);
    this.ctrl = new Uint32Array(ssPin + 5);
  }

  readUint32(offset: number) {
    const pin = offset >> 3;
    if (pin < this.ctrl.length) {
      if (offset & 4) return this.ctrl[pin];
      // STATUS: report the SS output level we know about (OUTTOPAD bit 9, INFROMPAD bit 17)
      if (pin === this.ssPin) {
        const outover = (this.ctrl[pin] >> 8) & 3;
        const high = outover === 3 || (outover !== 2 && !this.ssi.forcedSelect);
        return high ? (1 << 9) | (1 << 17) : 0;
      }
      return 0;
    }
    return 0; // interrupt registers
  }

  writeUint32(offset: number, value: number) {
    const pin = offset >> 3;
    if (pin < this.ctrl.length && offset & 4) {
      this.ctrl[pin] = value;
      if (pin === this.ssPin) {
        const outover = (value >> 8) & 3;
        this.ssi.setForcedSelect(outover === 2 ? true : outover === 3 ? false : null);
      }
    }
  }
}
