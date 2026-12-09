import { IClock } from './clock/clock.js';
import { RpArena } from './jit/rp-arena.js';
import { SimulationClock } from './clock/simulation-clock.js';
import { CortexM33Core } from './cortex-m33-core.js';
import { DCP } from './dcp.js';
import { IRQ } from './irq.js';
import { RPADC } from './peripherals/adc.js';
import { RPBUSCTRL } from './peripherals/busctrl.js';
import { RPClocks } from './peripherals/clocks.js';
import { DREQChannel, RPDMA } from './peripherals/dma.js';
import { RPI2C } from './peripherals/i2c.js';
import { IO_LAYOUT_RP2350, RPIO } from './peripherals/io.js';
import { RPPADS } from './peripherals/pads.js';
import { Peripheral, UnimplementedPeripheral } from './peripherals/peripheral.js';
import { RPPIO } from './peripherals/pio.js';
import { RPPLL } from './peripherals/pll.js';
import { RPPPBM33 } from './peripherals/ppb-m33.js';
import { RPPSM } from './peripherals/psm.js';
import { RPPWM } from './peripherals/pwm.js';
import {
  RP2350SysInfo,
  RPBootRAM,
  RPOTP,
  RPOTPData,
  RPPowman,
  RPQMI,
  QmiPsram,
  RPTicks,
  RPTRNG,
  StoredPeripheral,
} from './peripherals/rp2350-misc.js';
import { RPReset } from './peripherals/reset.js';
import { RPSPI } from './peripherals/spi.js';
import { RPIOQSPI, SpiFlash } from './peripherals/ssi.js';
import { RPTBMAN } from './peripherals/tbman.js';
import { RPTimer } from './peripherals/timer.js';
import { RPUART } from './peripherals/uart.js';
import { RPWatchdog } from './peripherals/watchdog.js';
import { RPXOSC } from './peripherals/xosc.js';
import { RP2040 } from './rp2040.js';
import { RPSIO2 } from './sio2.js';

/*
 * The RP2350 (Arm side): two Cortex-M33 cores with the DCP (cp4) and GPIO (cp0) coprocessors,
 * 520 KB SRAM, the QMI in front of XIP flash (CS0) and an optional PSRAM (CS1), and the RP2350
 * peripheral map. Built on the RP2040 class, whose peripherals it reuses with their RP2350 options.
 *
 * The boot ROM is high-level: a small Thumb image whose entry points are `bkpt` stubs handled
 * here. Reset finds the IMAGE_DEF block in the first 4 KB of flash and enters the image the way
 * the real ROM does; core 1 waits for the SIO FIFO launch sequence; `rom_table_lookup` hands out
 * stubs for the flash, sys-info, OTP and reboot functions the SDK calls.
 */

const KB = 1024;
const MB = 1024 * KB;
const LOG_NAME = 'RP2350';

const ROM_SIZE = 32 * KB;
const XIP_BASE = 0x10000000;
const XIP_SRAM_BASE = 0x13ffc000;
const XIP_SRAM_END = 0x14000000;
const XIP_MAINTENANCE_BASE = 0x18000000;
const XIP_NOTRANSLATE_BASE = 0x1c000000;
const SRAM_BASE = 0x20000000;
const DPRAM_BASE = 0x50100000;
const DPRAM_SIZE = 4 * KB;
const SIO_BASE = 0xd0000000;
const CS1_OFFSET = 16 * MB;

const DWT_CTRL = 0xe0001000;
const DWT_CYCCNT = 0xe0001004;

/** Internal IRQ number (see irq.ts) -> RP2350 NVIC line, or -1 for sources the RP2350 lacks. */
const IRQ_MAP = new Int8Array(64).fill(-1);
(
  [
    [IRQ.TIMER_0, 0],
    [IRQ.TIMER_1, 1],
    [IRQ.TIMER_2, 2],
    [IRQ.TIMER_3, 3],
    [IRQ.TIMER1_0, 4],
    [IRQ.TIMER1_1, 5],
    [IRQ.TIMER1_2, 6],
    [IRQ.TIMER1_3, 7],
    [IRQ.PWM_WRAP, 8],
    [IRQ.PWM_WRAP1, 9],
    [IRQ.DMA_IRQ0, 10],
    [IRQ.DMA_IRQ1, 11],
    [IRQ.DMA_IRQ2, 12],
    [IRQ.DMA_IRQ3, 13],
    [IRQ.USBCTRL, 14],
    [IRQ.PIO0_IRQ0, 15],
    [IRQ.PIO0_IRQ1, 16],
    [IRQ.PIO1_IRQ0, 17],
    [IRQ.PIO1_IRQ1, 18],
    [IRQ.PIO2_IRQ0, 19],
    [IRQ.PIO2_IRQ1, 20],
    [IRQ.IO_BANK0, 21],
    [IRQ.IO_QSPI, 23],
    [IRQ.SIO_PROC0, 25],
    [IRQ.SIO_PROC1, 25],
    [IRQ.SIO_BELL, 26],
    [IRQ.SIO_MTIMECMP, 29],
    [IRQ.CLOCKS, 30],
    [IRQ.SPI0, 31],
    [IRQ.SPI1, 32],
    [IRQ.UART0, 33],
    [IRQ.UART1, 34],
    [IRQ.ADC_FIFO, 35],
    [IRQ.I2C0, 36],
    [IRQ.I2C1, 37],
    [IRQ.OTP, 38],
    [IRQ.TRNG, 39],
    [IRQ.PLL_SYS, 42],
    [IRQ.PLL_USB, 43],
    [IRQ.POWMAN_POW, 44],
    [IRQ.POWMAN_TIMER, 45],
  ] as [number, number][]
).forEach(([irq, line]) => (IRQ_MAP[irq] = line));

// ---- High-level boot ROM ----

const BKPT_BOOT = 0xb0;
const BKPT_CORE1_WAIT = 0xc1;
const BKPT_LOOKUP = 0xa0;

