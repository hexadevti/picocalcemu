/// <reference lib="webworker" />
/**
 * Runs the PicoCalc board off the UI thread, pacing simulated time against wall-clock time.
 */
import { type Board, getModule, isEspImage, LCD_HEIGHT, LCD_WIDTH, PicoCalc, PicoCalcP4, P4_ROM_URL, uf2Chip, type ModuleId } from '@picocalc/board';
import { FatError, type Fat32 } from '@picocalc/storage';
import { Card } from './card';
import { clearFlash, loadFlash, saveFlash } from './flash-store';
import type { FromWorker, FsOp, FsResult, ToWorker } from './protocol';

declare const self: DedicatedWorkerGlobalScope;

let board: Board | null = null;
let moduleId: ModuleId = 'pico';
let paused = false;
let audioEnabled = false;
/** Straight to the audio worklet, when the UI thread handed one over. */
let audioPort: MessagePort | null = null;
let speed = 1;
let lastFrame = -1;
let statCycles = 0;
let statSim = 0;
let statAt = 0;
let uartOut: number[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;

const SLICE_MS = 10;
/** Longest a boot waits for the SD card before starting without it. */
const CARD_WAIT_MS = 1500;
/** How far simulated time may lag the wall clock and still be caught up (see tick()). */
const MAX_BEHIND_MS = 20;
/**
 * Share of the worker's time the emulation may use when sizing the time scale. Not lower: a
 * firmware that paces itself (emu8, pico-386) loses real work, not just idle spin, to a slower
 * clock, so its load barely falls and the controller kept slowing it (Apple II on RP2040: 0.7 held
 * emu8 at 0.67 MHz on a host 1.4x slower than one that runs it at full clock under 0.85, which
 * holds 0.95 MHz; PoP on RP2350 dropped 12.6% of real time at 0.7, 7.9% at 0.85). Above ~0.9 the
 * dropped time and the slowdown both grow again.
 */
const HOST_BUDGET = 0.85;
/** Keep simulated time in step with the wall clock by stretching cycles (PicoCalc.timeScale). */
let realtimeClock = true;

function post(msg: FromWorker, transfer: Transferable[] = []) {
  self.postMessage(msg, transfer);
}

/** Name shown for the image in the running module's flash. */
let flashName = '';
let flashSaveTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Persists flash the firmware programs or erases itself (PicoMite options and saved programs,
 * MicroPython's filesystem), a second after the last write so a burst is saved once.
 */
function watchFlashWrites(b: Board, module: ModuleId) {
  b.onFlashWrite = () => {
    if (flashSaveTimer) clearTimeout(flashSaveTimer);
    flashSaveTimer = setTimeout(() => {
      flashSaveTimer = null;
      void saveFlash(module, b.flash, flashName);
    }, 1000);
  };
}

/** The ESP32-P4 boot ROM, fetched once. */
let p4Rom: Promise<Uint8Array> | null = null;
function loadP4Rom() {
  p4Rom ??= fetch(P4_ROM_URL).then(async (res) => {
    if (!res.ok) throw new Error(`ESP32-P4 ROM: ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  });
  p4Rom.catch(() => (p4Rom = null));
  return p4Rom;
}

async function boot(msg: ToWorker & { t: 'boot' }) {
  const b: Board =
    getModule(msg.module).chip === 'esp32p4'
      ? new PicoCalcP4({ module: msg.module, rom: await loadP4Rom() })
      : new PicoCalc({ module: msg.module });
  b.onUartByte = (byte) => uartOut.push(byte);
  b.onLed = (on) => post({ t: 'led', on });
  b.onBacklight = (lcd, keyboard) => post({ t: 'backlight', lcd, keyboard });
  b.onPowerOff = () => post({ t: 'power', on: false });
  b.southBridge.events.onShowBattery = (percent) => post({ t: 'battery-flash', percent });
  b.audio.enabled = audioEnabled;
  board = null;
  if (msg.fresh) await clearFlash(msg.module);
  const saved = msg.fresh ? null : await loadFlash(msg.module);
  if (saved) {
    b.loadFlash(saved.data);
  } else {
    b.loadFirmware(new Uint8Array(msg.firmware));
  }
  board = b;
  moduleId = msg.module;
  bootedFromSaved = !!saved;
  flashName = saved ? saved.name : msg.name;
  watchFlashWrites(b, msg.module);
  // Give the card a moment so firmware that probes it at boot finds it, but never hold the screen
  // hostage to it: copying the stock files onto a new card can take a minute. A card that is
  // ready later is inserted then, as on the real device.
  const card = await Promise.race([cardReady, new Promise<null>((r) => setTimeout(() => r(null), CARD_WAIT_MS))]);
  if (card) card.attach(b);
  else void cardReady.then((c) => board === b && c?.attach(b));
  lastFrame = -1;
  post({ t: 'booted', module: msg.module, firmware: saved ? saved.name : msg.name, fromFlash: !!saved });
  post({ t: 'power', on: true });
  post({ t: 'backlight', lcd: b.southBridge.lcdBacklight, keyboard: b.southBridge.keyboardBacklight });
  resetLine();
  schedule();
  tryAutoFlash();
}

/** Writes an image into the running module's flash, persists it and resets. */
async function flashImage(image: Uint8Array, name: string) {
  const b = board;
  if (!b) throw new Error('no board running');
  if (b instanceof PicoCalcP4 || isEspImage(image)) {
    if (!(b instanceof PicoCalcP4)) {
      throw new Error(`${name} is an ESP32 image: switch the core module to the ESP32-P4 to run it`);
    }
    if (!isEspImage(image)) {
      throw new Error(`${name} is not an ESP32-P4 image: the ${b.module.name} runs merged or app .bin files`);
    }
  }
  const chip = uf2Chip(image);
  if (chip === 'rp2350' && b.module.chip === 'rp2040') {
    throw new Error(`${name} is built for RP2350: switch the core module to a Pico 2 to run it (the ${b.module.name} needs RP2040 images)`);
  }
  if (chip === 'rp2040' && b.module.chip !== 'rp2040') {
    throw new Error(`${name} is built for RP2040: switch the core module to the Pico to run it (the ${b.module.name} needs RP2350 images)`);
  }
  b.loadFirmware(image);
  flashName = name;
  const persisted = await saveFlash(moduleId, b.flash, name);
  lastFrame = -1;
  post({ t: 'booted', module: moduleId, firmware: name, fromFlash: persisted });
  post({ t: 'power', on: true });
}

// ---- SD card ------------------------------------------------------------------------------

/** Reads a response body, reporting each chunk's size as it arrives. */
async function readBody(res: Response, onBytes: (n: number) => void): Promise<Uint8Array> {
  const len = Number(res.headers.get('content-length')) || 0;
  if (!res.body) {
    const data = new Uint8Array(await res.arrayBuffer());
    onBytes(data.length);
    return data;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    onBytes(value.length);
  }
  if (chunks.length === 1 && (!len || len === size)) return chunks[0];
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// The page says when it has finished drawing (photo, fonts, firmware): the stock files are only
// downloaded after that, so the progress screen never shows over a half-built page and the
// 18 MB download does not slow the page's own loading. A card that already exists opens at once.
let markUiReady!: () => void;
const uiReady = new Promise<void>((r) => (markUiReady = r));

/** Fills a freshly formatted card with the stock PicoCalc files, posting download progress. */
async function seedCard(fs: Fat32) {
  await uiReady;
  let index: { files: { path: string; size: number }[] };
  try {
    const res = await fetch('/seed/index.json');
    if (!res.ok) return;
    index = await res.json();
  } catch {
    return;
  }
  const total = index.files.reduce((n, f) => n + f.size, 0);
  let done = 0;
  let failed = 0;
  let lastPost = 0;
  const progress = (force = false) => {
    const now = performance.now();
    if (!force && now - lastPost < 100) return;
    lastPost = now;
    post({ t: 'seed', state: 'progress', done: Math.min(done, total), total, files: index.files.length, failed });
  };
  progress(true);

  // A few downloads at a time: the files are small, so one at a time is mostly round trips.
  // Writes stay one at a time (each writeFile runs to completion before the next await).
  const queue = index.files.slice();
  const worker = async () => {
    for (let f = queue.shift(); f; f = queue.shift()) {
      let got = 0;
      try {
        const url = '/seed/files/' + f.path.split('/').map(encodeURIComponent).join('/');
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await readBody(res, (n) => {
          got += n;
          done += n;
          progress();
        });
        const parent = f.path.split('/').slice(0, -1).join('/');
        if (parent) fs.mkdirs(parent);
        fs.writeFile(f.path, data);
      } catch (e) {
        failed++;
        console.warn('seed', f.path, e);
      }
      // Count the file as finished whatever its body length was (compressed, short or failed).
      done += f.size - got;
      progress();
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  post({ t: 'seed', state: 'done', done: total, total, files: index.files.length, failed });
}

// After the first download of the stock files (a new card), the Pico gets the PicoCalc
// bootloader from the card, so it starts at the firmware menu as a new device does.
// Only an RP2040 module running its default firmware (nothing saved in its flash) is flashed;
// if another module is running, it waits until the Pico is chosen (in this visit only).
const AUTO_FLASH = 'bootloader_pico.uf2';
let autoFlashPending = false;
/** Whether the running board came from saved flash (then it is never overwritten). */
let bootedFromSaved = false;

function tryAutoFlash() {
  if (!autoFlashPending) return;
  const b = board;
  if (!b || b.module.chip !== 'rp2040' || bootedFromSaved) return;
  autoFlashPending = false;
  fsChain = fsChain.then(async () => {
    const card = await cardReady;
    if (!card || board !== b || !card.stat(AUTO_FLASH)) return;
    try {
      await flashImage(card.readAll(AUTO_FLASH), AUTO_FLASH);
    } catch (e) {
      post({ t: 'error', message: `auto flash ${AUTO_FLASH}: ${e instanceof Error ? e.message : String(e)}` });
    }
  });
}

const cardReady: Promise<Card | null> = Card.open(async (fs) => {
  await seedCard(fs);
  autoFlashPending = true;
}).then(
  (card) => {
    queueMicrotask(tryAutoFlash);
    let lastActivity = 0;
    card.onChange = () => post({ t: 'card', info: card.info() });
    card.onActivity = (write) => {
      const now = performance.now();
      if (now - lastActivity > 80) {
        lastActivity = now;
        post({ t: 'sd-activity', write });
      }
    };
    setInterval(() => card.flushIdle(), 2000);
    post({ t: 'card', info: card.info() });
    return card;
  },
  (e) => {
    post({ t: 'error', message: `SD card unavailable: ${e instanceof Error ? e.message : String(e)}` });
    return null;
  },
);

async function fsCall(op: FsOp): Promise<{ result: FsResult; transfer?: Transferable[] }> {
  const card = await cardReady;
  if (!card) throw new Error('no SD card');
  switch (op.op) {
    case 'info':
      return { result: card.info() };
    case 'list':
      return { result: card.list(op.path) };
    case 'stat':
      return { result: card.stat(op.path) };
    case 'read': {
      const data = card.read(op.path, op.pos, op.len);
      const buf = data.slice().buffer;
      return { result: buf, transfer: [buf] };
    }
    case 'mkdirs':
      card.mkdirs(op.path);
      break;
    case 'unlink':
      card.unlink(op.path, !!op.recursive);
      break;
    case 'rename':
      card.rename(op.from, op.to);
      break;
    case 'openWrite':
      return { result: card.openWrite(op.path, op.size) };
    case 'write':
      return { result: card.write(op.handle, new Uint8Array(op.data)) };
    case 'close':
      card.close(op.handle, !!op.abort);
      break;
    case 'format':
      await card.format(op.seed ? seedCard : undefined);
      break;
    case 'imageRead': {
      const buf = card.readImage(op.pos, op.len).buffer as ArrayBuffer;
      return { result: buf, transfer: [buf] };
    }
    case 'importBegin':
      card.importBegin(op.size);
      break;
    case 'importWrite':
      card.importWrite(op.pos, new Uint8Array(op.data));
      break;
    case 'importEnd':
      card.importEnd();
      break;
    case 'flash': {
      const name = op.path.split('/').pop()!;
      await flashImage(card.readAll(op.path), name);
      return { result: name };
    }
  }
  post({ t: 'card', info: card.info() });
  return { result: undefined };
}

// File-manager calls run one at a time, in order.
let fsChain: Promise<unknown> = Promise.resolve();
function queueFs(id: number, op: FsOp) {
  fsChain = fsChain.then(async () => {
    try {
      const { result, transfer } = await fsCall(op);
      post({ t: 'fs-done', id, ok: true, result }, transfer ?? []);
    } catch (e) {
      post({
        t: 'fs-done',
        id,
        ok: false,
        error: e instanceof Error ? e.message : String(e),
        code: e instanceof FatError ? e.code : 'EIO',
      });
    }
  });
}

// The next tick runs through a MessageChannel: setTimeout(0) is clamped (4 ms when nested, more on
// some hosts), and those idle gaps added up to lost simulated time and audio dropouts.
const wake = new MessageChannel();
wake.port1.onmessage = () => tick();
let scheduled = false;

function schedule(delayMs = 0) {
  if (scheduled) return;
  scheduled = true;
  if (delayMs > 0) timer = setTimeout(tick, delayMs);
  else wake.port2.postMessage(null);
}

/**
 * Simulated time follows a line drawn on the wall clock (lineSim at lineWall, advancing at `speed`).
 * The board never runs ahead of it, so its pace is steady instead of bursting above real time to
 * catch up (which overfills the audio queue: the song speeds up and skips). It may fall at most
 * MAX_BEHIND_MS behind; beyond that the line moves back and the time is dropped.
 */
let lineWall = 0;
let lineSim = 0;

/** Key held through a 'bootLoader' reset, and the emulated time it is released at. */
const LOADER_KEY = 'up';
const LOADER_HOLD_MS = 1500;
let loaderKeyUntil: number | undefined;

function resetLine() {
  lineWall = performance.now();
  lineSim = board ? board.uptimeMs : 0;
}

function tick() {
  scheduled = false;
  timer = null;
  const b = board;
  if (!b) return;
  const now = performance.now();
  if (paused) {
    resetLine();
    schedule(20);
    return;
  }
  let wanted = lineSim + (now - lineWall) * speed - b.uptimeMs;
  if (wanted > MAX_BEHIND_MS) {
    lineSim -= wanted - MAX_BEHIND_MS;
    wanted = MAX_BEHIND_MS;
  }
  if (wanted < 0.25) {
    // Ahead of the line: sleep until it catches up.
    schedule(Math.max(1, -wanted / speed));
    return;
  }
  const t0 = performance.now();
  const simBefore = b.uptimeMs;
  const compileBefore = b.compileMs;
  let cycles = 0;
  try {
    // Run in short slices so the worker stays responsive to key events.
    for (let left = wanted; left > 0.01 && performance.now() - t0 < SLICE_MS * 2; left = wanted - (b.uptimeMs - simBefore)) {
      cycles += b.runFor(Math.min(SLICE_MS, left));
    }
  } catch (e) {
    post({ t: 'error', message: e instanceof Error ? `${e.message}\n${e.stack}` : String(e) });
    board = null;
    return;
  }
  const sim = b.uptimeMs - simBefore;
  if (loaderKeyUntil !== undefined && b.uptimeMs >= loaderKeyUntil) {
    loaderKeyUntil = undefined;
    b.keyUp(LOADER_KEY);
  }
  if (realtimeClock) {
    // JIT compiling is a one-off cost a slower CPU would not save (it only stretches boot, when
    // most of it happens): it is not load. (compileMs starts over when a P4's SoC is rebuilt.)
    const compile = Math.max(0, b.compileMs - compileBefore);
    adjustTimeScale(b, Math.max(0, performance.now() - t0 - compile), sim);
  }
  statCycles += cycles;
  statSim += sim;

  flush(b);

  if (now - statAt > 1000) {
    const span = now - (statAt || now) || 1000;
    post({
      t: 'stats',
      mhz: statCycles / span / 1000,
      realtime: statSim / span,
      uptimeMs: b.uptimeMs,
      clockMhz: b.cpuHz / b.timeScale / 1e6,
    });
    statCycles = 0;
    statSim = 0;
    statAt = now;
  }
  schedule();
}

let busyReal = 0;
let busySim = 0;
let windowAt = 0;
/** Window over which adjustTimeScale() measures the load (wall ms). */
const LOAD_WINDOW_MS = 250;
/**
 * Most the clock is ever slowed (CPU MHz = nominal / MAX_TIME_SCALE at worst). Part of what a
 * simulated ms costs does not shrink with the clock (JIT work, SD and flash I/O, timers, LCD), so
 * past some point slowing the CPU only makes the firmware crawl: a heavy stretch (boot, a flash)
 * drove the clock to 1 MHz and it took tens of seconds to climb back. Beyond the cap the board
 * runs below real time instead, and recovers as soon as the load passes. (pico-386 booting DOS:
 * x86 progress per wall second was about the same at /1 and /4 but halved at /8.)
 */
const MAX_TIME_SCALE = 4;
/**
 * Windows at the cap still over budget before the slowdown is given up as futile, and how long
 * (wall ms) the full clock is then kept. A slower clock only pays (in pacing: audio, timers) when it
 * reaches real time; when even the cap cannot, it just takes cycles from the firmware, so the board
 * runs at its real clock below real time, which gets more done (a heavy emulator, pico-386).
 */
const FUTILE_WINDOWS = 3;
const FUTILE_HOLD_MS = 5000;
let futileWindows = 0;
let futileUntil = 0;

/**
 * When the host cannot execute the CPU's cycles as fast as real hardware, charges each cycle more
 * simulated time so the board keeps wall-clock pace: the firmware sees a slower CPU instead of
 * slower time. Feedback on what matters, the wall time one simulated ms costs, aimed at
 * HOST_BUDGET over windows of LOAD_WINDOW_MS of wall time (of busy time, the windows of a mostly
 * idle worker lasted seconds, and recovery with them). Slows down quickly; near the budget it
 * speeds back up slowly, since a dip falls behind real time and the audio drops, but well under it
 * (the slowdown outlived its cause) it heads straight for ~90% of the budget.
 */
function adjustTimeScale(b: Board, realMs: number, simMs: number) {
  busyReal += realMs;
  busySim += simMs;
  const now = performance.now();
  if (!windowAt) windowAt = now;
  if (now - windowAt < LOAD_WINDOW_MS || busySim < 1) return;
  const load = (busyReal * speed) / busySim / HOST_BUDGET;
  busyReal = busySim = 0;
  windowAt = now;
  if (now < futileUntil) return;
  futileWindows = load > 1 && b.timeScale >= MAX_TIME_SCALE ? futileWindows + 1 : 0;
  if (futileWindows >= FUTILE_WINDOWS) {
    futileWindows = 0;
    futileUntil = now + FUTILE_HOLD_MS;
    b.timeScale = 1;
    return;
  }
  const f = load > 1 ? Math.min(load, 1.5) : load < 0.8 ? Math.max(load / 0.9, 0.7) : load ** 0.25;
  b.timeScale = Math.min(Math.max(b.timeScale * f, 1), MAX_TIME_SCALE);
}

const frameBuffer = new Uint32Array(LCD_WIDTH * LCD_HEIGHT);
let lastBacklight = -1;
let lastPower = true;

function flush(b: Board) {
  const frame = b.lcd.frameCounter;
  const bl = b.southBridge.lcdBacklight;
  if (frame !== lastFrame || bl !== lastBacklight || b.poweredOn !== lastPower) {
    lastFrame = frame;
    lastBacklight = bl;
    lastPower = b.poweredOn;
    b.renderLcd(frameBuffer);
    const copy = frameBuffer.slice().buffer;
    post({ t: 'frame', pixels: copy }, [copy]);
  }
  if (uartOut.length) {
    post({ t: 'uart', bytes: uartOut });
    uartOut = [];
  }
  if (audioEnabled) {
    const samples = b.audio.drain();
    if (samples.length) {
      if (audioPort) audioPort.postMessage(samples, [samples.buffer]);
      else post({ t: 'audio', samples }, [samples.buffer]);
    }
  }
}

self.onmessage = (ev: MessageEvent<ToWorker>) => {
  const msg = ev.data;
  switch (msg.t) {
    case 'uiReady':
      markUiReady();
      break;
    case 'boot':
      boot(msg).catch((e) => post({ t: 'error', message: String(e) }));
      break;
    case 'flash':
      flashImage(new Uint8Array(msg.image), msg.name).catch((e) =>
        post({ t: 'error', message: e instanceof Error ? e.message : String(e) }),
      );
      break;
    case 'fs':
      queueFs(msg.id, msg.op);
      break;
    case 'key':
      if (msg.down) board?.keyDown(msg.id);
      else board?.keyUp(msg.id);
      break;
    case 'releaseAll':
      board?.releaseAllKeys();
      break;
    case 'reset':
      board?.reset();
      post({ t: 'power', on: true });
      break;
    case 'bootLoader':
      if (!board) break;
      // The held-key set survives the reset, so the loader sees Up held while it starts. It is
      // let go after some emulated time, however slowly the host runs.
      board.keyDown(LOADER_KEY);
      board.reset();
      loaderKeyUntil = board.uptimeMs + LOADER_HOLD_MS;
      post({ t: 'power', on: true });
      break;
    case 'pause':
      paused = msg.paused;
      break;
    case 'uart':
      board?.feedUart(msg.bytes);
      break;
    case 'battery':
      board?.southBridge.setBattery(msg.percent, msg.charging);
      break;
    case 'audio':
      audioEnabled = msg.enabled;
      if (msg.port) audioPort = msg.port;
      if (board) {
        board.audio.enabled = msg.enabled;
        board.audio.drain();
      }
      break;
    case 'realtimeClock':
      realtimeClock = msg.on;
      if (!msg.on && board) board.timeScale = 1;
      break;
    case 'speed':
      speed = msg.factor;
      resetLine();
      break;
  }
};

post({ t: 'ready' });
