import { IRQ } from '../irq.js';
import type { RP2040 } from '../rp2040.js';
import { BasePeripheral, Peripheral } from './peripheral.js';

/*
 * Small RP2350 blocks that firmware touches during boot but whose behaviour barely matters to an
 * emulator: registers are stored and read back, with the few status bits the SDK polls held at
 * their "ready" values.
 */

/** A block of plain read/write registers, with optional reset values and read-only overrides. */
export class StoredPeripheral extends BasePeripheral implements Peripheral {
  protected readonly regs = new Map<number, number>();

  constructor(
    rp2040: RP2040,
    name: string,
    protected readonly resetValues: Record<number, number> = {},
  ) {
    super(rp2040, name);
  }

  override readUint32(offset: number) {
    return this.regs.get(offset) ?? this.resetValues[offset] ?? 0;
  }

  override writeUint32(offset: number, value: number) {
    this.regs.set(offset, value >>> 0);
  }

  reset() {
    this.regs.clear();
  }
}

export class RP2350SysInfo extends BasePeripheral implements Peripheral {
  /** 0 = QFN80 (RP2350B, 48 GPIOs), 1 = QFN60 (RP2350A, 30 GPIOs). */
  packageSel = 1;

  override readUint32(offset: number) {
    switch (offset) {
      case 0x00: // CHIP_ID: revision A2, part 0x0004, manufacturer 0x493
        return 0x20004927;
      case 0x04: // PACKAGE_SEL
        return this.packageSel;
      case 0x08: // PLATFORM: ASIC
        return 0x00000002;
      case 0x14: // GITREF_RP2350
        return 0x8d9f4ef0;
    }
    return 0;
  }

  override writeUint32() {}
}

/** TICKS: six tick generators (PROC0, PROC1, TIMER0, TIMER1, WATCHDOG, RISCV); RUNNING mirrors ENABLE. */
export class RPTicks extends StoredPeripheral {
  override readUint32(offset: number) {
    const value = super.readUint32(offset);
    if (offset < 0x48 && offset % 0xc === 0) {
      // CTRL: RUNNING (bit 1) follows ENABLE (bit 0)
      return (value & 1) | ((value & 1) << 1);
    }
    if (offset < 0x48 && offset % 0xc === 8) {
      // COUNT: the generators tick once per microsecond once running
      return 0;
    }
    return value;
  }
}

const POWMAN_PASSWORD = 0x5afe;
const POWMAN_BADPASSWD = 0x00;
const POWMAN_VREG = 0x0c;
const POWMAN_VREG_UPDATE_IN_PROGRESS = 1 << 15;
const POWMAN_READ_TIME_UPPER = 0x70;
const POWMAN_READ_TIME_LOWER = 0x74;
const POWMAN_INTR = 0xe0;
const POWMAN_INTE = 0xe4;
const POWMAN_INTF = 0xe8;
const POWMAN_INTS = 0xec;
const POWMAN_SET_TIME_63TO48 = 0x60;
const POWMAN_SET_TIME_15TO0 = 0x6c;

/**
 * POWMAN: password-protected (0x5afe in the top half of every write) power-manager registers. The
 * voltage regulator is never busy, the always-on timer counts milliseconds from the simulation
 * clock, and the power-state machinery is only stored.
 */
export class RPPowman extends StoredPeripheral {
  private badPassword = false;
  private timeOffsetMs = 0;

  constructor(rp2040: RP2040, name: string) {
    super(rp2040, name, {
      0x04: 0x00008050, // VREG_CTRL
      0x0c: 0x000000b0, // VREG: 1.10 V
      0x18: 0x00000001, // BOD_CTRL
      0x1c: 0x000000b1, // BOD
      0x38: 0x0000000f, // STATE
      0x50: 0x00000020, // LPOSC_FREQ_KHZ_INT
      0x58: 0x00002ee0, // XOSC_FREQ_KHZ_INT (12 MHz)
    });
  }

  private get timeMs() {
    return this.timeOffsetMs + Math.floor(this.rp2040.clock.nanos / 1e6);
  }

