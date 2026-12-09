/**
 * The PicoCalc v2.0 mainboard with a core module plugged in.
 *
 * Pin map (Pico GPIO numbers, from clockworkpi/PicoCalc schematics and example code):
 *   LCD  ST7365P   SPI1  SCK 10, MOSI 11, MISO 12, CS 13, DC 14, RST 15
 *   South bridge   I2C1  SDA 6, SCL 7, address 0x1F
 *   Audio          PWM5  GP26 (L, A), GP27 (R, B)
 *   PSRAM          PIO1  CS 20, SCK 21, MOSI 2, MISO 3
 *   SD card        SPI0  SCK 18, MOSI 19, MISO 16, CS 17
 *   UART0          GP0 / GP1, 115200
 *   LED            GP25 (on the Pico itself)
 */
import { KeyEventQueue } from './devices/key-queue.js';
import {
  bootromB1,
  type CortexM0Core,
  ConsoleLogger,
  GPIOPinState,
  LogLevel,
  I2CMode,
  M0Jit,
  M33Jit,
  type PIOStateMachineHLE,
  RP2040,
  RP2350,
  type RPPIO,
  SimulationClock,
} from '@picocalc/rp-core';
import { PioSpiOut } from './devices/pio-spi-out.js';
import { PsramSpi } from './devices/psram-spi.js';
import { PwmAudio } from './devices/pwm-audio.js';
import { SouthBridge, SOUTHBRIDGE_ADDR } from './devices/southbridge.js';
import { ST7365P } from './devices/st7365p.js';
import { writeFirmware } from './firmware.js';
import { getModule, type ModuleId, type ModuleSpec } from './modules.js';

export const PIN = {
  LCD_SCK: 10,
  LCD_MOSI: 11,
  LCD_MISO: 12,
  LCD_CS: 13,
  LCD_DC: 14,
  LCD_RST: 15,
  KBD_SDA: 6,
  KBD_SCL: 7,
  AUDIO_L: 26,
  AUDIO_R: 27,
  PSRAM_CS: 20,
  PSRAM_SCK: 21,
  PSRAM_MOSI: 2,
  PSRAM_MISO: 3,
  SD_SCK: 18,
  SD_MOSI: 19,
  SD_MISO: 16,
  SD_CS: 17,
  /** Card detect switch: pulled low while a card is in the slot. */
  SD_DET: 22,
  LED: 25,
} as const;

/** Something on SPI0 (the SD card slot). */
export interface SpiDevice {
  /** One byte exchanged while selected. */
  transfer(value: number): number;
  /** CS changed. */
  select(selected: boolean): void;
}

export interface PicoCalcOptions {
  module?: ModuleId;
  /**
   * Emulated CPU clock, used to convert executed cycles to simulated time. Default: 133 MHz
   * (RP2040) or 150 MHz (RP2350) at power-on, then whatever clk_sys the firmware sets up.
   * Given explicitly, the rate stays fixed.
   */
  cpuHz?: number;
  /** Compile hot code to JavaScript (default true). */
  jit?: boolean;
}

export class PicoCalc {
  /** Run quantum (cycles) while both cores are busy: how often they interleave. */
  static dualQuantum = 512;
  /**
   * Most cycles one core runs at a time while the other sleeps (it still stops at the next timer
   * event). Larger slices mean fewer dispatcher round trips: about 5% faster on pico-386.
   */
  static loneQuantum = 4096;

  readonly module: ModuleSpec;
  readonly clock = new SimulationClock();
  readonly mcu: RP2040;
  /** The RP2040 JIT, when enabled. */
  readonly jit: M0Jit | null = null;
  readonly lcd = new ST7365P();
  readonly southBridge: SouthBridge;
  readonly psram: PsramSpi;
  readonly audio: PwmAudio;
  private card: SpiDevice | null = null;

  /** The card in the SD slot. Inserting or removing it also flips the card-detect pin (GP22). */
  get sdCard() {
    return this.card;
  }
  set sdCard(card: SpiDevice | null) {
    this.card = card;
    this.mcu.gpio[PIN.SD_DET].setInputValue(!card);
  }

