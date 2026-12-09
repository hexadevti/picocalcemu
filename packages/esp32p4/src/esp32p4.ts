/**
 * The ESP32-P4 SoC (chip revision v3.x): two HP RISC-V cores, mask ROM, 768 KB L2MEM, MMU-mapped
 * flash and PSRAM, and the peripherals ESP-IDF needs to boot. The second-stage bootloader is
 * replaced by bootApp(), which maps and loads the app image like the real one does.
 */
import { Bus, Mem } from './bus.js';
import { Regs } from './regs.js';
import { CLIC_LINES, Hart, type HartHost } from './rv32.js';
import { RvJit } from './jit.js';
import { Arena, PT, STORE_SYNCED, TIMER, WATCH, WPT, WasmJit, X_PC } from './wjit.js';
import { HexPsram, SpiFlash } from './spiflash.js';
import { I2cController } from './periph/i2c.js';
import { Gpio } from './periph/gpio.js';
import { AHB_LAYOUT, DMA_PERI, Gdma } from './periph/gdma.js';
import { I2s } from './periph/i2s.js';
import { Sha } from './periph/sha.js';
import { GpSpi } from './periph/gpspi.js';

export const MB = 1 << 20;

/** Interrupt source numbers (soc/interrupts.h). */
export const SRC = {
  LP_WDT: 1,
  USB_SERIAL_JTAG: 22,
  SPI2: 25,
  SPI3: 26,
  I2S0: 27,
  UART0: 31,
  I2C0: 44,
  I2C1: 45,
  TG0_T0: 46,
  TG0_WDT: 48,
  TG1_WDT: 51,
  SYSTIMER_TARGET0: 53,
  AHB_DMA_IN_CH0: 56,
  AHB_DMA_OUT_CH0: 59,
  AXI_DMA_IN_CH0: 62,
  AXI_DMA_OUT_CH0: 65,
  GPIO0: 74,
  FROM_CPU0: 79,
  MAX: 136,
} as const;

/** Base addresses (soc/reg_base.h, hw_ver3). */
export const BASE = {
  GDMA: 0x50081000,
  AHB_DMA: 0x50085000,
  DMA2D: 0x50088000,
  AXI_DMA: 0x5008a000,
  FLASH_SPI1: 0x5008d000,
  FLASH_SPI0: 0x5008c000,
  PSRAM_MSPI0: 0x5008e000,
  PSRAM_MSPI1: 0x5008f000,
  SHA: 0x50091000,
  TIMG0: 0x500c2000,
  TIMG1: 0x500c3000,
  I2C0: 0x500c4000,
  I2C1: 0x500c5000,
  I2S0: 0x500c6000,
  UART0: 0x500ca000,
  SPI2: 0x500d0000,
  SPI3: 0x500d1000,
  USB_SERIAL_JTAG: 0x500d2000,
  INTMTX: 0x500d6000,
  GPIO: 0x500e0000,
  IO_MUX: 0x500e1000,
  SYSTIMER: 0x500e2000,
  HP_SYS: 0x500e5000,
  HP_SYS_CLKRST: 0x500e6000,
  LP_SYS: 0x50110000,
  LP_CLKRST: 0x50111000,
  LP_TIMER: 0x50112000,
  LP_ANALOG: 0x50113000,
  PMU: 0x50115000,
  LP_WDT: 0x50116000,
  EFUSE: 0x5012d000,
} as const;

/** CPU instructions per second (one cycle each). */
export const CPU_HZ = 400_000_000;
/** Registers that identify a time-poll loop: ra, sp, s0-s11 (the ones wasm blocks write back for it). */
const SPIN_REGS = STORE_SYNCED;
/** Identical time reads in a row (after the first) before a core is treated as waiting on the clock. */
const SPIN_PASSES = 2;
/**
 * Most instructions between two time reads of one poll loop. Within a quantum the clock stands
 * still, so a loop that does real work between reads (emu8's 6502 reads it once per emulated
 * instruction) also sees the same value with the same registers: only the gap tells it apart.
 */
const SPIN_GAP = 200;
/**
 * A core found waiting on the clock sleeps this long (cycles), doubling while the same loop keeps
 * polling, up to PARK_MAX: the loop exits at most PARK_MAX late (160 us). A pacer that counts
 * toward a target (emu8's 6502) just runs ahead to catch up, so its average speed is unchanged;
 * long parks let it run in bursts instead of paying for a time read between every instruction.
 */
const PARK_MIN = 16_000;
const PARK_MAX = 64_000;
/** The systimer counts at XTAL / 2.5 = 16 MHz. */
const SYSTIMER_DIV = CPU_HZ / 16_000_000;

/** A due-time callback in CPU cycles. */
interface Timer {
  at: number;
  fn: () => void;
}