const ROM_RESET = 0x100;
const ROM_CORE1_LOOP = 0x110;
const ROM_HANG = 0x120;
const ROM_LOOKUP = 0x130;
const ROM_RET = 0x134;
const ROM_FUNC_STUBS = 0x200;

const ROM_DATA_GITREF = 0x60;
const ROM_DATA_DEVINFO_PTR = 0x64;
const ROM_DATA_XIP_SETUP_PTR = 0x68;
const ROM_DATA_PARTITION_PTR = 0x6c;
const ROM_DATA_ZEROS = 0x70;
const ROM_DATA_COPYRIGHT = 0x90;
const COPYRIGHT = '(C) 2024 Raspberry Pi Ltd (picocalcemu HLE)';

/** BOOTRAM word holding the flash device info (FLASH_DEVINFO16), as the ROM keeps it. */
const BOOTRAM_BASE = 0x400e0000;
const BOOTRAM_DEVINFO = 0x3f8;

const RT_FLAG_FUNC_ARM_SEC = 0x4;
const RT_FLAG_FUNC_ARM_NONSEC = 0x10;
const RT_FLAG_DATA = 0x40;

const ERR_NOT_PERMITTED = -4;
const ERR_INVALID_ARG = -5;
const ERR_INVALID_ADDRESS = -10;
const ERR_BUFFER_TOO_SMALL = -13;
const ERR_NOT_FOUND = -17;

const ROM_FUNCS = [
  'CX', 'EX', 'FC', 'IF', 'RE', 'RP', 'AB', 'CI', 'EB', 'FA', 'FO', 'GB', 'GP', 'GS', 'GU', 'LP',
  'OA', 'RA', 'RB', 'RC', 'SC', 'SP', 'SR', 'SS', 'XM', 'VB',
];
const ROM_DATA: Record<string, number> = {
  GR: ROM_DATA_GITREF,
  CR: ROM_DATA_COPYRIGHT,
  FD: ROM_DATA_DEVINFO_PTR,
  XF: ROM_DATA_XIP_SETUP_PTR,
  PT: ROM_DATA_PARTITION_PTR,
};

function romCode(code: number) {
  return String.fromCharCode(code & 0xff, (code >>> 8) & 0xff);
}

// IMAGE_DEF / picobin block items
const BLOCK_MARKER_START = 0xffffded3;
const BLOCK_MARKER_END = 0xab123579;
const ITEM_IMAGE_TYPE = 0x42;
const ITEM_VECTOR_TABLE = 0x03;
const ITEM_ENTRY_POINT = 0x44;
const ITEM_LAST = 0xff;
const IMAGE_TYPE_EXE = 1;
const IMAGE_CPU_RISCV = 1;

export interface RP2350Options {
  /** Flash size in bytes (reported in FLASH_DEVINFO). Default 4 MB, as on the Pico 2. */
  flashSize?: number;
  /** PSRAM on QMI CS1 in bytes, 0 for none. */
  psramSize?: number;
  /** QFN80 package (RP2350B, 48 GPIOs). */
  packageB?: boolean;
}

export class RP2350 extends RP2040 {
  // Subclass fields are assigned after the RP2040 constructor has run (useDefineForClassFields is
  // off), replacing its RP2040 parts; the constructor below then re-does the wiring that used them.
  override readonly bootrom = new Uint32Array(ROM_SIZE / 4);
  private readonly romView = new DataView(this.bootrom.buffer);
  /** SRAM, flash and the cores' registers in one WebAssembly.Memory, for wasm-compiled blocks. */
  readonly arena = new RpArena();
  override readonly sram = this.arena.sram;
  override readonly sramView = new DataView(this.sram.buffer, this.sram.byteOffset, this.sram.length);
  override readonly flash = this.arena.flash;
  override readonly flash16 = new Uint16Array(this.flash.buffer, this.flash.byteOffset, this.flash.length >>> 1);
  override readonly flashView = new DataView(this.flash.buffer, this.flash.byteOffset, this.flash.length);
  override readonly spiFlash = new SpiFlash(this.flash);
  readonly xipSram = new Uint8Array(16 * KB);
  readonly xipSramView = new DataView(this.xipSram.buffer);
  psram: Uint8Array | null = null;
  psramView: DataView | null = null;

  override readonly core0: CortexM33Core = new CortexM33Core(this, 0);
  override readonly core1: CortexM33Core = new CortexM33Core(this, 1);
  readonly dcp = [new DCP(), new DCP()];

  override readonly pllSys: RPPLL = new RPPLL(this, 'PLL_SYS');
  override readonly pllUsb: RPPLL = new RPPLL(this, 'PLL_USB');
  override readonly clocks: RPClocks = new RPClocks(this, 'CLOCKS', true);
  override readonly ppb: RPPPBM33 = new RPPPBM33(this, 'PPB');
  override readonly sio: RPSIO2 = new RPSIO2(this);

  override readonly uart: RPUART[] = [
    new RPUART(this, 'UART0', IRQ.UART0, {
      rx: DREQChannel.DREQ_UART0_RX,
      tx: DREQChannel.DREQ_UART0_TX,
    }),
    new RPUART(this, 'UART1', IRQ.UART1, {
      rx: DREQChannel.DREQ_UART1_RX,
      tx: DREQChannel.DREQ_UART1_TX,
    }),
  ];
  override readonly i2c: RPI2C[] = [new RPI2C(this, 'I2C0', IRQ.I2C0), new RPI2C(this, 'I2C1', IRQ.I2C1)];
  override readonly pwm: RPPWM = new RPPWM(this, 'PWM', {
    slices: 12,
    gpioCount: 30,
    irqs: [IRQ.PWM_WRAP, IRQ.PWM_WRAP1],
  });
  override readonly adc: RPADC = new RPADC(this, 'ADC');
  override readonly dma: RPDMA = new RPDMA(this, 'DMA', true, [
    IRQ.DMA_IRQ0,
    IRQ.DMA_IRQ1,
    IRQ.DMA_IRQ2,
    IRQ.DMA_IRQ3,
  ]);
  override readonly pio: RPPIO[] = [
    new RPPIO(this, 'PIO0', IRQ.PIO0_IRQ0, 0, true),
    new RPPIO(this, 'PIO1', IRQ.PIO1_IRQ0, 1, true),
    new RPPIO(this, 'PIO2', IRQ.PIO2_IRQ0, 2, true),
  ];
  override readonly spi: RPSPI[] = [
    new RPSPI(this, 'SPI0', IRQ.SPI0, {
      rx: DREQChannel.DREQ_SPI0_RX,
      tx: DREQChannel.DREQ_SPI0_TX,
    }),
    new RPSPI(this, 'SPI1', IRQ.SPI1, {
      rx: DREQChannel.DREQ_SPI1_RX,
      tx: DREQChannel.DREQ_SPI1_TX,
    }),
  ];