  cpuHz: number;
  /** Simulated nanoseconds per CPU cycle: 1e9 / cpuHz, stretched by `timeScale`. */
  private cycleNanos: number;
  private scale = 1;

  /** Bytes the firmware wrote to UART0. */
  onUartByte?: (byte: number) => void;
  onLed?: (on: boolean) => void;
  onBacklight?: (lcd: number, keyboard: number) => void;
  onPowerOff?: () => void;

  ledOn = false;
  poweredOn = true;
  private pendingRestart = false;
  private firmware: Uint8Array | null = null;

  constructor(options: PicoCalcOptions = {}) {
    this.module = getModule(options.module ?? 'pico');
    const { chip } = this.module;
    if (chip !== 'rp2040' && chip !== 'rp2350a' && chip !== 'rp2350b') {
      throw new Error(`${this.module.name}: ${chip} cores are not emulated yet`);
    }
    this.cpuHz = options.cpuHz ?? (chip === 'rp2040' ? 133_000_000 : 150_000_000);
    this.cycleNanos = 1e9 / this.cpuHz;

    if (chip === 'rp2040') {
      this.mcu = new RP2040(this.clock);
      this.mcu.loadBootrom(bootromB1);
      if (options.jit ?? true) this.jit = new M0Jit(this.mcu);
    } else {
      // The RP2350 boots through its high-level boot ROM (IMAGE_DEF scan, core 1 launch, ROM API).
      const rp2350 = new RP2350(this.clock, {
        flashSize: this.module.flashSize,
        psramSize: this.module.modulePsram,
        packageB: chip === 'rp2350b',
      });
      this.mcu = rp2350;
      if (options.jit ?? true) this.jit = new M33Jit(rp2350);
    }
    // The CPU runs at clk_sys: follow the firmware's PLL setup (emu8 runs at 250 MHz), unless
    // the caller pinned the rate.
    if (options.cpuHz === undefined) {
      this.mcu.addClockListener((hz) => this.setCpuHz(hz));
    }
    // Unimplemented-register warnings and SEV traces are noise for users; keep errors only.
    this.mcu.logger = new ConsoleLogger(LogLevel.Error, false);
    // Deferred to the run loop: the trigger is a register write, and resetting the chip in the
    // middle of that instruction would let the core finish it on top of the fresh state.
    this.mcu.watchdog.onWatchdogTrigger = () => {
      this.pendingRestart = true;
    };
    // Run PIO in lock-step with the CPU instead of on its own timer.
    for (const pio of this.mcu.pio) {
      pio.syncMode = true;
    }

    this.southBridge = new SouthBridge({
      onBacklight: (lcd, kbd) => this.onBacklight?.(lcd, kbd),
      onPowerOff: () => {
        this.poweredOn = false;
        this.onPowerOff?.();
      },
    });
    this.psram = new PsramSpi(this.module.boardPsram ? 8 * 1024 * 1024 : 0);
    this.audio = new PwmAudio(this.mcu);
    // GP26/27 only reach the amplifier's RC filter, and PwmAudio follows the duty from CC writes.
    this.mcu.pwm.channels[5].quietOutputs = true;

    // SPI frames take their wire time, so DMA-fed LCD refreshes run at the real pixel rate.
    for (const spi of this.mcu.spi) spi.timed = true;
    this.wireLcd();
    this.wireSouthBridge();
    this.wireSd();
    this.wirePio();
    this.wireMisc();
    this.startKeyboardScan();
  }

  get flash(): Uint8Array {
    return this.mcu.flash.subarray(0, this.module.flashSize);
  }

  get uptimeMs() {
    return this.clock.nanos / 1e6;
  }

  /** Wall time the JIT has spent compiling (ms). */
  get compileMs() {
    return this.jit?.compileMs ?? 0;
  }

  setCpuHz(hz: number) {
    this.cpuHz = hz;
    this.cycleNanos = (1e9 / hz) * this.scale;
  }