export class Esp32P4 {
  readonly bus = new Bus();
  readonly rom: Mem;
  readonly l2mem: Mem;
  readonly tcm: Mem;
  readonly lpram: Mem;
  readonly flash: Mem;
  readonly psram: Mem;
  readonly harts: Hart[];
  /** The core whose accesses the bus is serving (core-local blocks such as the CLIC use it). */
  cur = 0;
  /** Elapsed CPU cycles. */
  now = 0;
  /**
   * Instructions each core runs per CPU cycle of simulated time (<= 1). A host too slow for
   * 400 MHz lowers it so timers keep wall-clock pace while the CPU gets fewer instructions.
   */
  speed = 1;
  /** Software system reset (LP_SYS SYS_CTRL.SW_RST): esp_restart() and panic reboots. */
  onReset: () => void = () => {};
  /** The firmware erased or programmed flash. */
  onFlashWrite: () => void = () => {};
  private timers: Timer[] = [];
  private readonly blocks = new Map<number, Regs>();
  /** Interrupt source levels. */
  private readonly srcLevel = new Uint8Array(SRC.MAX);
  readonly flashMmu = new Int32Array(1024);
  readonly psramMmu = new Int32Array(1024);
  onUartByte: (b: number) => void = () => {};
  onUsbSerialByte: (b: number) => void = () => {};
  /** Debug: log of unmapped accesses. */
  onUnmapped: (addr: number, write: boolean, value: number, pc: number) => void = () => {};
  readonly uartRx: number[] = [];
  /** I2C0 and I2C1 (master mode); attach devices to `targets`. */
  readonly i2c: I2cController[] = [];
  readonly gpio: Gpio;
  readonly gdma: Gdma;
  /** GPSPI2 and GPSPI3; set `device` to what sits on each bus. */
  readonly spi: GpSpi[] = [];
  /** The AHB GDMA (I2S, UHCI, ...). */
  readonly ahbDma: Gdma;
  /** I2S0 (TX only); `onSamples` receives the stereo PCM it plays. */
  readonly i2s0: I2s;
  /** Block compiler shared by both cores: the wasm one (Esp32P4.wasm) or the JS one. */
  readonly jit: RvJit | WasmJit;
  /** Guest memory and JIT tables in one wasm memory (when the wasm compiler is used). */
  readonly arena: Arena | null = null;

  constructor(opts: { flashSize?: number; psramSize?: number } = {}) {
    const flashSize = opts.flashSize ?? 16 * MB;
    const psramSize = opts.psramSize ?? 32 * MB;
    const useWasm = Esp32P4.jit && Esp32P4.wasm && typeof WebAssembly !== 'undefined';
    const sizes = [0x20000, 0xc0000, 0x10000, 0x10000, flashSize, psramSize];
    let mem = (size: number) => new Mem(size);
    if (useWasm) {
      const arena = new Arena(sizes);
      this.arena = arena;
      mem = (size) => arena.alloc(size, (at) => new Mem(size, at));
    }
    [this.rom, this.l2mem, this.tcm, this.lpram, this.flash, this.psram] = sizes.map(mem);
    this.flash.u8.fill(0xff);
    const bus = this.bus;
    // Time-read state, where wasm blocks latch the systimer themselves (else a buffer of its own).
    const tb = this.arena ? this.arena.buf : new ArrayBuffer(TIMER.END);
    const f64 = (at: number, n: number) => new Float64Array(tb, at, n);
    this.unitBase = f64(TIMER.UNIT, 2);
    this.lastRead = f64(TIMER.LAST, 2);
    this.timerNow = f64(TIMER.NOW, 1);
    this.timerSpeed = f64(TIMER.SPEED, 1);
    f64(TIMER.DIV, 1)[0] = SYSTIMER_DIV;
    f64(TIMER.GAP, 1)[0] = SPIN_GAP;
    this.timerCtx = new Int32Array(tb, 0, TIMER.END >> 2);
    this.spinRepeats = new Int32Array(tb, TIMER.REPEATS, 2);
    this.parkLen = new Int32Array(tb, TIMER.PARK, 2);
    const nsig = SPIN_REGS.length + 1;
    this.spinSig = [0, 1].map((k) => new Int32Array(tb, TIMER.SIG + k * nsig * 4, nsig));
    let host: HartHost;
    if (this.arena) {
      const arena = this.arena;
      bus.attach(arena.i32, PT, WPT, WATCH);
      const wjit = new WasmJit(arena, bus);
      this.jit = wjit;
      host = { bus, wjit, regs: (k) => arena.regs(k), onCycleWait: (h, n) => this.cycleWait(h, n) };
    } else {
      this.jit = new RvJit();
      host = { bus, jit: Esp32P4.jit ? this.jit : undefined, onCycleWait: (h, n) => this.cycleWait(h, n) };
    }
    bus.onCodeWrite = (m, off) => this.jit.invalidate(m, off);
    bus.onRemap = () => this.jit.flush();
    this.harts = [new Hart(0, host), new Hart(1, host)];
    this.harts[1].halted = true;

    // Internal memories, each at its cached address and its non-cacheable alias (+0x40000000).
    for (const off of [0, 0x40000000]) {
      bus.map(0x4fc00000 + off, 0x20000, this.rom, 0, true);
      bus.map(0x4ff00000 + off, 0xc0000, this.l2mem);
    }
    bus.map(0x30100000, 0x10000, this.tcm);
    bus.map(0x50100000, 0x10000, this.lpram); // LP ROM (unused) + LP RAM at 0x50108000
    bus.onUnmapped = (a, w, v) => this.onUnmapped(a, w, v, this.harts[this.cur].pc);
    bus.onStore = (a) => {
      // A store breaks the other core's LR reservation on that word.
      const o = this.harts[this.cur ^ 1];
      if (o.resv === (a & ~3)) o.resv = -1;
      bus.watch = this.harts[0].resv !== -1 || this.harts[1].resv !== -1;
    };

    // CLIC: one per core at the same address.
    // (I/O handlers see the offset within a 4 KB page, so each page adds its own base.)
    for (const pg of [0, 0x1000])
      bus.mapIo(0x20800000 + pg, 0x1000, {
        read: (off) => this.harts[this.cur].clic.read(pg + off),
        write: (off, v, size) => this.harts[this.cur].clic.write(pg + off, v, size),
      });

    // Every peripheral block starts as plain register storage.
    for (let a = 0x50000000; a < 0x50100000; a += 0x1000) this.block(a);
    for (let a = 0x50110000; a < 0x50140000; a += 0x1000) this.block(a);
    for (let a = 0x3ff00000; a < 0x3ff20000; a += 0x1000) this.block(a);

    this.initMmu();
    this.initIntMatrix();
    this.initSystimer();
    if (this.jit instanceof WasmJit) {
      const st = this.block(BASE.SYSTIMER);
      this.jit.mirror(BASE.SYSTIMER, (r, hooks) => st.place(r, hooks));
    }
    this.initUart();
    for (const [k, base] of [BASE.I2C0, BASE.I2C1].entries())
      this.i2c.push(
        new I2cController(
          this.block(base),
          (on) => this.irq(SRC.I2C0 + k, on),
          () => this.time(),
          (dt, fn) => this.schedule(this.time() + dt, fn),
        ),
      );
    this.gpio = new Gpio(this.block(BASE.GPIO));
    this.gdma = new Gdma(this.block(BASE.AXI_DMA), bus, (k, out, on) =>
      this.irq((out ? SRC.AXI_DMA_OUT_CH0 : SRC.AXI_DMA_IN_CH0) + k, on),
    );
    for (const [k, base] of [BASE.SPI2, BASE.SPI3].entries())
      this.spi.push(
        new GpSpi(
          this.block(base),
          this.gdma,
          k ? DMA_PERI.SPI3 : DMA_PERI.SPI2,
          (on) => this.irq(SRC.SPI2 + k, on),
          () => this.time(),
          (dt, fn) => this.schedule(this.time() + dt, fn),
        ),
      );
    this.ahbDma = new Gdma(
      this.block(BASE.AHB_DMA),
      bus,
      (k, out, on) => this.irq((out ? SRC.AHB_DMA_OUT_CH0 : SRC.AHB_DMA_IN_CH0) + k, on),
      AHB_LAYOUT,
    );
    this.i2s0 = new I2s(this.block(BASE.I2S0), this.ahbDma, DMA_PERI.I2S0, CPU_HZ, (dt, fn) =>
      this.schedule(this.time() + dt, fn),
    );
    new Sha(this.block(BASE.SHA), (max) => this.gdma.txPull(DMA_PERI.SHA, max));
    this.initUsbSerialJtag();
    this.initSystem();
    const lpSys = this.block(BASE.LP_SYS);
    lpSys.onWrite(0x8, (v) => {
      lpSys.set(0x8, v & ~0x6);
      if (v & 2) this.onReset();
    });
    // LP_AON_CLKRST HPCPU_RESET_CTRL0: HP core 0 (bit 13) / core 1 (bit 29) software reset. esp_restart()
    // resets core 1, then core 0; the core-0 reset reruns the ROM and bootloader like a system reset.
    const lpClk = this.block(BASE.LP_CLKRST);
    lpClk.onWrite(0x14, (v) => {
      lpClk.set(0x14, v & ~((1 << 13) | (1 << 29)));
      if (v & (1 << 13)) this.onReset();
    });
    this.initResetHandshakes();
    this.spiFlash.onWrite = () => {
      this.jit.flush(); // code runs from flash through the MMU
      this.onFlashWrite();
    };
  }