  readonly timers = [
    new RPTimer(this, 'TIMER0', [IRQ.TIMER_0, IRQ.TIMER_1, IRQ.TIMER_2, IRQ.TIMER_3], true),
    new RPTimer(this, 'TIMER1', [IRQ.TIMER1_0, IRQ.TIMER1_1, IRQ.TIMER1_2, IRQ.TIMER1_3], true),
  ];
  readonly qmi: RPQMI = new RPQMI(this, 'QMI');
  readonly bootram = new RPBootRAM(this, 'BOOTRAM');
  readonly sysinfo = new RP2350SysInfo(this, 'SYSINFO');
  readonly resets = new RPReset(this, 'RESETS');
  readonly psm = new RPPSM(this, 'PSM');
  readonly powman = new RPPowman(this, 'POWMAN');
  private readonly ppbStored = new Map<number, number>();
  private cyccntOffset = 0;

  override readonly peripherals: { [index: number]: Peripheral } = {
    0x40000: this.sysinfo,
    0x40008: new StoredPeripheral(this, 'SYSCFG'),
    0x40010: this.clocks,
    0x40018: this.psm,
    0x40020: this.resets,
    0x40028: new RPIO(this, 'IO_BANK0', IO_LAYOUT_RP2350),
    0x40030: new RPIOQSPI(this, 'IO_QSPI', this.ssi, 3),
    0x40038: new RPPADS(this, 'PADS_BANK0', 'bank0'),
    0x40040: new RPPADS(this, 'PADS_QSPI', 'qspi'),
    0x40048: new RPXOSC(this, 'XOSC'),
    0x40050: this.pllSys,
    0x40058: this.pllUsb,
    0x40060: new StoredPeripheral(this, 'ACCESSCTRL'),
    0x40068: new RPBUSCTRL(this, 'BUSCTRL'),
    0x40070: this.uart[0],
    0x40078: this.uart[1],
    0x40080: this.spi[0],
    0x40088: this.spi[1],
    0x40090: this.i2c[0],
    0x40098: this.i2c[1],
    0x400a0: this.adc,
    0x400a8: this.pwm,
    0x400b0: this.timers[0],
    0x400b8: this.timers[1],
    0x400c0: new StoredPeripheral(this, 'HSTX_CTRL'),
    0x400c8: new StoredPeripheral(this, 'XIP_CTRL', { 0x00: 0x00000083 }),
    0x400d0: this.qmi,
    0x400d8: new RPWatchdog(this, 'WATCHDOG', 1_000_000),
    0x400e0: this.bootram,
    0x400e8: new UnimplementedPeripheral(this, 'ROSC'),
    0x400f0: new RPTRNG(this, 'TRNG'),
    // SHA256 CSR: WDATA_RDY and SUM_VLD set, big-endian byte swap on
    0x400f8: new StoredPeripheral(this, 'SHA256', { 0x00: 0x00001206 }),
    0x40100: this.powman,
    0x40108: new RPTicks(this, 'TICKS'),
    0x40120: new RPOTP(this, 'OTP'),
    0x40130: new RPOTPData(this, 'OTP_DATA'),
    0x40134: new RPOTPData(this, 'OTP_DATA_RAW'),
    0x40140: new StoredPeripheral(this, 'OTP_DATA_GUARDED'),
    0x40148: new StoredPeripheral(this, 'CORESIGHT_TRACE'),
    0x40158: new StoredPeripheral(this, 'GLITCH_DETECTOR'),
    0x40160: new RPTBMAN(this, 'TBMAN'),
    0x50000: this.dma,
    0x50110: this.usbCtrl,
    0x50200: this.pio[0],
    0x50300: this.pio[1],
    0x50400: this.pio[2],
    0x50500: new StoredPeripheral(this, 'XIP_AUX'),
  };

  readonly options: Required<RP2350Options>;
  /** Progress of the core 1 launch sequence received over the SIO FIFO. */
  private core1Seq = 0;
  private readonly core1Launch = [0, 0, 0];

  constructor(clock: IClock = new SimulationClock(), options: RP2350Options = {}) {
    super(clock);
    this.options = { flashSize: 4 * MB, psramSize: 0, packageB: false, ...options };
    if (this.options.psramSize) {
      this.psram = new Uint8Array(this.options.psramSize);
      this.psramView = new DataView(this.psram.buffer);
    }
    this.sysinfo.packageSel = this.options.packageB ? 0 : 1;
    this.resets.mask = 0x1fffffff;
    this.psm.bitsMask = 0x1ffffff;
    this.psm.proc1Bit = 1 << 24;
    this.ssi.flash = this.spiFlash;
    this.qmi.cs0 = this.spiFlash;
    for (const core of [this.core0, this.core1]) {
      const regs = this.arena.registers(core.index);
      regs.set(core.registers);
      (core as { registers: Uint32Array }).registers = regs;
    }
    if (this.options.psramSize) this.qmi.cs1 = new QmiPsram(this.options.psramSize);
    this.qmi.flashBytes = Math.min(this.flash.length, 16 * MB);
    this.core0.rawTimer = this.core1.rawTimer = this.timers[0];
    this.qmi.updateDirect();

    this.core = this.core0;
    this.watchdog.onWatchdogTrigger = () => this.chipReset();
    this.ppb.onSysReset = () => this.chipReset();
    const sev = () => {
      this.core0.signalEvent();
      this.core1.signalEvent();
    };
    for (const [i, core] of [this.core0, this.core1].entries()) {
      core.onSev = sev;
      core.coprocessors[0] = this.sio.gpioCoprocessor;
      core.coprocessors[4] = this.dcp[i];
      core.onBreakpoint = (c: CortexM33Core, imm: number) => this.romBreakpoint(c, imm);
    }
    this.rebuildPeripheralTable();
    this.buildRom();
    this.reset();
  }