  /**
   * Simulated time charged per CPU cycle, as a multiple of the real cycle time (>= 1). A host
   * too slow to execute `cpuHz` cycles per second can raise it to keep simulated time in step with
   * wall-clock time: timers, UART, audio and delays stay at their true speed while the CPU gets
   * fewer cycles per simulated second (as if clocked at cpuHz / timeScale).
   */
  get timeScale() {
    return this.scale;
  }
  set timeScale(scale: number) {
    this.scale = Math.max(1, scale);
    this.cycleNanos = (1e9 / this.cpuHz) * this.scale;
  }

  /** Loads a UF2 or raw binary into flash and resets. */
  loadFirmware(image: Uint8Array) {
    this.firmware = image;
    this.mcu.flash.fill(0xff);
    writeFirmware(this.mcu.flash.subarray(0, this.module.flashSize), image);
    this.jit?.flushAll();
    this.reset();
  }

  /** Restores a previously persisted flash image (e.g. from OPFS) and resets. */
  loadFlash(flash: Uint8Array) {
    this.mcu.flash.fill(0xff);
    this.mcu.flash.set(flash.subarray(0, this.module.flashSize));
    this.jit?.flushAll();
    this.reset();
  }

  /** Power-on reset (power button, Reset, loading firmware). */
  reset() {
    // The watchdog scratch registers survive a watchdog reboot but not a power cycle. Boot loaders
    // pass state through them: uf2loader starts the flashed app while its magic is there, so
    // keeping them made it skip its menu (and the F5 / Up boot keys) after an app had been run.
    this.mcu.watchdog.scratchData.fill(0);
    this.restartMcu();
    this.lcd.reset();
    this.southBridge.reset();
    this.poweredOn = true;
  }

  /**
   * Resets the MCU. On the RP2040 it starts at boot2 in flash (the ROM's flash boot path is
   * skipped); the RP2350's HLE boot ROM finds the image itself. Used for power-on, the reset
   * button and watchdog reboots; the latter leave the other chips alone.
   */
  private restartMcu() {
    const { mcu } = this;
    mcu.chipReset();
    if (!(mcu instanceof RP2350)) {
      mcu.core.PC = 0x10000000;
    }
    this.psram.reset();
  }

  /**
   * Runs the board for `cycles` CPU cycles (simulated time = cycles * cycleNanos).
   * Returns the number of cycles actually executed.
   */
  run(cycles: number): number {
    const { mcu, clock } = this;
    const { core0, core1 } = mcu;
    const pios = mcu.pio;
    const cycleNanos = this.cycleNanos;
    let done = 0;
    while (done < cycles) {
      if (this.pendingRestart) {
        this.pendingRestart = false;
        this.restartMcu();
      }
      if (!this.poweredOn) {
        clock.tick((cycles - done) * cycleNanos);
        return cycles;
      }
      // PIO setup only changes through register writes (RPPIO.writes), or while a machine is
      // stepped instruction by instruction (pioFine): re-evaluate only then.
      let writes = 0;
      for (let i = 0; i < pios.length; i++) writes += pios[i].writes;
      if (writes !== this.pioWrites || this.pioFine) {
        this.pioWrites = writes;
        const active = this.activePios;
        active.length = 0;
        let fine = false;
        for (const pio of pios) {
          if (!pio.needsStepping) continue;
          active.push(pio);
          fine ||= pio.needsFineStepping;
        }
        this.pioFine = fine;
      }
      const pioFine = this.pioFine;
      const pioActive = this.activePios.length > 0;
      const core1Runs = !mcu.core1Off && !core1.waiting;
      if (core0.waiting && !core1Runs) {
        // Both cores asleep: jump to the next timer event.
        let step: number;
        if (pioFine) {
          step = 16;
        } else {
          const toAlarm = clock.nanosToNextAlarm;
          step = Math.max(1, Math.ceil(toAlarm / cycleNanos));
          step = Math.min(step, cycles - done);
        }
        clock.tick(step * cycleNanos);
        if (pioActive) this.stepPios(step);
        // An alarm that raises an interrupt clears core.waiting (RP2040.setInterrupt).
        done += step;
        continue;
      }
      // Small quanta while PIO runs (it is stepped per quantum) or both cores are busy (so
      // spin-waits on the other core resolve quickly); larger ones for a lone core.
      // A lone core runs up to loneQuantum, but past the next timer event by at most 256 cycles.
      const quantum = pioFine
        ? 8
        : core1Runs && !core0.waiting
          ? PicoCalc.dualQuantum
          : Math.min(PicoCalc.loneQuantum, Math.max(256, Math.ceil(clock.nanosToNextAlarm / cycleNanos)));
      const budget = Math.min(quantum, cycles - done);
      let elapsed: number;
      if (!core0.waiting) {
        elapsed = this.runCore(core0, budget, true);
        if (core1Runs) {
          mcu.selectCore(1);
          this.runCore(core1, elapsed, false);
          mcu.selectCore(0);
        }
      } else {
        mcu.selectCore(1);
        elapsed = this.runCore(core1, budget, true);
        mcu.selectCore(0);
      }
      if (pioActive) this.stepPios(elapsed);
      done += elapsed;
    }
    return done;
  }