  /** The register block at `base` (4 KB aligned), created on first use. */
  block(base: number): Regs {
    let r = this.blocks.get(base);
    if (!r) {
      r = new Regs(base.toString(16), base);
      this.blocks.set(base, r);
      this.bus.mapIo(base, 0x1000, r);
    }
    return r;
  }

  /** Loads a ROM blob made by scripts/mkrom.ts. */
  loadRom(blob: Uint8Array) {
    const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    for (let o = 0; o + 8 <= blob.length; ) {
      const addr = dv.getUint32(o, true);
      const len = dv.getUint32(o + 4, true);
      o += 8;
      if (addr >= 0x4fc00000 && addr < 0x4fc20000) this.rom.u8.set(blob.subarray(o, o + len), addr - 0x4fc00000);
      else for (let i = 0; i < len; i++) this.bus.write8(addr + i, blob[o + i]);
      o += len;
    }
  }

  /** Writes `image` into flash at `offset`. */
  loadFlash(image: Uint8Array, offset = 0) {
    this.flash.u8.set(image.subarray(0, this.flash.size - offset), offset);
  }

  /**
   * Does what the second-stage bootloader does for the app at flash `offset`: maps its flash
   * segments through the MMU, copies RAM segments, and starts core 0 at the entry point.
   */
  bootApp(offset = 0x10000): number {
    const f = this.flash.u8;
    if (f[offset] !== 0xe9) throw new Error(`no app image at flash 0x${offset.toString(16)}`);
    const dv = new DataView(f.buffer, f.byteOffset, f.byteLength);
    const n = f[offset + 1];
    const entry = dv.getUint32(offset + 4, true);
    let o = offset + 24;
    for (let i = 0; i < n; i++) {
      const addr = dv.getUint32(o, true);
      const len = dv.getUint32(o + 4, true);
      o += 8;
      if (addr >= 0x40000000 && addr < 0x4c000000) {
        // Map the pages covering the segment: vaddr and flash address agree modulo 64 KB.
        const first = (addr & ~0xffff) >>> 0;
        const pa = (o - (addr - first)) >>> 0;
        for (let va = first; va < addr + len; va += 0x10000) {
          this.writeFlashMmu(((va - 0x40000000) >>> 16) & 1023, ((pa + (va - first)) >>> 16) | (1 << 12));
        }
      } else {
        for (let k = 0; k < len; k++) this.bus.write8(addr + k, f[o + k]);
      }
      o += len;
    }
    // What the ROM and bootloader leave in the LP_SYS store registers (esp32p4/rom/rtc.h).
    const lp = this.block(BASE.LP_SYS);
    lp.set(0x30, Math.round((1e6 / 136e3) * (1 << 19))); // STORE1: RTC_SLOW_CLK_CAL (Q19 us)
    lp.set(0x3c, 40 | (40 << 16)); // STORE4: XTAL MHz, stored twice
    lp.set(0x40, ((40e6 >> 12) & 0xffff) * 0x10001); // STORE5: APB Hz >> 12, stored twice
    lp.set(0x44, 1); // STORE6: reset cause = power-on
    this.bus.write32(0x4ffbff90, 40); // ROM s_ticks_per_us (XTAL until the app raises the clock)
    // g_rom_flashchip.chip_size, which the bootloader sets from its image header: IDF caps the
    // detected flash size to it, and the ROM's default (2 MB) puts later partitions out of range.
    const legacy = this.bus.read32(0x4ffbffe8) >>> 0; // rom_spiflash_legacy_data
    if (legacy) this.bus.write32(legacy + 4, this.flash.size);
    const h = this.harts[0];
    h.reset(entry);
    h.x[2] = 0x4ffbcfc0; // the ROM's (and bootloader's) stack
    return entry;
  }

