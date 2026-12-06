/**
 * The PicoCalc v2.0 mainboard with the ESP32-P4 core module.
 *
 * Pin map (P4 GPIO numbers, as emu8's BOARD_PICOCALC_P4 wires them):
 *   LCD  ST7365P   SPI2 (DMA)  CS 7, DC 24, RST 25
 *   South bridge   I2C0        SDA 50, SCL 49, address 0x1F
 *   SD card        SPI3        SCK 46, MISO 48, MOSI 33, CS 47
 *   Audio          I2S0 PDM TX (DAC mode) on 23 (L) / 22 (R)
 *   UART0          console, 115200
 */
import { CPU_HZ, Esp32P4 } from '@picocalc/esp32p4';
import { KeyEventQueue } from './devices/key-queue.js';
import { AUDIO_SAMPLE_RATE } from './devices/pwm-audio.js';
import { SouthBridge, SOUTHBRIDGE_ADDR } from './devices/southbridge.js';
import { ST7365P } from './devices/st7365p.js';
import { getModule, type ModuleId, type ModuleSpec } from './modules.js';
import type { SpiDevice } from './picocalc.js';

export const P4_PIN = { LCD_CS: 7, LCD_DC: 24, LCD_RST: 25, SD_CS: 47 } as const;

/** Flash offset of the app when no partition table says otherwise. */
const APP_OFFSET = 0x10000;
const BOOTLOADER_OFFSET = 0x2000;
const PARTITION_TABLE = 0x8000;
const KEY_SCAN_CYCLES = CPU_HZ / 250; // 4 ms

/** I2S PCM (stereo int16 at the I2S rate) resampled to the host's rate as float stereo. */
class PcmAudio {
  enabled = true;
  private buf = new Float32Array(16384 * 2);
  private pos = 0;
  private phase = 0;
  private prevL = 0;
  private prevR = 0;

  push(pcm: Int16Array, rate: number) {
    if (!this.enabled) return;
    const step = rate / AUDIO_SAMPLE_RATE;
    const frames = pcm.length >> 1;
    for (let i = 0; i < frames; i++) {
      const l = pcm[i * 2] / 32768;
      const r = pcm[i * 2 + 1] / 32768;
      // Output samples that fall between the previous input frame and this one.
      while (this.phase < 1) {
        if (this.pos + 2 > this.buf.length) return; // host is not draining: drop
        this.buf[this.pos++] = this.prevL + (l - this.prevL) * this.phase;
        this.buf[this.pos++] = this.prevR + (r - this.prevR) * this.phase;
        this.phase += step;
      }
      this.phase -= 1;
      this.prevL = l;
      this.prevR = r;
    }
  }

  drain(): Float32Array {
    const out = this.buf.slice(0, this.pos);
    this.pos = 0;
    return out;
  }
}

export interface PicoCalcP4Options {
  module?: ModuleId;
  /** The boot ROM blob (packages/esp32p4/rom, see ROM_URL). */
  rom: Uint8Array;
}

/** The parts of an app image layout an ESP-IDF app needs: where the app partition starts. */
function appOffset(flash: Uint8Array): number {
  for (let o = PARTITION_TABLE; o < PARTITION_TABLE + 0xc00; o += 32) {
    if (flash[o] !== 0xaa || flash[o + 1] !== 0x50) break;
    const type = flash[o + 2];
    const subtype = flash[o + 3];
    if (type === 0 && (subtype === 0x00 || subtype === 0x10)) {
      return flash[o + 4] | (flash[o + 5] << 8) | (flash[o + 6] << 16) | (flash[o + 7] << 24);
    }
  }
  return APP_OFFSET;
}