  override get watchdog() {
    return (this.peripherals[0x400d8] ?? this.peripherals[0x40058]) as RPWatchdog;
  }

  override loadBootrom(bootromData: Uint32Array) {
    this.bootrom.fill(0);
    this.bootrom.set(bootromData.subarray(0, this.bootrom.length));
    this.reset();
  }

  override reset() {
    // Called once from the RP2040 constructor, before this class's fields exist.
    if (!this.qmi) {
      super.reset();
      return;
    }
    this.flash.fill(0xff);
    this.psram?.fill(0);
    this.chipReset();
  }

  // ---- Interrupts ----

  override setInterrupt(irq: number, value: boolean) {
    if (irq === IRQ.SIO_PROC0 || irq === IRQ.SIO_PROC1) {
      this.setInterruptFor(irq - IRQ.SIO_PROC0, irq, value);
      return;
    }
    const line = IRQ_MAP[irq];
    if (line < 0) return;
    this.core0.setInterrupt(line, value);
    this.core1.setInterrupt(line, value);
  }

  override setInterruptFor(core: number, irq: number, value: boolean) {
    const line = IRQ_MAP[irq];
    if (line < 0) return;
    (core ? this.core1 : this.core0).setInterrupt(line, value);
  }

  // ---- Reset ----

  private resetM33(core: CortexM33Core) {
    this.resetCoreState(core);
    core.VTOR = 0;
    core.MSPLIM = core.PSPLIM = 0;
    core.s.fill(0);
    core.nvicLevel.fill(0);
  }

  override chipReset() {
    if (!this.qmi) {
      super.chipReset();
      return;
    }
    this.resetM33(this.core0);
    this.resetM33(this.core1);
    for (const dcp of this.dcp) dcp.reset();
    this.selectCore(0);
    this.core1Off = false;
    this.core1Seq = 0;
    this.sio.resetFifos();
    this.sio.spinLock = 0;
    this.sio.reset();
    this.watchdog.writeUint32(0x00, 0); // CTRL: disable
    for (const timer of this.timers) {
      timer.writeUint32(0x40, 0); // INTE
      timer.writeUint32(0x20, 0xf); // ARMED: disarm all alarms
    }
    this.dma.writeUint32(0x464, 0xffff); // CHAN_ABORT
    for (const inte of [0x404, 0x414, 0x424, 0x434]) this.dma.writeUint32(inte, 0);
    for (const pio of this.pio) pio.writeUint32(0x000, 0); // CTRL: stop all state machines
    this.pwm.reset();
    this.ppb.reset();
    this.qmi.reset();
    this.bootram.reset();
    this.bootram.ram[BOOTRAM_DEVINFO >> 2] = this.flashDevInfo();
    // The ROM leaves an XIP setup function at the start of BOOTRAM; the SDK copies it out and calls
    // it after flash erase/program to re-enter XIP. Emulated XIP needs no setup: `bx lr`.
    this.bootram.ram[0] = 0xbf004770;
    this.ppbStored.clear();
    this.cyccntOffset = 0;
    this.core = this.core1;
    this.core1.reset();
    this.core = this.core0;
    this.core0.reset();
  }

  override setCore1Off(off: boolean) {
    if (off === this.core1Off) return;
    this.core1Off = off;
    this.resetM33(this.core1);
    this.dcp[1].reset();
    this.core1Seq = 0;
    this.sio.resetFifos();
    if (!off) {
      const prev = this.core;
      this.core = this.core1;
      this.core1.reset();
      this.core = prev;
    }
  }

  /** FLASH_DEVINFO: CS0 size in bits 11:8 (0 = none, n = 4 KB << n), CS1 in 15:12. */
  private flashDevInfo() {
    const sizeCode = (bytes: number) => {
      if (!bytes) return 0;
      let n = 1;
      while (4 * KB << n < bytes && n < 12) n++;
      return n;
    };
    return (sizeCode(this.options?.flashSize ?? 4 * MB) << 8) | (sizeCode(this.options?.psramSize ?? 0) << 12);
  }

  // ---- Memory ----

  /** Physical QMI address (CS0 at 0, CS1 at 16 MB) for an XIP address, or -1 if unmapped. */
  private xipPhys(address: number) {
    if (address >= XIP_NOTRANSLATE_BASE) return address & 0x1ffffff;
    if (address >= XIP_MAINTENANCE_BASE) return -1;
    const offset = address & 0x1ffffff;
    if (this.qmi.identity) return offset;
    const t = this.qmi.translate(offset);
    return t < 0 ? -1 : (offset & CS1_OFFSET) | t;
  }

  private xipRead(address: number, bytes: number) {
    let view: DataView;
    let at: number;
    if (address >= XIP_SRAM_BASE && address < XIP_SRAM_END) {
      view = this.xipSramView;
      at = address - XIP_SRAM_BASE;
    } else {
      const phys = this.xipPhys(address);
      if (phys < 0) return 0;
      if (phys < CS1_OFFSET) {
        view = this.flashView;
        at = phys;
      } else {
        if (!this.psramView) return 0;
        view = this.psramView;
        at = phys - CS1_OFFSET;
      }
      if (at + bytes > view.byteLength) return 0;
    }
    return bytes === 4 ? view.getUint32(at, true) : bytes === 2 ? view.getUint16(at, true) : view.getUint8(at);
  }