  // --- MMU ---------------------------------------------------------------------------------

  private writeFlashMmu(i: number, v: number) {
    this.flashMmu[i] = v;
    const va = 0x40000000 + i * 0x10000;
    for (const alias of [0, 0x40000000]) {
      if (v & (1 << 12)) {
        const pa = ((v & 0x7ff) * 0x10000) % this.flash.size;
        this.bus.map(va + alias, 0x10000, this.flash, pa, true);
      } else if (v & (1 << 11) && v & (1 << 10)) {
        this.bus.map(va + alias, 0x10000, this.psram, ((v & 0x3ff) * 0x10000) % this.psram.size);
      } else this.bus.unmap(va + alias);
    }
  }

  private writePsramMmu(i: number, v: number) {
    this.psramMmu[i] = v;
    const va = 0x48000000 + i * 0x10000;
    for (const alias of [0, 0x40000000]) {
      if (v & (1 << 11)) this.bus.map(va + alias, 0x10000, this.psram, ((v & 0x3ff) * 0x10000) % this.psram.size);
      else this.bus.unmap(va + alias);
    }
  }

  private initMmu() {
    const c = this.block(BASE.FLASH_SPI0);
    c.onWrite(0x37c, (v) => this.writeFlashMmu(c.get(0x380) & 1023, v));
    c.onRead(0x37c, () => this.flashMmu[c.get(0x380) & 1023]);
    const s = this.block(BASE.PSRAM_MSPI0);
    s.onWrite(0x37c, (v) => this.writePsramMmu(s.get(0x380) & 1023, v));
    s.onRead(0x37c, () => this.psramMmu[s.get(0x380) & 1023]);
  }

  // --- Interrupts --------------------------------------------------------------------------

  /** Sets the level of interrupt source `src`. */
  irq(src: number, on: boolean) {
    const v = on ? 1 : 0;
    if (this.srcLevel[src] === v) return;
    this.srcLevel[src] = v;
    for (let core = 0; core < 2; core++) {
      const line = this.mapOf(core, src);
      if (line >= 0) this.updateLine(core, line);
    }
  }

  private mapOffset(src: number) {
    return src < 128 ? src * 4 : 0x214 + (src - 133) * 4;
  }

  /** The CLIC line (16-47: the intmatrix value is the line itself) source `src` is routed to on `core`, or -1. */
  private mapOf(core: number, src: number): number {
    // Core 1's map registers follow core 0's, 0x800 on, in the same block.
    const v = this.block(BASE.INTMTX).get(this.mapOffset(src) + core * 0x800) & 0x3f;
    return v >= 16 && v < CLIC_LINES ? v : -1;
  }

  private updateLine(core: number, line: number) {
    let on = false;
    for (let s = 0; s < SRC.MAX && !on; s++) if (this.srcLevel[s] && this.mapOf(core, s) === line) on = true;
    this.harts[core].clic.setLine(line, on);
  }

  private initIntMatrix() {
    const r = this.block(BASE.INTMTX);
    for (let core = 0; core < 2; core++) {
      for (let s = 0; s < SRC.MAX; s++) {
        if (s >= 128 && s < 133) continue;
        const off = this.mapOffset(s) + core * 0x800;
        r.onWrite(off, (v, old) => {
          if ((old & 0x3f) >= 16) this.updateLine(core, old & 0x3f);
          if ((v & 0x3f) >= 16) this.updateLine(core, v & 0x3f);
        });
      }
      // INTR_STATUS_REG_0..4: which sources are active.
      for (let k = 0; k < 5; k++) {
        const off = (k < 4 ? 0x200 + k * 4 : 0x220) + core * 0x800;
        r.onRead(off, () => {
          let v = 0;
          for (let b = 0; b < 32; b++) if (this.srcLevel[k * 32 + b]) v |= 1 << b;
          return v;
        });
      }
    }
  }