  /** The PIO blocks that run code (kept by the run loop). */
  private readonly activePios: RPPIO[] = [];
  /** Sum of RPPIO.writes when activePios / pioFine were last evaluated. */
  private pioWrites = -1;
  /** Some active PIO machine must be stepped cycle by cycle. */
  private pioFine = false;

  private stepPios(cycles: number) {
    for (const pio of this.activePios) pio.stepCycles(cycles);
  }

  /**
   * Executes one core for about `budget` cycles or until it sleeps. The core that sets the pace
   * advances simulated time; the other one catches up over the same span without ticking it.
   */
  private runCore(core: CortexM0Core, budget: number, tick: boolean) {
    const { clock } = this;
    const cycleNanos = this.cycleNanos;
    const { jit } = this;
    let n = 0;
    while (n < budget && !core.waiting && !this.pendingRestart) {
      const c = jit !== null ? jit.step(core, budget - n) : core.executeInstruction();
      if (tick) clock.tick(c * cycleNanos);
      n += c;
    }
    if (n === 0) {
      // Fell asleep straight away: let the quantum pass.
      if (tick) clock.tick(budget * cycleNanos);
      n = budget;
    }
    return n;
  }

  /** Runs for a duration of simulated time. */
  runFor(ms: number) {
    return this.run(Math.round((ms * 1e6) / this.cycleNanos));
  }

  // ---- Wiring --------------------------------------------------------------

  private wireLcd() {
    const { mcu, lcd } = this;
    const spi = mcu.spi[1];
    const pin = (n: number) => mcu.gpio[n];
    const csLow = () => pin(PIN.LCD_CS).value === GPIOPinState.Low;
    spi.onTransmit = (value) => {
      let rx = 0xff;
      if (csLow()) {
        const dc = pin(PIN.LCD_DC).value !== GPIOPinState.Low;
        const bits = spi.dataBits;
        if (bits > 8) {
          // A 16-bit frame (RGB565 pixels DMA'd verbatim) is two bytes on the wire, MSB first.
          const hi = lcd.transfer((value >> 8) & 0xff, dc);
          rx = ((hi << 8) | lcd.transfer(value & 0xff, dc)) & ((1 << bits) - 1);
        } else {
          rx = lcd.transfer(value & 0xff, dc);
        }
      }
      spi.completeTransmit(rx);
    };
    pin(PIN.LCD_CS).addListener((state) => {
      if (state !== GPIOPinState.Low) {
        lcd.deselect();
      }
    });
    pin(PIN.LCD_RST).addListener((state, old) => {
      if (state === GPIOPinState.Low && old === GPIOPinState.High) {
        lcd.reset();
      }
    });
  }