  private xipWrite(address: number, value: number, bytes: number) {
    let view: DataView;
    let at: number;
    if (address >= XIP_SRAM_BASE && address < XIP_SRAM_END) {
      view = this.xipSramView;
      at = address - XIP_SRAM_BASE;
    } else {
      // Cache maintenance writes do nothing; flash (CS0) cannot be written through XIP.
      const phys = this.xipPhys(address);
      if (phys < CS1_OFFSET || !this.psramView) return;
      view = this.psramView;
      at = phys - CS1_OFFSET;
      if (at + bytes > view.byteLength) return;
    }
    if (bytes === 4) view.setUint32(at, value, true);
    else if (bytes === 2) view.setUint16(at, value, true);
    else view.setUint8(at, value);
  }

  private ppbRead(address: number) {
    // 0xe002e000 is the Non-secure alias of the SCS
    if ((address & 0xfffdf000) >>> 0 === 0xe000e000) return this.ppb.readUint32(address & 0xfff);
    if (address === DWT_CYCCNT) return (this.core.cycles + this.cyccntOffset) >>> 0;
    if (address === DWT_CTRL) return (this.ppbStored.get(address) ?? 0x40000000) >>> 0;
    return this.ppbStored.get(address) ?? 0;
  }

  private ppbWrite(address: number, value: number) {
    if ((address & 0xfffdf000) >>> 0 === 0xe000e000) {
      this.ppb.writeUint32(address & 0xfff, value);
    } else if (address === DWT_CYCCNT) {
      this.cyccntOffset = (value >>> 0) - this.core.cycles;
    } else {
      this.ppbStored.set(address, value >>> 0);
    }
  }

  override readUint32(address: number): number {
    address >>>= 0;
    if (address < ROM_SIZE) return this.bootrom[address >>> 2];
    switch (address >>> 28) {
      case 0x1:
        if (address - XIP_BASE < this.qmi.directLimit - 3) {
          return this.flashView.getUint32(address - XIP_BASE + this.qmi.directShift, true);
        }
        return this.xipRead(address, 4);
      case 0x2: {
        const at = address - SRAM_BASE;
        if (at + 3 < this.sram.length) return this.sramView.getUint32(at, true);
        break;
      }
      case 0xd:
        return this.sio.readUint32((address - SIO_BASE) & 0xffff);
      case 0xe:
        return this.ppbRead(address);
      case 0x5:
        if (address >= DPRAM_BASE && address < DPRAM_BASE + DPRAM_SIZE) {
          return this.usbDPRAMView.getUint32(address - DPRAM_BASE, true);
        }
        break;
    }
    const peripheral = this.findPeripheral(address);
    if (peripheral) return peripheral.readUint32(address & 0x3fff);
    this.logger.warn(LOG_NAME, `Read from invalid memory address: ${address.toString(16)}`);
    return 0;
  }

  override readUint16(address: number): number {
    address >>>= 0;
    if (address >= XIP_BASE && address - XIP_BASE < this.qmi.directLimit - 1) {
      return this.flashView.getUint16(address - XIP_BASE + this.qmi.directShift, true);
    }
    if (address >= SRAM_BASE && address - SRAM_BASE + 1 < this.sram.length) {
      return this.sramView.getUint16(address - SRAM_BASE, true);
    }
    if (address < ROM_SIZE) return this.romView.getUint16(address, true);
    if (address >>> 28 === 1) return this.xipRead(address, 2);
    const value = this.readUint32(address & ~3);
    return address & 2 ? value >>> 16 : value & 0xffff;
  }

  override readUint8(address: number): number {
    address >>>= 0;
    if (address >= SRAM_BASE && address - SRAM_BASE < this.sram.length) {
      return this.sram[address - SRAM_BASE];
    }
    if (address >= XIP_BASE && address - XIP_BASE < this.qmi.directLimit) {
      return this.flash[address - XIP_BASE + this.qmi.directShift];
    }
    if (address < ROM_SIZE) return this.romView.getUint8(address);
    if (address >>> 28 === 1) return this.xipRead(address, 1);
    const value = this.readUint32(address & ~3);
    return (value >>> (8 * (address & 3))) & 0xff;
  }

  override writeUint32(address: number, value: number) {
    address >>>= 0;
    switch (address >>> 28) {
      case 0x2: {
        const at = address - SRAM_BASE;
        if (at + 3 < this.sram.length) {
          this.sramView.setUint32(at, value, true);
          if (this.codePages !== null && this.codePages[at >>> 8] !== 0) this.onCodeWrite?.(at, 4);
          return;
        }
        break;
      }
      case 0x1:
        this.xipWrite(address, value, 4);
        return;
      case 0xd:
        this.sio.writeUint32((address - SIO_BASE) & 0xffff, value);
        return;
      case 0xe:
        this.ppbWrite(address, value);
        return;
      case 0x4:
      case 0x5: {
        if (address >= DPRAM_BASE && address < DPRAM_BASE + DPRAM_SIZE) {
          const offset = address - DPRAM_BASE;
          this.usbDPRAMView.setUint32(offset, value, true);
          this.usbCtrl.DPRAMUpdated(offset, value);
          return;
        }
        const peripheral = this.findPeripheral(address);
        if (peripheral) {
          peripheral.writeUint32Atomic(address & 0xfff, value, (address & 0x3000) >> 12);
          return;
        }
        break;
      }
    }
    if (address < ROM_SIZE) return; // ROM
    this.logger.warn(LOG_NAME, `Write to undefined address: ${address.toString(16)}`);
  }