  // --- Timers ------------------------------------------------------------------------------

  /** Runs `fn` when `now` reaches `at` (CPU cycles). */
  schedule(at: number, fn: () => void): Timer {
    if (this.solo !== null && at < this.soloEnd) this.endSolo();
    const t = { at, fn };
    let i = this.timers.length;
    while (i > 0 && this.timers[i - 1].at > at) i--;
    this.timers.splice(i, 0, t);
    return t;
  }

  cancel(t: Timer | null) {
    if (!t) return;
    const i = this.timers.indexOf(t);
    if (i >= 0) this.timers.splice(i, 1);
  }

  private systimerTimers: (Timer | null)[] = [null, null, null];
  /** Systimer unit offsets, and the time context below, in the arena (see wjit TIMER). */
  private unitBase!: Float64Array;
  private timerCtx!: Int32Array;
  private timerNow!: Float64Array;
  private timerSpeed!: Float64Array;

  /** The current cycle: within a solo slice, as far as the running core has got. */
  time(): number {
    if (this.solo === null) return this.now;
    const k = this.solo.icount;
    return this.now + (this.speed >= 1 ? k : Math.floor(k / this.speed));
  }

  /**
   * Tells wasm blocks what time() is while the current core runs (see wjit TIMER): now, plus the
   * core's instructions (scaled by speed) in a solo slice.
   */
  private timeContext() {
    const t = this.timerCtx;
    this.timerNow[0] = this.now;
    this.timerSpeed[0] = this.speed >= 1 ? 1 : this.speed;
    t[TIMER.CUR >> 2] = this.cur;
    t[TIMER.MODE >> 2] = this.solo === null ? 1 : 2;
  }

  /** Systimer unit value (16 MHz ticks). */
  systimerValue(unit: number): number {
    return Math.floor(this.time() / SYSTIMER_DIV) + this.unitBase[unit];
  }

  /** Per core: callee-saved state at its last systimer snapshot, and how often it repeated. */
  private spinSig!: Int32Array[];
  private spinRepeats!: Int32Array;
  /** Where each core was (now + instructions into its run) at its last time read. */
  private lastRead!: Float64Array;
  /** Per core: parked (treated as idle) until this cycle, unless an interrupt arrives. */
  private parkUntil = [0, 0];
  private parkLen!: Int32Array;
  /** Time-poll loops fast-forwarded (diagnostics). */
  spinYields = 0;

  /**
   * A core that keeps reading the time with its callee-saved registers (sp, s0-s11, ra, pc)
   * unchanged, and little work between reads (SPIN_GAP), is in a loop doing nothing but waiting
   * for the clock, like emu8's 6502 pacer `while (micros() < target)`. Emulating each pass costs
   * ~100 instructions of host work for no effect, so after SPIN_PASSES passes the core is parked
   * (see PARK_MIN): simulated time moves on as if it had spun, and run() skips it meanwhile.
   */
  private noteTimeRead() {
    const c = this.cur;
    const h = this.harts[c];
    const at = this.now + h.icount;
    const w = this.jit;
    // In the wasm JIT the read is the slow path of a store (UNITn_OP), which wrote back these
    // registers and its pc; h.pc is stale.
    const pc = w instanceof WasmJit && w.running ? h.x[X_PC] : h.pc;
    const sig = this.spinSig[c];
    let same = sig[0] === pc && at - this.lastRead[c] <= SPIN_GAP;
    this.lastRead[c] = at;
    sig[0] = pc;
    for (let i = 0; i < SPIN_REGS.length; i++) {
      const v = h.x[SPIN_REGS[i]];
      if (sig[i + 1] !== v) {
        same = false;
        sig[i + 1] = v;
      }
    }
    if (!same) {
      this.spinRepeats[c] = 0;
      this.parkLen[c] = 0;
      return;
    }
    if (++this.spinRepeats[c] >= Esp32P4.spinPasses) {
      this.spinRepeats[c] = 0;
      this.spinYields++;
      const len = this.parkLen[c] ? Math.min(this.parkLen[c] * 2, Esp32P4.parkMax) : Esp32P4.parkMin;
      this.parkLen[c] = len;
      this.parkUntil[c] = this.time() + len;
      h.requestYield();
    }
  }

  /** A core fast-forwarded through `cycles` cycles of an mcycle delay loop: park it that long. */
  private cycleWait(h: Hart, cycles: number) {
    const c = this.harts.indexOf(h);
    const len = this.speed >= 1 ? cycles : Math.floor(cycles / this.speed);
    this.parkUntil[c] = Math.max(this.parkUntil[c], this.time() + len);
    h.requestYield();
  }

