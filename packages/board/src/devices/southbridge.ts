/**
 * PicoCalc "south bridge": the STM32F103 that scans the keyboard, drives both backlights and
 * reports the AXP2101 battery state. It is an I2C slave at 0x1F on the Pico's I2C1.
 *
 * Faithful port of clockworkpi/PicoCalc Code/picocalc_keyboard (keyboard.ino, fifo.ino,
 * backlight.ino, receiveEvent/requestEvent in picocalc_keyboard.ino).
 */
import { BTN_ENTRIES, KBD_ENTRIES, KEY, KeyEntry, Mod, NUM_OF_COLS, NUM_OF_ROWS } from '../keymap.js';

export const SOUTHBRIDGE_ADDR = 0x1f;
export const BIOS_VERSION = 0x16;

export const REG = {
  VER: 0x01,
  CFG: 0x02,
  INT: 0x03,
  KEY: 0x04,
  BKL: 0x05,
  DEB: 0x06,
  FRQ: 0x07,
  RST: 0x08,
  FIF: 0x09,
  BK2: 0x0a,
  BAT: 0x0b,
  C64_MTX: 0x0c,
  C64_JS: 0x0d,
  OFF: 0x0e,
} as const;

const WRITE_MASK = 0x80;

const CFG_OVERFLOW_ON = 1 << 0;
const CFG_OVERFLOW_INT = 1 << 1;
const CFG_CAPSLOCK_INT = 1 << 2;
const CFG_NUMLOCK_INT = 1 << 3;
const CFG_KEY_INT = 1 << 4;
const CFG_REPORT_MODS = 1 << 6;
const CFG_USE_MODS = 1 << 7;

const INT_OVERFLOW = 1 << 0;
const INT_CAPSLOCK = 1 << 1;
const INT_NUMLOCK = 1 << 2;
const INT_KEY = 1 << 3;

const KEY_CAPSLOCK = 1 << 5;
const KEY_NUMLOCK = 1 << 6;

const FIFO_SIZE = 31;
const KEY_POLL_TIME = 16;
const KEY_LIST_SIZE = 10;
const KEY_HOLD_TIME = 300;
const LCD_BACKLIGHT_STEP = 16;
const KBD_BACKLIGHT_STEP = 32;

export enum KeyState {
  IDLE = 0,
  PRESSED = 1,
  HOLD = 2,
  RELEASED = 3,
}

interface ListItem {
  entry: KeyEntry | null;
  holdStartTime: number;
  lastRepeatTime: number;
  state: KeyState;
}

export interface SouthBridgeEvents {
  /** LCD (BKL) or keyboard (BK2) backlight changed. Values are the raw 0..255 PWM duty. */
  onBacklight?(lcd: number, keyboard: number): void;
  /** Alt+B: the firmware flashes the battery level on the keyboard backlight. */
  onShowBattery?(percent: number): void;
  /** REG_OFF written: the AXP2101 is asked to cut power after `delaySeconds`. */
  onPowerOff?(delaySeconds: number): void;
  /**
   * REG_RST was received. The STM32 firmware calls NVIC_SystemReset after `delaySeconds`, but
   * Pico-side drivers (e.g. the PicoCalc MicroPython keyboard class) send it on every init and
   * keep running on real hardware, so the model only resets the south bridge's own state.
   */
  onReset?(delaySeconds: number): void;
}

export class SouthBridge {
  readonly regs = new Uint8Array(0x10);

  /** Battery state as reported by the AXP2101 (shown in REG_BAT). */
  batteryPercent = 85;
  charging = false;

  private fifo: { key: number; state: number }[] = [];
  private list: ListItem[] = [];
  private mods = new Array<boolean>(Mod.LAST).fill(false);
  private capslock = false;
  private capslockChanged = false;
  private numlock = false;
  private numlockChanged = false;
  private lastProcessTime = 0;

  /** Physically held keys, by key id. */
  private held = new Set<string>();

  // I2C transaction state
  private rx: number[] = [];
  private writeBuffer: number[] = [0, 0];
  private readIndex = 0;

  /** Digital joystick/matrix registers (C64 extensions). */
  private ioMatrix = new Uint8Array(9).fill(0xff);
  private jsBits = 0xff;

  constructor(readonly events: SouthBridgeEvents = {}) {
    this.reset();
  }