  /** Narrow writes: memories take them as they are, peripherals see the value replicated. */
  private writeNarrow(address: number, value: number, bytes: 1 | 2) {
    address >>>= 0;
    const top = address >>> 28;
    if (top === 0x2) {
      const at = address - SRAM_BASE;
      if (at + bytes - 1 < this.sram.length) {
        if (bytes === 1) this.sram[at] = value;
        else this.sramView.setUint16(at, value, true);
        if (this.codePages !== null && this.codePages[at >>> 8] !== 0) this.onCodeWrite?.(at, bytes);
        return;
      }
    } else if (top === 0x1) {
      this.xipWrite(address, value, bytes);
      return;
    } else if (top === 0x4 || top === 0x5) {
      if (address >= DPRAM_BASE && address < DPRAM_BASE + DPRAM_SIZE) {
        // read-modify-write keeps DPRAMUpdated informed of the whole word
      } else {
        const peripheral = this.findPeripheral(address);
        if (peripheral) {
          const v = bytes === 1 ? (value & 0xff) * 0x01010101 : (value & 0xffff) * 0x00010001;
          peripheral.writeUint32Atomic(address & 0xffc, v >>> 0, (address & 0x3000) >> 12);
          return;
        }
      }
    }
    const aligned = address & ~3;
    const shift = 8 * (address & 3);
    const mask = (bytes === 1 ? 0xff : 0xffff) << shift;
    const old = this.readUint32(aligned);
    this.writeUint32(aligned, ((old & ~mask) | ((value << shift) & mask)) >>> 0);
  }

  override writeUint16(address: number, value: number) {
    this.writeNarrow(address, value & 0xffff, 2);
  }

  override writeUint8(address: number, value: number) {
    this.writeNarrow(address, value & 0xff, 1);
  }

  override get gpioValues() {
    let result = 0;
    const n = Math.min(this.gpio.length, 32);
    for (let i = 0; i < n; i++) {
      if (this.gpio[i].inputValue) result |= 1 << i;
    }
    return result >>> 0;
  }

  // ---- Boot ROM ----

  private buildRom() {
    const rom = this.romView;
    const h = (addr: number, v: number) => rom.setUint16(addr, v, true);
    const w = (addr: number, v: number) => rom.setUint32(addr, v >>> 0, true);
    this.bootrom.fill(0);
    // vector table: initial SP, reset, and every other exception parks in a `b .`
    w(0x00, SRAM_BASE + this.sram.length);
    w(0x04, ROM_RESET | 1);
    for (let i = 2; i < 16; i++) w(i * 4, ROM_HANG | 1);
    // magic 'M', 'u', 2, version; then the well-known pointers
    rom.setUint8(0x10, 0x4d);
    rom.setUint8(0x11, 0x75);
    rom.setUint8(0x12, 0x02);
    rom.setUint8(0x13, 0x02);
    h(0x14, ROM_DATA_ZEROS); // function table (unused on Arm: everything goes through lookup)
    h(0x16, ROM_LOOKUP | 1);
    // reset: bkpt BOOT (never returns), then park
    h(ROM_RESET, 0xbe00 | BKPT_BOOT);
    h(ROM_RESET + 2, 0xe7fe);
    // core 1 wait loop: bkpt WAIT; wfe; b loop
    h(ROM_CORE1_LOOP, 0xbe00 | BKPT_CORE1_WAIT);
    h(ROM_CORE1_LOOP + 2, 0xbf20);
    h(ROM_CORE1_LOOP + 4, 0xe7fc);
    h(ROM_HANG, 0xe7fe);
    h(ROM_LOOKUP, 0xbe00 | BKPT_LOOKUP);
    h(ROM_LOOKUP + 2, 0x4770);
    h(ROM_RET, 0x4770);
    ROM_FUNCS.forEach((_, i) => {
      h(ROM_FUNC_STUBS + 4 * i, 0xbe00 | i);
      h(ROM_FUNC_STUBS + 4 * i + 2, 0x4770);
    });
    // data
    w(ROM_DATA_GITREF, 0x8d9f4ef0);
    w(ROM_DATA_DEVINFO_PTR, BOOTRAM_BASE + BOOTRAM_DEVINFO);
    w(ROM_DATA_XIP_SETUP_PTR, ROM_RET | 1);
    w(ROM_DATA_PARTITION_PTR, ROM_DATA_ZEROS);
    for (let i = 0; i < COPYRIGHT.length; i++) rom.setUint8(ROM_DATA_COPYRIGHT + i, COPYRIGHT.charCodeAt(i));
  }

  private romBreakpoint(core: CortexM33Core, imm: number): boolean {
    if (imm & 0x10000) return false; // 32-bit encodings are not ROM stubs
    const pc = core.PC - 4; // R15 reads as the instruction address + 4
    if (pc >= ROM_SIZE) return false;
    if (imm === BKPT_BOOT) {
      if (core === this.core1) {
        // Like the real ROM: drain core 1's mailbox, then push a 0 to tell core 0 it is up
        // (multicore_reset_core1 waits for it).
        const sio = this.sio;
        while (sio.readUint32(0x50) & 1) sio.readUint32(0x58);
        if (sio.readUint32(0x50) & 2) sio.writeUint32(0x54, 0);
        this.core0.signalEvent();
        core.branchTo(ROM_CORE1_LOOP);
      } else {
        this.bootFlash(core);
      }
      return true;
    }
    if (imm === BKPT_CORE1_WAIT) {
      this.core1Wait(core);
      return true;
    }
    if (imm === BKPT_LOOKUP) {
      core.registers[0] = this.romLookup(core.registers[0], core.registers[1]);
      return true;
    }
    if (imm < ROM_FUNCS.length) {
      const result = this.romFunction(core, ROM_FUNCS[imm]);
      core.registers[0] = result >>> 0;
      return true;
    }
    return false;
  }