  private initSystimer() {
    const r = this.block(BASE.SYSTIMER);
    r.set(0x0, 0x46000000); // CLK_EN, UNIT0_WORK_EN, UNIT0_CORE0/1_STALL_EN (reset value)
    for (let u = 0; u < 2; u++) {
      const op = 0x4 + u * 4;
      r.onWrite(op, (v) => {
        if (v & (1 << 30)) {
          this.noteTimeRead();
          const val = this.systimerValue(u);
          r.set(0x40 + u * 8, Math.floor(val / 4294967296) & 0xfffff);
          r.set(0x44 + u * 8, val >>> 0);
          r.set(op, (v & ~(1 << 30)) | (1 << 29));
        }
      });
      // UNITn_LOAD: set the counter to LOAD_HI:LO.
      r.onWrite(0x5c + u * 4, (v) => {
        if (v & 1) {
          const want = (r.get(0xc + u * 8) & 0xfffff) * 4294967296 + r.get(0x10 + u * 8);
          this.unitBase[u] = want - Math.floor(this.time() / SYSTIMER_DIV);
        }
      });
    }
    const arm = (k: number) => {
      this.cancel(this.systimerTimers[k]);
      this.systimerTimers[k] = null;
      if (!(r.get(0) & (1 << (24 - k)))) return;
      const conf = r.get(0x34 + k * 4);
      const unit = conf >>> 31;
      const target = r.get(0x74 + k * 8 + 4) * 4294967296 + r.get(0x74 + k * 8);
      const now = this.systimerValue(unit);
      const due = Math.max(target, now);
      const at = Math.max(this.time(), Math.ceil((due - this.unitBase[unit]) * SYSTIMER_DIV));
      this.systimerTimers[k] = this.schedule(at, () => {
        this.systimerTimers[k] = null;
        r.set(0x68, r.get(0x68) | (1 << k));
        updInt();
        if (conf & (1 << 30)) {
          // Period mode: the next target is one period on.
          const p = conf & 0x3ffffff;
          const next = this.systimerValue(unit) + (p || 1);
          r.set(0x74 + k * 8, next >>> 0);
          r.set(0x78 + k * 8, Math.floor(next / 4294967296));
          arm(k);
        }
      });
    };
    const updInt = () => {
      const st = r.get(0x68) & r.get(0x64);
      for (let k = 0; k < 3; k++) this.irq(SRC.SYSTIMER_TARGET0 + k, !!(st & (1 << k)));
    };
    r.onRead(0x70, () => r.get(0x68) & r.get(0x64));
    r.onWrite(0x64, () => updInt());
    r.onWrite(0x6c, (v) => {
      r.set(0x68, r.get(0x68) & ~v);
      r.set(0x6c, 0); // write-only: reads 0 (the ISR does INT_CLR |= bit)
      updInt();
    });
    r.onWrite(0x68, () => updInt());
    for (let k = 0; k < 3; k++) {
      // COMPn_LOAD: latch TARGETn (or now + period) into the comparator.
      r.onWrite(0x50 + k * 4, (v) => {
        if (!(v & 1)) return;
        const conf = r.get(0x34 + k * 4);
        let t: number;
        if (conf & (1 << 30)) t = this.systimerValue(conf >>> 31) + (conf & 0x3ffffff);
        else t = (r.get(0x1c + k * 8) & 0xfffff) * 4294967296 + r.get(0x20 + k * 8);
        r.set(0x74 + k * 8, t >>> 0);
        r.set(0x78 + k * 8, Math.floor(t / 4294967296));
        arm(k);
      });
    }
    r.onWrite(0, () => {
      for (let k = 0; k < 3; k++) arm(k);
    });
  }

  // --- UART0 / USB-serial-JTAG -------------------------------------------------------------

  private initUart() {
    const r = this.block(BASE.UART0);
    r.onWrite(0x0, (v) => this.onUartByte(v & 0xff));
    r.onRead(0x0, () => {
      const b = this.uartRx.shift() ?? 0;
      updInt();
      return b;
    });
    r.onRead(0x1c, () => Math.min(this.uartRx.length, 255)); // STATUS: RX count, TX FIFO empty
    // INT_RAW: TX FIFO empty and TX done always; RX FIFO full (threshold) while bytes wait.
    const raw = () => (1 << 1) | (1 << 14) | (this.uartRx.length ? 1 : 0) | (r.get(0x4) & ~0x4003);
    r.onRead(0x4, raw);
    r.onRead(0x8, () => raw() & r.get(0xc));
    const updInt = () => this.irq(SRC.UART0, (raw() & r.get(0xc)) !== 0);
    r.onWrite(0xc, () => updInt());
    r.onWrite(0x10, (v) => {
      r.set(0x4, r.get(0x4) & ~v);
      r.set(0x10, 0); // INT_CLR is write-only
      updInt();
    });
    // REG_UPDATE (0x98 bit 0) self-clears.
    r.onWrite(0x98, (v) => r.set(0x98, v & ~1));
    this.uartUpdInt = updInt;
  }

  private uartUpdInt: () => void = () => {};

  /** Queues bytes on UART0 RX. */
  uartSend(bytes: Iterable<number>) {
    for (const b of bytes) this.uartRx.push(b & 0xff);
    this.uartUpdInt();
  }

  private initUsbSerialJtag() {
    const r = this.block(BASE.USB_SERIAL_JTAG);
    r.onWrite(0x0, (v) => this.onUsbSerialByte(v & 0xff));
    r.onRead(0x4, () => 1 << 1); // EP1_CONF: IN endpoint has room
    r.onWrite(0x4, () => {});
  }

  // --- System / clocks ---------------------------------------------------------------------