  reset() {
    this.regs.fill(0);
    // reg_init()
    this.regs[REG.CFG] = CFG_OVERFLOW_INT | CFG_KEY_INT | CFG_USE_MODS | CFG_REPORT_MODS;
    this.regs[REG.DEB] = 10;
    this.regs[REG.FRQ] = KEY_POLL_TIME;
    this.regs[REG.BKL] = LCD_BACKLIGHT_STEP * 2;
    this.regs[REG.BK2] = 0;
    this.updateBattery();
    this.fifo = [];
    this.list = Array.from({ length: KEY_LIST_SIZE }, () => ({
      entry: null,
      holdStartTime: 0,
      lastRepeatTime: 0,
      state: KeyState.IDLE,
    }));
    this.mods.fill(false);
    this.capslock = this.capslockChanged = false;
    this.numlock = this.numlockChanged = false;
    this.lastProcessTime = 0;
    this.rx = [];
    this.writeBuffer = [0, 0];
    this.events.onBacklight?.(this.regs[REG.BKL], this.regs[REG.BK2]);
  }

  get lcdBacklight() {
    return this.regs[REG.BKL];
  }

  get keyboardBacklight() {
    return this.regs[REG.BK2];
  }

  get capsLock() {
    return this.capslock;
  }

  get numLock() {
    return this.numlock;
  }

  setBattery(percent: number, charging: boolean) {
    this.batteryPercent = Math.max(0, Math.min(100, Math.round(percent)));
    this.charging = charging;
    this.updateBattery();
  }

  private updateBattery() {
    this.regs[REG.BAT] = this.batteryPercent | (this.charging ? 0x80 : 0);
  }

  // ---- Physical key input -------------------------------------------------

  press(id: string) {
    this.held.add(id);
  }

  release(id: string) {
    this.held.delete(id);
  }

  releaseAll() {
    this.held.clear();
  }

  isHeld(id: string) {
    return this.held.has(id);
  }

  /** The power button on the top edge: reported as KEY_POWER (main loop of the STM32 firmware). */
  powerButton() {
    this.keyCb(KEY.POWER, KeyState.PRESSED);
  }

  // ---- I2C slave -----------------------------------------------------------

  i2cStart() {
    this.rx = [];
  }

  i2cWrite(value: number) {
    this.rx.push(value & 0xff);
  }

  i2cRead(): number {
    const v = this.readIndex < this.writeBuffer.length ? this.writeBuffer[this.readIndex] : 0;
    this.readIndex++;
    return v;
  }

  /** Called for every STOP (and for a repeated START after a write). Mirrors Wire's onReceive. */
  i2cStop() {
    if (this.rx.length) {
      this.receiveEvent(this.rx);
      this.rx = [];
    }
  }

  /** A read phase is starting (Wire's onRequest). */
  i2cRequest() {
    if (this.rx.length) {
      this.receiveEvent(this.rx);
      this.rx = [];
    }
    this.readIndex = 0;
  }

  private receiveEvent(bytes: number[]) {
    // Wire.read() loop: keeps a 2-byte buffer, wrapping index
    const rcv = [0, 0];
    let idx = 0;
    for (const b of bytes) {
      rcv[idx++] = b;
      if (idx >= 2) {
        idx = 0;
      }
    }
    const isWrite = (rcv[0] & WRITE_MASK) !== 0;
    const reg = rcv[0] & ~WRITE_MASK;
    let wb: number[] = [0, 0];
    switch (reg) {
      case REG.VER:
        wb = [0, BIOS_VERSION];
        break;
      case REG.FIF: {
        const item = this.fifo.shift() ?? { key: 0, state: 0 };
        wb = [item.state, item.key];
        break;
      }
      case REG.BKL:
        if (isWrite) {
          this.regs[REG.BKL] = rcv[1];
          this.lcdBacklightUpdate(0);
        }
        wb = [reg, this.regs[REG.BKL]];
        break;
      case REG.BK2:
        if (isWrite) {
          this.regs[REG.BK2] = rcv[1];
          this.kbdBacklightUpdate(0);
        }
        wb = [reg, this.regs[REG.BK2]];
        break;
      case REG.BAT:
        wb = [reg, this.regs[REG.BAT]];
        break;
      case REG.KEY:
        wb = [
          this.fifo.length | (this.numlock ? KEY_NUMLOCK : 0) | (this.capslock ? KEY_CAPSLOCK : 0),
          0,
        ];
        break;
      case REG.C64_MTX:
        wb = [reg, ...this.ioMatrix];
        break;
      case REG.C64_JS:
        wb = [reg, this.jsBits];
        break;
      case REG.OFF:
        if (isWrite) {
          this.events.onPowerOff?.(Math.max(6, rcv[1]));
        }
        wb = [reg, 1];
        break;
      case REG.RST:
        this.reset();
        this.events.onReset?.(isWrite ? rcv[1] : 1);
        break;
      case REG.CFG:
      case REG.INT:
      case REG.DEB:
      case REG.FRQ:
        // Not handled by the PicoCalc firmware's receiveEvent (falls to default), but
        // keep writes so CFG changes from BBQ10-style drivers still behave.
        if (isWrite) {
          this.regs[reg] = rcv[1];
        }
        wb = [0, 0];
        break;
    }
    this.writeBuffer = wb;
    this.readIndex = 0;
  }