/** Arduino's default partition table (nvs, otadata, app0, app1, spiffs, coredump) for a 16 MB flash. */
function defaultPartitionTable(): Uint8Array {
  const t = new Uint8Array(0xc00).fill(0xff);
  const rows: [string, number, number, number, number][] = [
    ['nvs', 1, 0x02, 0x9000, 0x5000],
    ['otadata', 1, 0x00, 0xe000, 0x2000],
    ['app0', 0, 0x10, 0x10000, 0x640000],
    ['app1', 0, 0x11, 0x650000, 0x640000],
    ['spiffs', 1, 0x82, 0xc90000, 0x360000],
    ['coredump', 1, 0x03, 0xff0000, 0x10000],
  ];
  const dv = new DataView(t.buffer);
  rows.forEach(([label, type, sub, off, size], i) => {
    const o = i * 32;
    t[o] = 0xaa;
    t[o + 1] = 0x50;
    t[o + 2] = type;
    t[o + 3] = sub;
    dv.setUint32(o + 4, off, true);
    dv.setUint32(o + 8, size, true);
    t.fill(0, o + 12, o + 28);
    for (let k = 0; k < label.length; k++) t[o + 12 + k] = label.charCodeAt(k);
    dv.setUint32(o + 28, 0, true);
  });
  return t;
}

/** True for an ESP image (merged flash dump or bare app) rather than a UF2. */
export function isEspImage(image: Uint8Array): boolean {
  return image[0] === 0xe9 || (image.length > BOOTLOADER_OFFSET && image[BOOTLOADER_OFFSET] === 0xe9);
}

export class PicoCalcP4 {
  readonly module: ModuleSpec;
  soc!: Esp32P4;
  readonly lcd = new ST7365P();
  readonly southBridge: SouthBridge;
  readonly audio = new PcmAudio();
  readonly keys = new KeyEventQueue();
  readonly cpuHz = CPU_HZ;
  private readonly rom: Uint8Array;
  private readonly flashImage: Uint8Array;
  private card: SpiDevice | null = null;
  private scale = 1;
  /** Simulated cycles of the SoCs run before the last reset (uptime keeps counting across them). */
  private baseCycles = 0;
  private pendingReset = false;

  onUartByte?: (byte: number) => void;
  onLed?: (on: boolean) => void;
  onBacklight?: (lcd: number, keyboard: number) => void;
  onPowerOff?: () => void;
  onFlashWrite?: () => void;

  ledOn = false;
  poweredOn = true;

  constructor(options: PicoCalcP4Options) {
    this.module = getModule(options.module ?? 'esp32p4');
    this.rom = options.rom;
    this.flashImage = new Uint8Array(this.module.flashSize).fill(0xff);
    this.southBridge = new SouthBridge({
      onBacklight: (lcd, kbd) => this.onBacklight?.(lcd, kbd),
      onPowerOff: () => {
        this.poweredOn = false;
        this.onPowerOff?.();
      },
    });
    this.build();
  }

  get sdCard() {
    return this.card;
  }
  set sdCard(card: SpiDevice | null) {
    this.card = card;
  }

  get flash(): Uint8Array {
    return this.soc.flash.u8.subarray(0, this.module.flashSize);
  }

  get uptimeMs() {
    return ((this.baseCycles + this.soc.now) / CPU_HZ) * 1000;
  }

  /** See PicoCalc.timeScale: the CPU gets 1/scale of its instructions per simulated cycle. */
  get timeScale() {
    return this.scale;
  }
  set timeScale(scale: number) {
    this.scale = Math.max(1, scale);
    this.soc.speed = 1 / this.scale;
  }