  /**
   * esp_restart() (IDF esp_system_reset_modules_on_exit) waits for every DMA engine whose clock is
   * on to be idle before it resets the chip. DMA here finishes instantly, so they always are.
   * Without these the restart spins forever and the chip never resets.
   */
  private initResetHandshakes() {
    // AXI-GDMA IN/OUT_RESET_AVAIL_CHn (bit 0).
    const axi = this.block(BASE.AXI_DMA);
    for (let k = 0; k < 3; k++) {
      axi.onRead(0x28c + k * 4, () => 1);
      axi.onRead(0x298 + k * 4, () => 1);
    }
    // 2D-DMA: OUT channels' reset-avail (bit 24 at +0x24) and IN channels' (bit 23 at 0x524 + n*0x100).
    const d2 = this.block(BASE.DMA2D);
    for (let k = 0; k < 4; k++) d2.onRead(0x24 + k * 0x100, () => d2.get(0x24 + k * 0x100) | (1 << 24));
    for (let k = 0; k < 3; k++) d2.onRead(0x524 + k * 0x100, () => d2.get(0x524 + k * 0x100) | (1 << 23));
    // DW-GDMA CH_SUSP/abort-style request bits (CHn | CHn write-enable) complete at once.
    const dw = this.block(BASE.GDMA);
    dw.onWrite(0x1c, (v) => dw.set(0x1c, v & ~0x0f0f));
  }

  private initSystem() {
    // Cross-core interrupts: HP_SYSTEM_CPU_INT_FROM_CPU_n.
    const hs = this.block(BASE.HP_SYS);
    for (let k = 0; k < 4; k++) hs.onWrite(0x10 + k * 4, (v) => this.irq(SRC.FROM_CPU0 + k, (v & 1) !== 0));
    // Core 1 is held in reset (HP_SYS_CLKRST HP_RST_EN0 bit 8) until the app releases it; it then
    // runs the ROM, which waits for the boot address in LP_SYS 0x164 and jumps to it.
    const ck = this.block(BASE.HP_SYS_CLKRST);
    ck.set(0xc0, ck.get(0xc0) | (1 << 8));
    ck.onWrite(0xc0, (v, old) => {
      const h = this.harts[1];
      if (old & (1 << 8) && !(v & (1 << 8))) {
        h.reset(0x4fc00b10);
        h.halted = false;
        this.endSolo();
      } else if (v & (1 << 8)) h.halted = true;
    });
    ck.onRead(0xbc, () => ck.get(0xbc) | 0x155); // every PLL calibration has ended
    ck.onWrite(0x4, (v) => ck.set(0x4, v & ~(1 << 4))); // SOC_CLK_DIV_UPDATE self-clears
    // Flash clock as the 2nd-stage bootloader leaves it: SPLL (480 MHz) / 4 = 120 MHz.
    ck.set(0x30, (ck.get(0x30) & ~0xff3) | 1 | (1 << 2) | (1 << 3) | (3 << 4));
    this.initCache();
    for (const base of [BASE.TIMG0, BASE.TIMG1]) this.initTimg(base);
    this.spiFlash = new SpiFlash(this.flash, this.block(BASE.FLASH_SPI1));
    this.psramChip = new HexPsram(this.psram, this.block(BASE.PSRAM_MSPI1));
  }

  spiFlash!: SpiFlash;
  psramChip!: HexPsram;

  /**
   * Timer group: the slow-clock calibration finishes at once, reporting a 136 kHz RC_SLOW against the
   * 40 MHz XTAL. The 54-bit timer T0 counts XTAL / divider from when it's enabled.
   */
  private initTimg(base: number) {
    const r = this.block(base);
    r.onWrite(0x68, (v) => {
      if (!(v & (1 << 31))) {
        r.set(0x68, v & ~(1 << 15));
        return;
      }
      const cycles = (v >>> 16) & 0x7fff;
      const xtalPerSlow = 40e6 / 136e3;
      r.set(0x6c, (Math.round(cycles * xtalPerSlow) << 7) | 1);
      r.set(0x68, v | (1 << 15));
    });
    // T0: CONFIG 0x0 (EN bit 31, DIVIDER 28:13), LO/HI 0x4/0x8, UPDATE 0xc, LOADLO/HI 0x18/0x1c, LOAD 0x20.
    let base0 = 0; // counter value at `since`
    let since = 0;
    const rate = () => {
      const c = r.get(0x0);
      if (!(c & (1 << 31))) return 0;
      const div = (c >>> 13) & 0xffff || 65536;
      return 40e6 / Math.max(2, div) / CPU_HZ; // ticks per CPU cycle
    };
    const value = () => base0 + (this.time() - since) * rate();
    r.onWrite(0x0, (_v, old) => {
      // Re-base the count whenever its rate may change.
      const c = r.get(0x0);
      r.set(0x0, old);
      base0 = value();
      since = this.time();
      r.set(0x0, c);
    });
    r.onWrite(0xc, () => {
      const v = Math.floor(value());
      r.set(0x4, v % 4294967296);
      r.set(0x8, Math.floor(v / 4294967296) & 0x3fffff);
      r.set(0xc, 0);
    });
    r.onWrite(0x20, () => {
      base0 = r.get(0x18) + (r.get(0x1c) & 0x3fffff) * 4294967296;
      since = this.time();
    });
  }

