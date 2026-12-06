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
let speed = 1;
let lastFrame = -1;
let lastTick = 0;
let statCycles = 0;
let statSim = 0;
let statAt = 0;
let uartOut: number[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;

const SLICE_MS = 10;
/** Longest a boot waits for the SD card before starting without it. */
const CARD_WAIT_MS = 1500;
const MAX_CATCHUP_MS = 50;
/** Share of the worker's time the emulation may use when sizing the time scale. */
const HOST_BUDGET = 0.8;
/** Keep simulated time in step with the wall clock by stretching cycles (PicoCalc.timeScale). */
let realtimeClock = true;
/** Smoothed host throughput, simulated cycles per wall-clock millisecond. */
let hostRate = 0;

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
  lastTick = performance.now();
  schedule();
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

async function seedCard(fs: Fat32) {
  let index: { files: { path: string; size: number }[] };
  try {
    const res = await fetch('/seed/index.json');
    if (!res.ok) return;
    index = await res.json();
  } catch {
    return;
  }
  for (const f of index.files) {
    try {
      const url = '/seed/files/' + f.path.split('/').map(encodeURIComponent).join('/');
      const res = await fetch(url);
      if (!res.ok) continue;
      const data = new Uint8Array(await res.arrayBuffer());
      const parent = f.path.split('/').slice(0, -1).join('/');
      if (parent) fs.mkdirs(parent);
      fs.writeFile(f.path, data);
    } catch (e) {
      console.warn('seed', f.path, e);
    }
  }
}

const cardReady: Promise<Card | null> = Card.open(seedCard).then(
  (card) => {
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

function schedule() {
  if (timer === null) {
    timer = setTimeout(tick, 0);
  }
}

function tick() {
  timer = null;
  const b = board;
  if (!b) return;
  const now = performance.now();
  let wanted = (now - lastTick) * speed;
  lastTick = now;
  if (paused) {
    schedule();
    return;
  }
  wanted = Math.min(Math.max(wanted, 1), MAX_CATCHUP_MS);
  const t0 = performance.now();
  const simBefore = b.uptimeMs;
  let cycles = 0;
  try {
    // Run in short slices so the worker stays responsive to key events.
    while (b.uptimeMs - simBefore < wanted && performance.now() - t0 < SLICE_MS * 2) {
      cycles += b.runFor(Math.min(SLICE_MS, wanted));
    }
  } catch (e) {
    post({ t: 'error', message: e instanceof Error ? `${e.message}\n${e.stack}` : String(e) });
    board = null;
    return;
  }
  const real = performance.now() - t0;
  if (realtimeClock) adjustTimeScale(b, cycles, real);
  statCycles += cycles;
  statSim += b.uptimeMs - simBefore;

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

/**
 * When the host cannot execute the CPU's cycles as fast as real hardware, charges each cycle more
 * simulated time so the board keeps wall-clock pace: the firmware sees a slower CPU instead of
 * slower time. Sized from the measured throughput, with headroom for the rest of the worker.
 */
function adjustTimeScale(b: Board, cycles: number, realMs: number) {
  if (realMs < 2) return;
  const rate = cycles / realMs;
  hostRate = hostRate ? hostRate * 0.8 + rate * 0.2 : rate;
  const needed = (b.cpuHz / 1000) * speed; // cycles per wall ms at full clock
  const target = Math.max(1, needed / (hostRate * HOST_BUDGET));
  // Move gradually so a burst of sleep (cheap cycles) does not swing the clock around.
  b.timeScale = b.timeScale * 0.7 + target * 0.3;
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
      post({ t: 'audio', samples }, [samples.buffer]);
    }
  }
}

self.onmessage = (ev: MessageEvent<ToWorker>) => {
  const msg = ev.data;
  switch (msg.t) {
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
      break;
  }
};

post({ t: 'ready' });