  // ---- Backlights ----------------------------------------------------------

  private lcdBacklightUpdate(v: number) {
    let val = this.regs[REG.BKL] + v;
    val = Math.trunc(val / LCD_BACKLIGHT_STEP) * LCD_BACKLIGHT_STEP;
    if (val < LCD_BACKLIGHT_STEP) val = LCD_BACKLIGHT_STEP;
    if (val > 240) val = 240;
    this.regs[REG.BKL] = val;
    this.events.onBacklight?.(this.regs[REG.BKL], this.regs[REG.BK2]);
  }

  private kbdBacklightUpdate(v: number) {
    let val = this.regs[REG.BK2] + v;
    val = Math.trunc(val / KBD_BACKLIGHT_STEP) * KBD_BACKLIGHT_STEP;
    if (val < KBD_BACKLIGHT_STEP) val = 0;
    if (val > 240) val = 0;
    this.regs[REG.BK2] = val;
    this.events.onBacklight?.(this.regs[REG.BKL], this.regs[REG.BK2]);
  }

  // ---- Keyboard scanning (keyboard.ino) -------------------------------------

  private cfg(bit: number) {
    return (this.regs[REG.CFG] & bit) !== 0;
  }

  private keyCb(key: number, state: KeyState) {
    if (this.cfg(CFG_KEY_INT)) {
      this.regs[REG.INT] |= INT_KEY;
    }
    if (this.fifo.length < FIFO_SIZE) {
      this.fifo.push({ key: key & 0xff, state });
      return;
    }
    if (this.cfg(CFG_OVERFLOW_INT)) {
      this.regs[REG.INT] |= INT_OVERFLOW;
    }
    if (this.cfg(CFG_OVERFLOW_ON)) {
      this.fifo.shift();
      this.fifo.push({ key: key & 0xff, state });
    }
  }

  private lockCb(capsChanged: boolean, numChanged: boolean) {
    if (capsChanged && this.cfg(CFG_CAPSLOCK_INT)) {
      this.regs[REG.INT] |= INT_CAPSLOCK;
    }
    if (numChanged && this.cfg(CFG_NUMLOCK_INT)) {
      this.regs[REG.INT] |= INT_NUMLOCK;
    }
  }

  private transitionTo(item: ListItem, nextState: KeyState) {
    let output = true;
    const entry = item.entry;
    item.state = nextState;
    if (!entry) {
      return;
    }
    let chr = entry.chr;
    const reportMods = this.cfg(CFG_REPORT_MODS);
    switch (entry.mod) {
      case Mod.ALT:
        if (reportMods) chr = KEY.MOD_ALT;
        break;
      case Mod.SHL:
        if (reportMods) chr = KEY.MOD_SHL;
        break;
      case Mod.SHR:
        if (reportMods) chr = KEY.MOD_SHR;
        break;
      case Mod.SYM:
        if (reportMods) chr = KEY.MOD_SYM;
        break;
      case Mod.CTRL:
        if (reportMods) chr = KEY.MOD_CTRL;
        break;
      default: {
        if (chr === KEY.CAPS_LOCK && nextState === KeyState.PRESSED) {
          this.capslock = !this.capslock;
          this.capslockChanged = true;
        }
        if (this.cfg(CFG_USE_MODS)) {
          const shift = this.mods[Mod.SHL] || this.mods[Mod.SHR];
          const alt = this.mods[Mod.ALT] || this.numlock;
          const isUpper = chr >= 0x41 && chr <= 0x5a;
          if (shift && !isUpper) {
            chr = entry.symb;
          } else if (this.capslock && isUpper) {
            // keep uppercase
          } else if (alt) {
            const special = chr === 0x2c || chr === 0x2e || chr === 0x20 || chr === 0x42; // , . space B
            if (nextState === KeyState.PRESSED || nextState === KeyState.RELEASED) {
              if (special) {
                output = false;
              }
              if (chr === 0x49) {
                // I
                output = true;
                chr = KEY.INSERT;
              }
            }
            if (nextState === KeyState.RELEASED) {
              if (chr === 0x2c) {
                this.lcdBacklightUpdate(-LCD_BACKLIGHT_STEP);
              } else if (chr === 0x2e) {
                this.lcdBacklightUpdate(LCD_BACKLIGHT_STEP);
              } else if (chr === 0x20) {
                this.kbdBacklightUpdate(KBD_BACKLIGHT_STEP);
              } else if (chr === 0x42) {
                this.events.onShowBattery?.(this.batteryPercent);
              }
            }
          } else if (!shift && isUpper) {
            chr = chr + 0x20;
          }
        }
        break;
      }
    }
    if (chr !== 0 && output) {
      if (nextState === KeyState.HOLD) {
        const repeatable =
          (chr >= 32 && chr <= 127) ||
          chr === KEY.ENTER ||
          chr === KEY.TAB ||
          chr === KEY.DEL ||
          chr === KEY.BACKSPACE ||
          chr === KEY.UP ||
          chr === KEY.DOWN ||
          chr === KEY.RIGHT ||
          chr === KEY.LEFT;
        this.keyCb(chr, repeatable ? KeyState.PRESSED : nextState);
      } else {
        this.keyCb(chr, nextState);
      }
    }
  }