  /** Cache controller: there is no cache, so every sync/lock/preload/autoload/freeze is done at once. */
  private initCache() {
    const c = this.block(0x3ff10000);
    const done: [number, number][] = [
      [0x88, 1 << 2], // lock
      [0x98, 1 << 4], // sync
    ];
    // Preload / autoload CTRL: DONE is bit 1.
    for (const o of [0xa8, 0xb4, 0xc0, 0xcc, 0xd8, 0xe4, 0xf8, 0x10c, 0x120, 0x134, 0x2a8, 0x2b4]) done.push([o, 1 << 1]);
    for (const [o, bits] of done) c.onRead(o, () => c.get(o) | bits);
    // Freeze: each DONE bit (enable bit + 2) follows its enable.
    const frozen = (o: number, ens: number[]) =>
      c.onRead(o, () => {
        let v = c.get(o);
        for (const e of ens) v = (v & ~(1 << (e + 2))) | ((v >>> e) & 1) << (e + 2);
        return v;
      });
    frozen(0x2c, [0, 4, 8, 12, 16]);
    frozen(0x28c, [20]);
  }

  // --- Running -----------------------------------------------------------------------------

  /** Instructions a core runs before the other gets a turn. */
  static quantum = 1000;
  /**
   * Instructions a core runs in one go while the other sleeps. Its clock moves on within the slice
   * (time() counts its instructions), and the slice ends early when the sleeper may wake (an
   * interrupt it would take, or its release from reset) or a timer is set to fall due inside it.
   */
  static soloQuantum = 20000;
  /** Compile hot code (off: interpret everything, for debugging the compiler). */
  static jit = true;
  /** Compile to WebAssembly rather than JS (read when an Esp32P4 is made). */
  static wasm = true;
  /** Identical time reads in a row before a core counts as waiting on the clock (Infinity: off). */
  static spinPasses = SPIN_PASSES;
  /** First and longest park (cycles) of a core waiting on the clock. */
  static parkMin = PARK_MIN;
  static parkMax = PARK_MAX;

  /** Runs both cores for `cycles` CPU cycles (or until stop()). */
  run(cycles: number) {
    const end = this.now + cycles;
    const [h0, h1] = this.harts;
    while (this.now < end) {
      const nextT = this.timers.length ? this.timers[0].at : Infinity;
      if (nextT <= this.now) {
        const t = this.timers.shift()!;
        t.fn();
        continue;
      }
      const park = this.parkUntil;
      const idle0 = h0.halted || ((h0.waiting || park[0] > this.now) && !h0.irqPending());
      const idle1 = h1.halted || ((h1.waiting || park[1] > this.now) && !h1.irqPending());
      if (idle0 && idle1) {
        // Both cores sleep: skip to the next timer event or the end of a park.
        let wake = nextT;
        if (!h0.halted && !h0.waiting) wake = Math.min(wake, park[0]);
        if (!h1.halted && !h1.waiting) wake = Math.min(wake, park[1]);
        this.now = Math.min(end, wake);
        continue;
      }
      if (idle0 !== idle1 && Esp32P4.soloQuantum > Esp32P4.quantum) {
        this.runSolo(idle0 ? 1 : 0, end, nextT);
        continue;
      }
      const q = Math.max(1, Math.min(Esp32P4.quantum, end - this.now, nextT - this.now));
      const n = this.speed >= 1 ? q : Math.max(1, Math.round(q * this.speed));
      if (!idle0) {
        this.cur = 0;
        this.timeContext();
        h0.run(n);
      }
      if (!idle1) {
        this.cur = 1;
        this.timeContext();
        h1.run(n);
      }
      this.cur = 0;
      this.now += q;
    }
  }

  /** The core running solo while the other sleeps, if one is (see endSolo()). */
  private solo: Hart | null = null;
  /** Where the solo slice would end. */
  private soloEnd = 0;
  private soloEnded = false;

  /** Ends a solo slice early: the sleeping core may wake, or a timer falls due within it. */
  private endSolo() {
    if (this.solo === null || this.soloEnded) return;
    this.soloEnded = true;
    this.solo.requestYield();
  }

  /** Runs core `c` alone for up to soloQuantum cycles, until the other core may wake. */
  private runSolo(c: number, end: number, nextT: number) {
    const h = this.harts[c];
    const o = this.harts[c ^ 1];
    let q = Math.min(Esp32P4.soloQuantum, end - this.now, nextT - this.now);
    if (!o.halted && !o.waiting) q = Math.min(q, this.parkUntil[c ^ 1] - this.now);
    q = Math.max(1, q);
    const n = this.speed >= 1 ? q : Math.max(1, Math.round(q * this.speed));
    this.solo = h;
    this.soloEnd = this.now + q;
    this.soloEnded = false;
    o.clic.onChange = () => {
      if (!o.halted && o.irqPending()) this.endSolo();
    };
    this.cur = c;
    h.icount = 0;
    this.timeContext();
    const ran = h.run(n);
    o.clic.onChange = null;
    this.solo = null;
    this.cur = 0;
    if (ran < n) {
      // Stopped early (the sleeper woke, WFI, or a park): time moves only as far as the core got,
      // or to the end of its park, so nothing else starts late.
      const got = this.speed >= 1 ? ran : Math.round(ran / this.speed);
      q = Math.max(1, Math.min(q, Math.max(got, this.parkUntil[c] - this.now)));
    }
    this.now += q;
  }
}