  private romLookup(code: number, mask: number) {
    const name = romCode(code);
    if (mask & RT_FLAG_DATA) {
      const addr = ROM_DATA[name];
      if (addr !== undefined) return addr;
    }
    if (mask & (RT_FLAG_FUNC_ARM_SEC | RT_FLAG_FUNC_ARM_NONSEC)) {
      const i = ROM_FUNCS.indexOf(name);
      if (i >= 0) return (ROM_FUNC_STUBS + 4 * i) | 1;
    }
    this.logger.warn(LOG_NAME, `ROM lookup of unknown code '${name}' (mask 0x${mask.toString(16)})`);
    return 0;
  }

  /**
   * Finds the IMAGE_DEF in the first 4 KB of the flash region at `base` (a flash offset):
   * [vector table, pc, sp, splim] or null.
   */
  findImageDef(base = 0, limit = 4 * KB): { vtor: number; pc?: number; sp?: number; splim?: number } | null {
    const view = new DataView(this.flash.buffer, this.flash.byteOffset + base, Math.min(limit, 4 * KB, this.flash.length - base));
    const end = view.byteLength;
    for (let start = 0; start + 8 <= end; start += 4) {
      if (view.getUint32(start, true) !== BLOCK_MARKER_START) continue;
      let pos = start + 4;
      let isImage = false;
      let arm = true;
      let vtor = XIP_BASE;
      let pc: number | undefined;
      let sp: number | undefined;
      let splim: number | undefined;
      let ok = false;
      while (pos + 4 <= end) {
        const header = view.getUint32(pos, true);
        const type = header & 0xff;
        const size = type & 0x80 ? (header >>> 8) & 0xffff : (header >>> 8) & 0xff;
        if (type === ITEM_LAST) {
          // LAST, link word, end marker
          ok = pos + 12 <= end && view.getUint32(pos + 8, true) === BLOCK_MARKER_END;
          break;
        }
        if (!size) break;
        if (type === ITEM_IMAGE_TYPE) {
          const flags = header >>> 16;
          isImage = (flags & 0xf) === IMAGE_TYPE_EXE;
          arm = ((flags >>> 8) & 7) !== IMAGE_CPU_RISCV;
        } else if (type === ITEM_VECTOR_TABLE) {
          vtor = view.getUint32(pos + 4, true);
        } else if (type === ITEM_ENTRY_POINT) {
          pc = view.getUint32(pos + 4, true);
          sp = view.getUint32(pos + 8, true);
          if (size >= 4) splim = view.getUint32(pos + 12, true);
        }
        pos += size * 4;
      }
      if (ok && isImage && arm) return { vtor, pc, sp, splim };
    }
    return null;
  }

  private bootFlash(core: CortexM33Core) {
    let image = this.findImageDef();
    if (!image) {
      this.logger.warn(LOG_NAME, 'No Arm IMAGE_DEF in the first 4 KB of flash; booting the vector table at 0x10000000');
      image = { vtor: XIP_BASE };
    }
    this.enterImage(core, image);
  }

  /** Enters an image the way the ROM does: VTOR, MSP (and MSPLIM) and the entry point. */
  private enterImage(core: CortexM33Core, image: { vtor: number; pc?: number; sp?: number; splim?: number }) {
    const vtor = image.vtor >>> 0;
    core.VTOR = vtor;
    core.SP = (image.sp ?? this.readUint32(vtor)) >>> 0;
    if (image.splim !== undefined) core.MSPLIM = image.splim >>> 0;
    core.branchTo((image.pc ?? this.readUint32(vtor + 4)) >>> 0);
  }

  /** Core 1's half of the multicore_launch_core1 handshake: echo each word, act on 0,0,1,vtor,sp,pc. */
  private core1Wait(core: CortexM33Core) {
    const sio = this.sio;
    while (sio.readUint32(0x50) & 1) {
      const v = sio.readUint32(0x58) >>> 0;
      if (sio.readUint32(0x50) & 2) sio.writeUint32(0x54, v);
      this.core0.signalEvent(); // the ROM's `sev` after the echo
      if (this.core1Seq < 3) {
        const expected = this.core1Seq === 2 ? 1 : 0;
        this.core1Seq = v === expected ? this.core1Seq + 1 : v === 0 ? 1 : 0;
        continue;
      }
      this.core1Launch[this.core1Seq - 3] = v;
      this.core1Seq++;
      if (this.core1Seq === 6) {
        this.core1Seq = 0;
        const [vtor, sp, pc] = this.core1Launch;
        core.VTOR = vtor & ~0x7f;
        core.SP = sp;
        core.branchTo(pc);
        return;
      }
    }
  }

  private flashErase(offset: number, count: number) {
    offset &= 0xffffff;
    const end = Math.min(offset + count, this.flash.length);
    if (end <= offset) return;
    this.flash.fill(0xff, offset, end);
    this.spiFlash.onWrite?.(offset, end - offset);
    this.spiFlash.onChange?.();
  }

  private flashProgram(offset: number, data: number, count: number) {
    offset &= 0xffffff;
    const end = Math.min(offset + count, this.flash.length);
    for (let i = offset; i < end; i++) this.flash[i] &= this.readUint8(data + i - offset);
    if (end > offset) {
      this.spiFlash.onWrite?.(offset, end - offset);
      this.spiFlash.onChange?.();
    }
  }