  private nextItemState(item: ListItem, pressed: boolean, now: number) {
    switch (item.state) {
      case KeyState.IDLE:
        if (pressed) {
          const mod = item.entry!.mod;
          if (mod !== Mod.NONE) {
            this.mods[mod] = true;
          }
          if (!this.capslockChanged && this.mods[Mod.SHR] && this.mods[Mod.ALT]) {
            this.capslock = true;
            this.capslockChanged = true;
          }
          if (!this.numlockChanged && this.mods[Mod.SHL] && this.mods[Mod.ALT]) {
            this.numlock = true;
            this.numlockChanged = true;
          }
          if (!this.capslockChanged && (this.mods[Mod.SHL] || this.mods[Mod.SHR])) {
            this.capslock = false;
            this.capslockChanged = true;
          }
          if (!this.numlockChanged && (this.mods[Mod.SHL] || this.mods[Mod.SHR])) {
            this.numlock = false;
            this.numlockChanged = true;
          }
          if (!this.mods[Mod.ALT]) {
            this.capslockChanged = false;
            this.numlockChanged = false;
          }
          if (this.capslockChanged || this.numlockChanged) {
            this.lockCb(this.capslockChanged, this.numlockChanged);
          }
          this.transitionTo(item, KeyState.PRESSED);
          item.holdStartTime = now;
          item.lastRepeatTime = 0;
        }
        break;
      case KeyState.PRESSED:
        if (now - item.holdStartTime > KEY_HOLD_TIME) {
          this.transitionTo(item, KeyState.HOLD);
        } else if (!pressed) {
          this.transitionTo(item, KeyState.RELEASED);
        }
        break;
      case KeyState.HOLD:
        if (!pressed) {
          this.transitionTo(item, KeyState.RELEASED);
        } else if (now - item.holdStartTime > KEY_HOLD_TIME) {
          if (now - item.lastRepeatTime > 100) {
            this.transitionTo(item, KeyState.HOLD);
            item.lastRepeatTime = now;
          }
        }
        break;
      case KeyState.RELEASED: {
        const mod = item.entry!.mod;
        if (mod !== Mod.NONE) {
          this.mods[mod] = false;
        }
        item.entry = null;
        this.transitionTo(item, KeyState.IDLE);
        break;
      }
    }
  }

  private scanEntry(entry: KeyEntry, pressed: boolean, now: number) {
    const existing = this.list.find((i) => i.entry === entry);
    if (existing) {
      this.nextItemState(existing, pressed, now);
      return;
    }
    if (!pressed) {
      return;
    }
    const free = this.list.find((i) => i.entry === null);
    if (free) {
      free.entry = entry;
      free.state = KeyState.IDLE;
      this.nextItemState(free, pressed, now);
    }
  }

  /**
   * keyboard_process(): call often with the board's uptime in milliseconds. It only scans
   * when more than KEY_POLL_TIME ms have passed, like the firmware.
   */
  process(nowMs: number) {
    if (nowMs - this.lastProcessTime <= KEY_POLL_TIME) {
      return;
    }
    this.jsBits = 0xff;
    for (let col = 0; col < NUM_OF_COLS; col++) {
      let colValue = 0;
      for (let row = 0; row < NUM_OF_ROWS; row++) {
        const entry = KBD_ENTRIES[row][col];
        const pressed = this.held.has(entry.id);
        const rowBit = 1 << row;
        if (pressed) {
          if (col === 1 && row === 4) this.jsBits &= ~rowBit;
          colValue &= ~rowBit;
        } else {
          if (col === 1 && row === 4) this.jsBits |= rowBit;
          colValue |= rowBit;
        }
        this.scanEntry(entry, pressed, nowMs);
      }
      this.ioMatrix[col] = colValue;
    }
    BTN_ENTRIES.forEach((entry, b) => {
      const pressed = this.held.has(entry.id);
      if (b < 8) {
        if (pressed) this.ioMatrix[b] &= ~(1 << 7);
        else this.ioMatrix[b] |= 1 << 7;
      } else {
        const bit = 1 << (b - 8);
        if (pressed) this.jsBits &= ~bit;
        else this.jsBits |= bit;
      }
      this.scanEntry(entry, pressed, nowMs);
    });
    this.ioMatrix[8] = 0xff;
    this.lastProcessTime = nowMs;
  }
}