  /** A fresh chip with the current flash contents, wired to the board, booting the app. */
  private build() {
    if (this.soc) {
      this.flashImage.set(this.flash);
      this.baseCycles += this.soc.now;
    }
    const soc = new Esp32P4({ flashSize: this.module.flashSize, psramSize: this.module.modulePsram });
    this.soc = soc;
    soc.speed = 1 / this.scale;
    soc.loadRom(this.rom);
    soc.loadFlash(this.flashImage);
    soc.onUartByte = (b) => this.onUartByte?.(b);
    soc.onReset = () => {
      this.pendingReset = true;
    };
    soc.onFlashWrite = () => this.onFlashWrite?.();

    const sb = this.southBridge;
    soc.i2c[0].targets.set(SOUTHBRIDGE_ADDR, {
      start: (read) => {
        if (!this.poweredOn) return false;
        if (read) sb.i2cRequest();
        else sb.i2cStart();
        return true;
      },
      write: (b) => {
        sb.i2cWrite(b);
        return true;
      },
      read: () => sb.i2cRead(),
      stop: () => sb.i2cStop(),
    });

    const { gpio } = soc;
    const lcd = this.lcd;
    soc.spi[0].device = (b) => (gpio.out(P4_PIN.LCD_CS) ? 0xff : lcd.transfer(b, gpio.out(P4_PIN.LCD_DC)));
    soc.spi[1].device = (b) => (this.card && !gpio.out(P4_PIN.SD_CS) ? this.card.transfer(b) : 0xff);
    gpio.onChange = (pin, level) => {
      if (pin === P4_PIN.SD_CS) this.card?.select(!level);
      else if (pin === P4_PIN.LCD_CS && level) lcd.deselect();
      else if (pin === P4_PIN.LCD_RST && !level) lcd.reset();
    };
    soc.i2s0.onSamples = (pcm) => this.audio.push(pcm, soc.i2s0.sampleRate);

    const scan = () => {
      this.keys.apply(sb, this.uptimeMs);
      sb.process(this.uptimeMs);
      soc.schedule(soc.now + KEY_SCAN_CYCLES, scan);
    };
    soc.schedule(KEY_SCAN_CYCLES, scan);

    const app = appOffset(this.flashImage);
    if (this.flashImage[app] === 0xe9) soc.bootApp(app);
    else soc.harts[0].halted = true; // blank flash: nothing to run
  }

  /** Loads a merged flash image (bootloader at 0x2000) or a bare app image, and resets. */
  loadFirmware(image: Uint8Array) {
    const f = this.flashImage;
    if (image[0] === 0xe9) {
      // A bare app: keep the partition table already in flash, or lay down Arduino's default.
      if (f[PARTITION_TABLE] !== 0xaa) {
        f.fill(0xff);
        f.set(defaultPartitionTable(), PARTITION_TABLE);
      }
      const at = appOffset(f);
      f.fill(0xff, at, Math.min(f.length, at + 0x640000));
      f.set(image.subarray(0, f.length - at), at);
    } else if (image.length > BOOTLOADER_OFFSET && image[BOOTLOADER_OFFSET] === 0xe9) {
      f.fill(0xff);
      f.set(image.subarray(0, f.length));
    } else {
      throw new Error('not an ESP32-P4 image (expected a merged .bin or an app .bin)');
    }
    this.soc.flash.u8.set(f);
    this.reset();
  }

  /** Restores a persisted flash image and resets. */
  loadFlash(flash: Uint8Array) {
    this.soc.flash.u8.fill(0xff);
    this.soc.flash.u8.set(flash.subarray(0, this.module.flashSize));
    this.reset();
  }

  reset() {
    this.build();
    this.lcd.reset();
    this.southBridge.reset();
    this.poweredOn = true;
  }

  /** Runs `cycles` CPU cycles of simulated time; returns them. */
  run(cycles: number): number {
    if (!this.poweredOn) {
      this.baseCycles += cycles;
      return cycles;
    }
    // A software reset restarts the chip only (the LCD and south bridge keep their state).
    const chunk = 1_000_000;
    for (let done = 0; done < cycles; ) {
      const n = Math.min(chunk, cycles - done);
      this.soc.run(n);
      done += n;
      if (this.pendingReset) {
        this.pendingReset = false;
        this.build();
      }
    }
    return cycles;
  }

  runFor(ms: number) {
    return this.run(Math.round((ms / 1000) * CPU_HZ));
  }

  feedUart(bytes: Iterable<number>) {
    this.soc.uartSend(bytes);
  }

  keyDown(id: string) {
    this.keys.push(id, true);
  }

  keyUp(id: string) {
    this.keys.push(id, false);
  }

  releaseAllKeys() {
    this.keys.clear();
    this.southBridge.releaseAll();
  }

  renderLcd(out: Uint32Array) {
    const level = this.poweredOn ? this.southBridge.lcdBacklight / 240 : 0;
    this.lcd.render(out, 0.25 + 0.75 * level);
  }
}