  private wireSouthBridge() {
    const i2c = this.mcu.i2c[1];
    const sb = this.southBridge;
    let selected = false;
    i2c.onStart = () => i2c.completeStart();
    i2c.onConnect = (address, mode) => {
      selected = address === SOUTHBRIDGE_ADDR;
      if (selected && mode === I2CMode.Read) {
        sb.i2cRequest();
      } else if (selected) {
        sb.i2cStart();
      }
      i2c.completeConnect(selected);
    };
    i2c.onWriteByte = (value) => {
      if (selected) sb.i2cWrite(value);
      i2c.completeWrite(selected);
    };
    i2c.onReadByte = () => {
      i2c.completeRead(selected ? sb.i2cRead() : 0xff);
    };
    i2c.onStop = () => {
      if (selected) sb.i2cStop();
      selected = false;
      i2c.completeStop();
    };
    // I2C0 is free on the PicoCalc header: nothing answers.
    this.wireSouthBridgePins();
  }

  /**
   * The I2C1 lines at pin level. Both are open-drain with pull-ups, so they read high unless the
   * Pico drives them low or the south bridge pulls SDA low to ACK its address. Arduino-Pico's
   * Wire bit-bangs zero-length writes (address probes such as `endTransmission()` with no data)
   * on SIO, so the south bridge must ACK 0x1F there too. Only the address phase is modelled:
   * real transfers go through the I2C block (wireSouthBridge).
   */
  private wireSouthBridgePins() {
    const sdaPin = this.mcu.gpio[PIN.KBD_SDA];
    const sclPin = this.mcu.gpio[PIN.KBD_SCL];
    let sda = true;
    let scl = true;
    let active = false; // between START and STOP, still in the address byte or its ACK
    let bits = 0;
    let shift = 0;
    let ack = false; // the south bridge holds SDA low
    const update = () => {
      const newScl = sclPin.value !== GPIOPinState.Low;
      const newSda = sdaPin.value !== GPIOPinState.Low && !ack;
      if (scl && newScl && sda !== newSda) {
        if (!newSda) {
          active = true; // START (or repeated START)
          bits = 0;
          shift = 0;
        } else {
          active = false; // STOP
        }
      } else if (active && !scl && newScl && bits < 8) {
        shift = (shift << 1) | (newSda ? 1 : 0);
        bits++;
      } else if (active && scl && !newScl) {
        if (bits === 8 && !ack) {
          ack = shift >> 1 === SOUTHBRIDGE_ADDR && this.poweredOn;
          if (!ack) active = false;
        } else if (ack) {
          ack = false; // ACK clock over; data bytes are not modelled
          active = false;
        }
      }
      scl = newScl;
      sda = sdaPin.value !== GPIOPinState.Low && !ack;
      sclPin.setInputValue(scl);
      sdaPin.setInputValue(sda);
    };
    sdaPin.addListener(update);
    sclPin.addListener(update);
    sdaPin.setInputValue(true);
    sclPin.setInputValue(true);
  }

  private wireSd() {
    const { mcu } = this;
    const spi = mcu.spi[0];
    const cs = mcu.gpio[PIN.SD_CS];
    spi.onTransmit = (value) => {
      let rx = 0xff;
      if (this.sdCard && cs.value === GPIOPinState.Low) {
        rx = this.sdCard.transfer(value);
      }
      spi.completeTransmit(rx);
    };
    cs.addListener((state) => {
      this.sdCard?.select(state === GPIOPinState.Low);
    });
    mcu.gpio[PIN.SD_DET].setInputValue(!this.card);
  }