  override readUint32(offset: number) {
    switch (offset) {
      case POWMAN_BADPASSWD:
        return this.badPassword ? 1 : 0;
      case POWMAN_VREG:
        return super.readUint32(offset) & ~POWMAN_VREG_UPDATE_IN_PROGRESS;
      case POWMAN_READ_TIME_UPPER:
        return Math.floor(this.timeMs / 0x100000000) >>> 0;
      case POWMAN_READ_TIME_LOWER:
        return this.timeMs >>> 0;
      case POWMAN_INTS:
        return super.readUint32(POWMAN_INTR) & super.readUint32(POWMAN_INTE);
    }
    return super.readUint32(offset);
  }

  override writeUint32(offset: number, value: number) {
    if (offset === POWMAN_BADPASSWD) {
      this.badPassword = false;
      return;
    }
    if (value >>> 16 !== POWMAN_PASSWORD) {
      this.badPassword = true;
      return;
    }
    value &= 0xffff;
    if (offset >= POWMAN_SET_TIME_63TO48 && offset <= POWMAN_SET_TIME_15TO0) {
      super.writeUint32(offset, value);
      const t =
        (this.regs.get(0x60) ?? 0) * 2 ** 48 +
        (this.regs.get(0x64) ?? 0) * 2 ** 32 +
        (this.regs.get(0x68) ?? 0) * 2 ** 16 +
        (this.regs.get(0x6c) ?? 0);
      this.timeOffsetMs = t - Math.floor(this.rp2040.clock.nanos / 1e6);
      return;
    }
    if (offset === POWMAN_INTR) return;
    super.writeUint32(offset, value);
    if (offset === POWMAN_INTE || offset === POWMAN_INTF) {
      const pending = super.readUint32(POWMAN_INTF) & 0xf;
      this.rp2040.setInterrupt(IRQ.POWMAN_POW, !!pending);
    }
  }
}

/**
 * OTP: the controller reports ready and every row reads as zero (an unprogrammed part), except the
 * chip-ID rows, which give the emulator a stable unique ID.
 */
export class RPOTP extends StoredPeripheral {
  override readUint32(offset: number) {
    switch (offset) {
      case 0x148: // STATUS: never busy
        return 0;
    }
    return super.readUint32(offset);
  }
}

export class RPOTPData extends BasePeripheral implements Peripheral {
  /** CHIPID0-3 (rows 0-3), 16 bits each. */
  chipId = [0x1d2c, 0x3b4a, 0x5968, 0x7786];

  override readUint32(offset: number) {
    // Each 32-bit word at row*4 (the "raw" alias) or two ECC rows per word (the ECC alias).
    const row = offset >> 1;
    const lo = this.chipId[row] ?? 0;
    const hi = this.chipId[row + 1] ?? 0;
    return (lo | (hi << 16)) >>> 0;
  }

  override writeUint32() {}
}

/** TRNG: always has a fresh 192-bit sample ready. */
export class RPTRNG extends StoredPeripheral {
  override readUint32(offset: number) {
    switch (offset) {
      case 0x104: // RNG_ISR: EHR_VALID
        return 1;
      case 0x110: // TRNG_VALID
        return 1;
      case 0x1b8: // TRNG_BUSY
        return 0;
      case 0x1c0: // RNG_VERSION
        return 0x000000ee;
    }
    if (offset >= 0x114 && offset <= 0x128) {
      return (Math.random() * 0x100000000) >>> 0;
    }
    return super.readUint32(offset);
  }
}

/** BOOTRAM: 1 KB of boot RAM plus the write-once bits and the eight boot locks (spinlock-like). */
export class RPBootRAM extends BasePeripheral implements Peripheral {
  readonly ram = new Uint32Array(256);
  private writeOnce = [0, 0];
  private locks = 0;

  override readUint32(offset: number) {
    if (offset < 0x400) return this.ram[offset >> 2];
    switch (offset) {
      case 0x800:
        return this.writeOnce[0];
      case 0x804:
        return this.writeOnce[1];
      case 0x808:
        return this.locks;
    }
    if (offset >= 0x80c && offset <= 0x828) {
      const bit = 1 << ((offset - 0x80c) >> 2);
      if (this.locks & bit) return 0;
      this.locks |= bit;
      return bit;
    }
    return 0;
  }

  override writeUint32(offset: number, value: number) {
    if (offset < 0x400) {
      this.ram[offset >> 2] = value;
      return;
    }
    switch (offset) {
      case 0x800:
        this.writeOnce[0] |= value;
        return;
      case 0x804:
        this.writeOnce[1] |= value;
        return;
      case 0x808:
        this.locks = value & 0xff;
        return;
    }
    if (offset >= 0x80c && offset <= 0x828) {
      this.locks &= ~(1 << ((offset - 0x80c) >> 2));
    }
  }