  private romFunction(core: CortexM33Core, name: string): number {
    const R = core.registers;
    const [r0, r1, r2, r3] = [R[0] >>> 0, R[1] >>> 0, R[2] >>> 0, R[3] >>> 0];
    switch (name) {
      case 'CX': // flash_enter_cmd_xip
      case 'EX': // flash_exit_xip
      case 'FC': // flash_flush_cache
      case 'IF': // connect_internal_flash
      case 'XM': // flash_select_xip_read_mode
        return 0;
      case 'RE': // flash_range_erase(addr, count, block_size, block_cmd)
        this.flashErase(r0, r1);
        return 0;
      case 'RP': // flash_range_program(addr, data, count)
        this.flashProgram(r0, r1, r2);
        return 0;
      case 'RA': // flash_reset_address_translation
        for (let i = 0; i < 8; i++) this.qmi.writeUint32(0x34 + 4 * i, 0x04000000 | ((i & 3) * 0x400));
        return 0;
      case 'FA': {
        // flash_runtime_to_storage_addr
        if (r0 < XIP_BASE || r0 >= XIP_MAINTENANCE_BASE) return ERR_INVALID_ADDRESS;
        const phys = this.xipPhys(r0);
        return phys < 0 || phys >= CS1_OFFSET ? ERR_INVALID_ADDRESS : phys;
      }
      case 'FO': {
        // flash_op(flags, addr, size, buf)
        if (r0 & ~0x00070301) return ERR_INVALID_ARG;
        let offset: number;
        if (r0 & 1) {
          offset = this.xipPhys(r1);
          if (r1 < XIP_BASE || r1 >= XIP_MAINTENANCE_BASE || offset < 0 || offset >= CS1_OFFSET) {
            return ERR_INVALID_ADDRESS;
          }
        } else {
          offset = r1 & 0xffffff;
        }
        if (offset + r2 > this.flash.length) return ERR_INVALID_ADDRESS;
        switch ((r0 >>> 16) & 7) {
          case 0:
            if ((offset | r2) & 0xfff) return ERR_INVALID_ARG;
            this.flashErase(offset, r2);
            return 0;
          case 1:
            if ((offset | r2) & 0xff) return ERR_INVALID_ARG;
            this.flashProgram(offset, r3, r2);
            return 0;
          case 2:
            for (let i = 0; i < r2; i++) this.writeUint8(r3 + i, this.flash[offset + i]);
            return 0;
        }
        return ERR_INVALID_ARG;
      }
      case 'GS':
        return this.getSysInfo(r0, r1, r2);
      case 'OA': {
        // otp_access(buf, len, cmd): reads return zeros (blank OTP), writes are refused
        if (r2 & 0x10000) return ERR_NOT_PERMITTED;
        for (let i = 0; i < r1; i++) this.writeUint8(r0 + i, 0);
        return 0;
      }
      case 'RB': {
        // reboot(flags, delay_ms, p0, p1)
        this.logger.info(LOG_NAME, `ROM reboot (flags 0x${r0.toString(16)})`);
        const exec = this.core as CortexM33Core;
        this.chipReset();
        exec.branchTo(exec.PC);
        return 0;
      }
      case 'GP': // get_partition_table_info
      case 'GB': // get_b_partition
      case 'GU': // get_uf2_target_partition
      case 'AB': // pick_ab_partition
        return ERR_NOT_FOUND;
      case 'CI': // chain_image(workarea, workarea_size, region_base, region_size)
        return this.chainImage(core, r2, r3);
      case 'SC': // secure_call
      case 'VB': // validate_ns_buffer
        return ERR_NOT_PERMITTED;
      case 'LP': // load_partition_table
      case 'EB': // explicit_buy
      case 'RC': // set_rom_callback
      case 'SP': // set_ns_api_permission
      case 'SR': // bootrom_state_reset
      case 'SS': // set_bootrom_stack
        return 0;
    }
    this.logger.warn(LOG_NAME, `Unimplemented ROM function '${name}'`);
    return ERR_INVALID_ARG;
  }

  /**
   * chain_image for a flash region: like the ROM, maps the region at XIP_BASE with the QMI address
   * translation (ATRANS0-3) and enters the image there. Returns (an error) only if the region holds
   * no bootable Arm image.
   */
  private chainImage(core: CortexM33Core, regionBase: number, regionSize: number): number {
    const phys = regionBase >= XIP_BASE && regionBase < XIP_BASE + CS1_OFFSET ? regionBase - XIP_BASE : -1;
    if (phys < 0 || phys & 0xfff || phys >= this.flash.length) {
      this.logger.warn(LOG_NAME, `chain_image: unsupported region 0x${regionBase.toString(16)}`);
      return ERR_INVALID_ADDRESS;
    }
    const size = Math.min(regionSize, this.flash.length - phys) & ~0xfff;
    if (!this.findImageDef(phys, size)) return ERR_NOT_FOUND;
    const pages = size / 4096;
    for (let i = 0; i < 4; i++) {
      const n = Math.max(0, Math.min(0x400, pages - i * 0x400));
      this.qmi.writeUint32(0x34 + 4 * i, ((n << 16) | ((phys / 4096 + i * 0x400) & 0xfff)) >>> 0);
    }
    this.logger.info(LOG_NAME, `chain_image: flash 0x${phys.toString(16)} (+0x${size.toString(16)}) mapped at XIP_BASE`);
    // The vector table and entry point are runtime addresses, valid now that the region is mapped
    const image = this.findImageDef(phys, size)!;
    this.enterImage(core, image);
    return core.registers[0];
  }

  private getSysInfo(buf: number, words: number, flags: number) {
    const supported = flags & 0x7f;
    const out = [supported];
    if (supported & 0x01) out.push(this.sysinfo.packageSel, 0x12345678, 0x9abcdef0); // CHIP_INFO
    if (supported & 0x02) out.push(0); // CRITICAL
    if (supported & 0x04) out.push(0); // CPU_INFO: Arm
    if (supported & 0x08) out.push(this.flashDevInfo()); // FLASH_DEV_INFO
    if (supported & 0x10) out.push(0x1234abcd, 0x5678ef01, 0x9abc2345, 0xdef06789); // BOOT_RANDOM
    if (supported & 0x20) out.push(0x0badf00d, 0xcafef00d); // NONCE
    if (supported & 0x40) out.push(0x00ff00ff, 0, 0, 0); // BOOT_INFO: normal boot, no partition
    if (out.length > words) return ERR_BUFFER_TOO_SMALL;
    out.forEach((v, i) => this.writeUint32(buf + 4 * i, v >>> 0));
    return out.length;
  }
}

/** True for the M33-based chip; lets board code branch without importing the class. */
export function isRP2350(chip: RP2040): chip is RP2350 {
  return chip instanceof RP2350;
}