  /**
   * Some devices are driven through PIO programs rather than hardware SPI: the board PSRAM
   * (rp2040-psram) and, in some firmware, the LCD (`st7789_lcd`-style write-only SPI). Whichever
   * state machine, on either PIO block, drives those pins gets a high-level hook instead of being
   * stepped instruction by instruction.
   */
  private wirePio() {
    const { mcu, lcd } = this;
    if (this.module.boardPsram) {
      // Firmware that resets the board PSRAM and reads its ID by bit-banging the pins before a
      // PIO program takes them over (pico-386): a GPIO-level model of the chip's SPI side.
      const cs = mcu.gpio[PIN.PSRAM_CS];
      const sck = mcu.gpio[PIN.PSRAM_SCK];
      const mosi = mcu.gpio[PIN.PSRAM_MOSI];
      const miso = mcu.gpio[PIN.PSRAM_MISO];
      cs.addListener((state, old) => {
        if ((state === GPIOPinState.Low) !== (old === GPIOPinState.Low)) {
          this.psram.gpioSelect(state === GPIOPinState.Low);
          miso.setInputValue(false);
        }
      });
      sck.addListener((state, old) => {
        if (state === GPIOPinState.High && old === GPIOPinState.Low && cs.value === GPIOPinState.Low) {
          miso.setInputValue(this.psram.gpioClockRise(mosi.value === GPIOPinState.High));
        }
      });
    }
    const lcdOut = new PioSpiOut((value) => {
      if (mcu.gpio[PIN.LCD_CS].value === GPIOPinState.Low) {
        lcd.transfer(value, mcu.gpio[PIN.LCD_DC].value !== GPIOPinState.Low);
      }
    });
    const attach = () => {
      for (const pio of mcu.pio) {
        for (const sm of pio.machines) {
          const sidesetBase = (sm.pinCtrl >>> 10) & 0x1f;
          const outBase = sm.pinCtrl & 0x1f;
          let device: PIOStateMachineHLE | null = null;
          if (sm.enabled) {
            if (this.module.boardPsram && sidesetBase === PIN.PSRAM_CS && outBase === PIN.PSRAM_MOSI) {
              device = this.psram;
            } else if (sidesetBase === PIN.LCD_SCK && outBase === PIN.LCD_MOSI) {
              device = lcdOut;
            }
          }
          if (device && sm.hle !== device) {
            sm.hle = device;
            device === this.psram ? this.psram.reset() : lcdOut.reset();
          } else if (!device && (sm.hle === this.psram || sm.hle === lcdOut)) {
            sm.hle = null;
          }
        }
      }
    };
    // Re-check whenever a PIO CTRL register changes (state machines enabled / disabled)
    for (const pio of mcu.pio) {
      const write = pio.writeUint32.bind(pio);
      pio.writeUint32 = (offset: number, value: number) => {
        write(offset, value);
        if (offset === 0) {
          attach();
        }
      };
    }
  }


  private wireMisc() {
    const { mcu } = this;
    mcu.uart[0].onByte = (b) => this.onUartByte?.(b);
    mcu.gpio[PIN.LED].addListener((state) => {
      this.ledOn = state === GPIOPinState.High;
      this.onLed?.(this.ledOn);
    });
  }

  private startKeyboardScan() {
    const alarm = this.clock.createAlarm(() => {
      this.keys.apply(this.southBridge, this.uptimeMs);
      this.southBridge.process(this.uptimeMs);
      alarm.schedule(4e6);
    });
    alarm.schedule(4e6);
  }

  /** Called when the firmware programs or erases flash. */
  set onFlashWrite(fn: (() => void) | undefined) {
    this.mcu.spiFlash.onWrite = () => fn?.();
  }

  /** Bytes typed into the UART0 console. */
  feedUart(bytes: Iterable<number>) {
    for (const b of bytes) this.mcu.uart[0].feedByte(b);
  }

  // ---- Input -----------------------------------------------------------------

  /** Host key changes, applied to the south bridge with simulated-time spacing (see KeyEventQueue). */
  readonly keys = new KeyEventQueue();

  keyDown(id: string) {
    this.keys.push(id, true);
  }

  keyUp(id: string) {
    this.keys.push(id, false);
  }

  /** Drops pending key events and releases every key. */
  releaseAllKeys() {
    this.keys.clear();
    this.southBridge.releaseAll();
  }

  /** Renders the visible LCD into an RGBA buffer, applying the LCD backlight level. */
  renderLcd(out: Uint32Array) {
    const level = this.poweredOn ? this.southBridge.lcdBacklight / 240 : 0;
    // Keep the picture readable at the lowest backlight step.
    this.lcd.render(out, 0.25 + 0.75 * level);
  }
}