  reset() {
    this.locks = 0;
    this.writeOnce = [0, 0];
  }
}

/** A byte-serial device on a QMI chip select, as the SPI flash is. */
export interface QmiDevice {
  transfer(value: number): number;
  deselect(): void;
}

/**
 * The control side of an APS6404-class QSPI PSRAM on QMI CS1 (its contents are served through
 * the XIP window by the RP2350 class). Direct mode only needs the read ID (0x9F: 3 address bytes,
 * then MF 0x0D, KGD 0x5D and an EID whose top 3 bits give the density); mode switches and resets
 * are accepted and ignored.
 */
export class QmiPsram implements QmiDevice {
  private count = 0;
  private cmd = -1;
  private readonly id: number[];

  constructor(size: number) {
    const density = size >= 8 * 1024 * 1024 ? 2 : size >= 4 * 1024 * 1024 ? 1 : 0;
    this.id = [0x0d, 0x5d, (density << 5) | 0x06];
  }

  transfer(value: number) {
    const i = this.count++;
    if (i === 0) {
      this.cmd = value & 0xff;
      return 0xff;
    }
    if (this.cmd === 0x9f && i >= 4) return this.id[(i - 4) % this.id.length];
    return 0xff;
  }

  deselect() {
    this.count = 0;
    this.cmd = -1;
  }
}

const DIRECT_CSR = 0x00;
const DIRECT_TX = 0x04;
const DIRECT_RX = 0x08;
const ATRANS0 = 0x34;
const ATRANS7 = 0x50;

const CSR_EN = 1 << 0;
const CSR_ASSERT_CS0N = 1 << 2;
const CSR_ASSERT_CS1N = 1 << 3;
const CSR_AUTO_CS0N = 1 << 6;
const CSR_AUTO_CS1N = 1 << 7;
const CSR_TXEMPTY = 1 << 11;
const CSR_RXEMPTY = 1 << 16;
const CSR_RXFULL = 1 << 17;
const CSR_RXLEVEL_SHIFT = 18;
const CSR_WRITABLE = 0xffc000cd;

const TX_DWIDTH = 1 << 18;
const TX_NOPUSH = 1 << 20;

const QMI_RESET: Record<number, number> = {
  0x00: 0x01800000, // DIRECT_CSR
  0x0c: 0x40000004, // M0_TIMING
  0x10: 0x00001000, // M0_RFMT
  0x14: 0x0000a003, // M0_RCMD
  0x18: 0x00001000, // M0_WFMT
  0x1c: 0x0000a002, // M0_WCMD
  0x20: 0x40000004, // M1_TIMING
  0x24: 0x00001000, // M1_RFMT
  0x28: 0x0000a003, // M1_RCMD
  0x2c: 0x00001000, // M1_WFMT
  0x30: 0x0000a002, // M1_WCMD
};

/**
 * QMI: the RP2350's QSPI memory interface. Memory-mapped XIP accesses are served straight from the
 * backing arrays by the RP2350 class (only the ATRANS address translation applies); direct mode
 * clocks bytes through the devices on CS0 (the flash) and CS1 (an optional PSRAM).
 */
export class RPQMI extends StoredPeripheral {
  cs0: QmiDevice | null = null;
  cs1: QmiDevice | null = null;
  private csr = QMI_RESET[DIRECT_CSR];
  private readonly rx: number[] = [];
  /** Which chip selects are currently asserted towards the devices (bit 0 = CS0, bit 1 = CS1). */
  private selected = 0;
  /** ATRANS0-7, decoded: physical base and size in bytes for each 4 MB virtual window. */
  readonly transBase = new Uint32Array(8);
  readonly transSize = new Uint32Array(8);
  /** All ATRANS registers hold their reset values: translation is the identity. */
  identity = true;
  /**
   * Linear part of the translation: XIP offsets below `directLimit` read the flash at
   * `offset + directShift` (the identity, or the single shifted window chain_image sets up).
   * Clipped to `flashBytes`, so the fast paths can index the flash array directly.
   */
  directShift = 0;
  directLimit = 0;
  flashBytes = 16 * 1024 * 1024;
  /** Called when the address translation changes (the JIT drops code compiled from flash). */
  onTranslate: (() => void) | null = null;

  constructor(rp2040: RP2040, name: string) {
    super(rp2040, name, QMI_RESET);
    this.resetAtrans();
  }

  private resetAtrans() {
    for (let i = 0; i < 8; i++) this.setAtrans(i, 0x04000000 | ((i & 3) * 0x400));
    this.identity = true;
    this.updateDirect();
  }

  updateDirect() {
    const shift = this.transBase[0];
    let limit = 0;
    for (let i = 0; i < 4; i++) {
      if (this.transBase[i] !== shift + i * 0x400000) break;
      limit += this.transSize[i];
      if (this.transSize[i] < 0x400000) break;
    }
    this.directShift = shift;
    this.directLimit = Math.max(0, Math.min(limit, this.flashBytes - shift));
  }

  private setAtrans(i: number, value: number) {
    this.regs.set(ATRANS0 + i * 4, value);
    this.transBase[i] = (value & 0xfff) * 4096;
    this.transSize[i] = ((value >>> 16) & 0x7ff) * 4096;
  }

  /**
   * Translates an offset into the XIP window (0 - 32 MB: CS0 then CS1) into a byte offset in the
   * device behind it. Returns -1 when the address falls outside the window's mapped size.
   */
  translate(offset: number) {
    const window = offset >>> 22;
    const within = offset & 0x3fffff;
    if (within >= this.transSize[window]) return -1;
    return this.transBase[window] + within;
  }

  private updateSelect(csr: number) {
    let want = 0;
    if (csr & (CSR_ASSERT_CS0N | CSR_AUTO_CS0N)) want |= 1;
    if (csr & (CSR_ASSERT_CS1N | CSR_AUTO_CS1N)) want |= 2;
    const dropped = this.selected & ~want;
    if (dropped & 1) this.cs0?.deselect();
    if (dropped & 2) this.cs1?.deselect();
    this.selected = want;
  }

  private shift(byte: number) {
    let result = 0xff;
    if (this.selected & 1 && this.cs0) result = this.cs0.transfer(byte);
    if (this.selected & 2 && this.cs1) result &= this.cs1.transfer(byte);
    return result & 0xff;
  }

  override readUint32(offset: number) {
    switch (offset) {
      case DIRECT_CSR: {
        const level = Math.min(this.rx.length, 4);
        return (
          (this.csr |
            CSR_TXEMPTY |
            (this.rx.length ? 0 : CSR_RXEMPTY) |
            (this.rx.length >= 4 ? CSR_RXFULL : 0) |
            ((level & 7) << CSR_RXLEVEL_SHIFT)) >>>
          0
        );
      }
      case DIRECT_RX:
        return this.rx.shift() ?? 0;
    }
    return super.readUint32(offset);
  }

  override writeUint32(offset: number, value: number) {
    switch (offset) {
      case DIRECT_CSR: {
        const prev = this.csr;
        this.csr = value & CSR_WRITABLE;
        if (!(this.csr & CSR_EN)) {
          this.rx.length = 0;
          this.updateSelect(0);
        } else {
          // auto chip selects drop between direct-mode commands (each CSR write ends one)
          if (prev & (CSR_AUTO_CS0N | CSR_AUTO_CS1N)) this.updateSelect(0);
          this.updateSelect(this.csr);
        }
        return;
      }
      case DIRECT_TX: {
        if (!(this.csr & CSR_EN)) return;
        let rx = this.shift(value & 0xff);
        if (value & TX_DWIDTH) rx |= this.shift((value >>> 8) & 0xff) << 8;
        if (!(value & TX_NOPUSH) && this.rx.length < 4) this.rx.push(rx);
        return;
      }
    }
    if (offset >= ATRANS0 && offset <= ATRANS7) {
      this.setAtrans((offset - ATRANS0) >> 2, value);
      this.identity = true;
      for (let i = 0; i < 8; i++) {
        if (this.transBase[i] !== (i & 3) * 0x400000 || this.transSize[i] !== 0x400000) {
          this.identity = false;
        }
      }
      this.updateDirect();
      this.onTranslate?.();
      return;
    }
    super.writeUint32(offset, value);
  }

  override reset() {
    super.reset();
    this.csr = QMI_RESET[DIRECT_CSR];
    this.rx.length = 0;
    this.updateSelect(0);
    this.resetAtrans();
  }
}
