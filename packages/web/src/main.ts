import {
  keysForChar,
  LCD_HEIGHT,
  LCD_WIDTH,
  getModule,
  MODULES,
  PC_CODE_TO_COMBO,
  PC_CODE_TO_KEY,
  type ModuleId,
} from '@picocalc/board';
import type { FromWorker, ToWorker } from './protocol';
import { createCardUi } from './files';
import { buildKeyboard, layoutDevice, MODIFIERS } from './skin';
import { setupInstallHint } from './install';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const canvas = $<HTMLCanvasElement>('lcd');
const ctx = canvas.getContext('2d')!;
const image = ctx.createImageData(LCD_WIDTH, LCD_HEIGHT);
const device = $<HTMLDivElement>('device');
const keyboardEl = $<HTMLDivElement>('keyboard');
const led = $<HTMLSpanElement>('led');
const stats = $<HTMLDivElement>('stats');
const term = $<HTMLPreElement>('term');
const termIn = $<HTMLInputElement>('term-in');
const emuLog = $<HTMLPreElement>('emu-log');
const moduleSel = $<HTMLSelectElement>('module');

buildKeyboard(keyboardEl);
layoutDevice(canvas, led, $<HTMLButtonElement>('power'), $<HTMLDivElement>('vol-wheel'));

// Offline support (built site only: in development the service worker would serve stale modules).
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch((err) => console.warn('service worker:', err));
}
setupInstallHint();

const worker = new Worker(new URL('./emu.worker.ts', import.meta.url), { type: 'module' });
const send = (msg: ToWorker, transfer: Transferable[] = []) => worker.postMessage(msg, transfer);

// ---- Module selection & firmware ------------------------------------------------------

for (const m of MODULES) {
  const opt = document.createElement('option');
  opt.value = m.id;
  opt.textContent = m.emulated ? m.name : `${m.name} — coming soon`;
  opt.disabled = !m.emulated;
  moduleSel.append(opt);
}
let currentModule: ModuleId = (localStorage.getItem('picocalc.module') as ModuleId) || 'pico';
if (!MODULES.find((m) => m.id === currentModule && m.emulated)) currentModule = 'pico';
moduleSel.value = currentModule;

/** Firmware booted on a module whose flash has never been saved. */
const DEFAULT_FIRMWARE: Record<'rp2040' | 'rp2350' | 'esp32p4', string> = {
  rp2040: 'picocalc_helloworld.bin',
  rp2350: 'PicoMite_PICO2_V6.00.03_PicoCalc.uf2',
  esp32p4: 'PicoMultiLoader-v1.3.1-esp32p4-full.bin',
};
const firmwareCache = new Map<string, Promise<ArrayBuffer>>();

const chipFamily = (id: ModuleId) => {
  const { chip } = getModule(id);
  return chip === 'rp2040' || chip === 'esp32p4' ? chip : 'rp2350';
};

function loadDefaultFirmware(name: string) {
  let p = firmwareCache.get(name);
  if (!p) {
    p = fetch(`/firmware/${name}`).then((res) => {
      if (!res.ok) throw new Error(`/firmware/${name}: ${res.status}`);
      return res.arrayBuffer();
    });
    p.catch(() => firmwareCache.delete(name));
    firmwareCache.set(name, p);
  }
  return p;
}

/** Boots the selected module from its saved flash, or the default firmware (`fresh` erases the saved flash). */
async function boot(fresh = false) {
  const module = currentModule;
  const name = DEFAULT_FIRMWARE[chipFamily(module)];
  let firmware: ArrayBuffer;
  try {
    firmware = await loadDefaultFirmware(name);
  } catch (e) {
    logWrite(`[emulator] could not load the default firmware: ${(e as Error).message}\n`);
    return;
  }
  if (module !== currentModule) return; // switched again while loading
  term.textContent = '';
  const copy = firmware.slice(0);
  send({ t: 'boot', module, firmware: copy, name, fresh }, [copy]);
}

function selectModule(id: ModuleId) {
  currentModule = id;
  moduleSel.value = id;
  localStorage.setItem('picocalc.module', id);
}

moduleSel.addEventListener('change', () => {
  selectModule(moduleSel.value as ModuleId);
  void boot();
});

$<HTMLButtonElement>('erase-flash').addEventListener('click', () => {
  if (confirm("Erase this module's saved flash and boot the default firmware?")) boot(true);
});

$<HTMLButtonElement>('reset').addEventListener('click', () => send({ t: 'reset' }));
$<HTMLButtonElement>('boot-loader').addEventListener('click', () => send({ t: 'bootLoader' }));

let paused = false;
const pauseBtn = $<HTMLButtonElement>('pause');
pauseBtn.addEventListener('click', () => {
  paused = !paused;
  pauseBtn.textContent = paused ? 'Resume' : 'Pause';
  send({ t: 'pause', paused });
});

// ---- Battery ---------------------------------------------------------------------------

const bat = $<HTMLInputElement>('battery');
const charging = $<HTMLInputElement>('charging');
const sendBattery = () => {
  $<HTMLOutputElement>('bat-out').value = `${bat.value}%`;
  send({ t: 'battery', percent: Number(bat.value), charging: charging.checked });
};
bat.addEventListener('input', sendBattery);
charging.addEventListener('change', sendBattery);

// ---- Audio -----------------------------------------------------------------------------

let audioCtx: AudioContext | null = null;
let audioNode: AudioWorkletNode | null = null;
let gainNode: GainNode | null = null;
/** The worklet end of the worker's audio channel, until it is sent. */
let audioPortForWorker: MessagePort | null = null;
/** Worklet health over the last second, for the stats line. */
let audioStats = '';

// Volume thumbwheel: on the real PicoCalc it is an analog pot in front of the amplifier, so it
// scales the output here and never reaches the emulated firmware.
const VOL_KEY = 'picocalc.volume';
let volume = Math.min(1, Math.max(0, Number(localStorage.getItem(VOL_KEY) ?? 0.7) || 0));
const volWheel = $<HTMLDivElement>('vol-wheel');
const volOsd = $<HTMLDivElement>('vol-osd');
let volOsdTimer: ReturnType<typeof setTimeout> | undefined;
/** Perceptual taper: gain grows with the square of the wheel position. */
const volumeGain = () => volume * volume;
function setVolume(v: number, show = true) {
  volume = Math.min(1, Math.max(0, v));
  localStorage.setItem(VOL_KEY, String(volume));
  if (gainNode && audioCtx) gainNode.gain.setTargetAtTime(volumeGain(), audioCtx.currentTime, 0.02);
  const pct = Math.round(volume * 100);
  volWheel.setAttribute('aria-valuenow', String(pct));
  volWheel.style.setProperty('--roll', `${volume * 100}%`);
  $<HTMLSpanElement>('vol-fill').style.width = `${pct}%`;
  $<HTMLSpanElement>('vol-pct').textContent = `${pct}%`;
  volOsd.querySelector('.vol-icon')!.textContent = pct === 0 ? '🔇' : pct < 50 ? '🔉' : '🔊';
  if (!show) return;
  volOsd.hidden = false;
  clearTimeout(volOsdTimer);
  volOsdTimer = setTimeout(() => (volOsd.hidden = true), 1200);
}
setVolume(volume, false);

/** Device pixels of drag for the full 0-100% range. */
const VOL_DRAG_RANGE = 160;
let volDrag: { y: number; v: number } | null = null;
volWheel.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  e.stopPropagation();
  volWheel.setPointerCapture(e.pointerId);
  volDrag = { y: e.clientY, v: volume };
  volWheel.classList.add('dragging');
  setVolume(volume);
});
volWheel.addEventListener('pointermove', (e) => {
  if (!volDrag) return;
  setVolume(volDrag.v + (volDrag.y - e.clientY) / VOL_DRAG_RANGE);
});
const endVolDrag = () => {
  volDrag = null;
  volWheel.classList.remove('dragging');
};
volWheel.addEventListener('pointerup', endVolDrag);
volWheel.addEventListener('pointercancel', endVolDrag);
volWheel.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    setVolume(volume - Math.sign(e.deltaY) * 0.05);
  },
  { passive: false },
);
// Sound is on unless the user muted it. Browsers only let audio start from a user gesture, so it
// starts with the first click or key press anywhere on the page.
const audioBtn = $<HTMLButtonElement>('audio');
const SOUND_KEY = 'picocalc.sound';
let soundOn = localStorage.getItem(SOUND_KEY) !== 'off';
let audioStarting: Promise<void> | null = null;
function showSound() {
  audioBtn.textContent = soundOn ? '🔊 Mute' : '🔇 Unmute';
  audioBtn.title = soundOn ? 'Sound is on (volume: the wheel on the device\'s left edge)' : 'Sound is muted';
}
async function startAudio() {
  if (!audioCtx) {
    audioStarting ??= (async () => {
      const ac = new AudioContext({ sampleRate: 48000 });
      await ac.audioWorklet.addModule('/audio-worklet.js');
      audioNode = new AudioWorkletNode(ac, 'picocalc-audio', { outputChannelCount: [2] });
      gainNode = new GainNode(ac, { gain: volumeGain() });
      audioNode.connect(gainNode).connect(ac.destination);
      // Samples go from the worker straight to the worklet: relayed through this thread they
      // arrived in clumps whenever it was busy drawing.
      const ch = new MessageChannel();
      audioNode.port.postMessage({ port: ch.port1 }, [ch.port1]);
      audioPortForWorker = ch.port2;
      audioNode.port.onmessage = (e: MessageEvent<{ drops: number; skips: number; queueMs: number }>) => {
        const { drops, skips, queueMs } = e.data;
        audioStats = ` · audio ${queueMs.toFixed(0)} ms` + (drops ? ` · ${drops} dropouts` : '') + (skips ? ` · ${skips} skips` : '');
      };
      audioCtx = ac;
    })();
    await audioStarting;
  }
  if (!soundOn) return;
  await audioCtx!.resume();
  const port = audioPortForWorker;
  audioPortForWorker = null;
  send({ t: 'audio', enabled: true, ...(port ? { port } : {}) }, port ? [port] : []);
  showSound();
}
async function setSound(on: boolean) {
  soundOn = on;
  localStorage.setItem(SOUND_KEY, on ? 'on' : 'off');
  showSound();
  if (on) {
    await startAudio();
  } else {
    send({ t: 'audio', enabled: false });
    await audioCtx?.suspend();
  }
}
audioBtn.addEventListener('click', () => void setSound(!soundOn));
const firstGesture = (e: Event) => {
  if (e.target === audioBtn) return;
  if (soundOn && audioCtx?.state !== 'running') void startAudio();
};
for (const ev of ['pointerdown', 'keydown'] as const) window.addEventListener(ev, firstGesture, { capture: true });
showSound();

// ---- Terminal ----------------------------------------------------------------------------

const decoder = new TextDecoder();
function appendTo(pre: HTMLPreElement, text: string) {
  const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 4;
  pre.textContent += text.replace(/\r\n?/g, '\n');
  if (pre.textContent!.length > 200_000) pre.textContent = pre.textContent!.slice(-150_000);
  if (atBottom) pre.scrollTop = pre.scrollHeight;
}
/** Output of the emulated PicoCalc (UART0). */
function termWrite(text: string) {
  appendTo(term, text);
}
/** Messages from the emulator itself (firmware loading, SD card sync, errors). */
function logWrite(text: string) {
  appendTo(emuLog, text);
}
termIn.addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key === 'Enter') {
    const bytes = [...new TextEncoder().encode(termIn.value), 13];
    send({ t: 'uart', bytes });
    termIn.value = '';
  }
});
termIn.addEventListener('keyup', (e) => e.stopPropagation());
// The clear buttons sit in the <summary>: keep a click on them from toggling the box.
for (const [id, pre] of [['term-clear', term], ['emu-log-clear', emuLog]] as const) {
  $<HTMLButtonElement>(id).addEventListener('click', (e) => {
    e.preventDefault();
    pre.textContent = '';
  });
}

// ---- Keys ----------------------------------------------------------------------------------

const held = new Map<string, number>(); // key id -> hold count (PC + pointer may overlap)
function keyEls(id: string) {
  return device.querySelectorAll<HTMLElement>(`[data-key="${CSS.escape(id)}"]`);
}
function press(id: string) {
  const n = held.get(id) ?? 0;
  held.set(id, n + 1);
  if (n === 0) {
    send({ t: 'key', id, down: true });
    keyEls(id).forEach((el) => el.classList.add('down'));
  }
}
function release(id: string) {
  const n = held.get(id) ?? 0;
  if (n <= 1) {
    held.delete(id);
    if (n === 1) {
      send({ t: 'key', id, down: false });
      keyEls(id).forEach((el) => el.classList.remove('down'));
    }
  } else {
    held.set(id, n - 1);
  }
}
function releaseEverything() {
  for (const id of [...held.keys()]) {
    held.set(id, 1);
    release(id);
  }
  latched.clear();
  device.querySelectorAll('.latched').forEach((el) => el.classList.remove('latched'));
  send({ t: 'releaseAll' });
}

// On-screen: modifiers latch (tap Shift, then tap 1 => '!'); other keys press while held.
const latched = new Set<string>();
const pointerKeys = new Map<number, string>();

// Haptic tick for touch presses, like the click of a PicoCalc key. Android has the Vibration API.
// iOS Safari does not, but toggling a native switch control makes its own haptic tick, so a
// hidden one is clicked there instead.
let hapticLabel: HTMLLabelElement | null = null;
function haptic() {
  if (typeof navigator.vibrate === 'function') {
    navigator.vibrate(12);
    return;
  }
  if (!hapticLabel) {
    hapticLabel = document.createElement('label');
    hapticLabel.hidden = true;
    const sw = document.createElement('input');
    sw.type = 'checkbox';
    sw.setAttribute('switch', '');
    hapticLabel.append(sw);
    document.body.append(hapticLabel);
  }
  hapticLabel.click();
}

keyboardEl.addEventListener('pointerdown', (e) => {
  const el = (e.target as HTMLElement).closest<HTMLElement>('[data-key]');
  if (!el) return;
  e.preventDefault();
  if (e.pointerType !== 'mouse') haptic();
  // Plain focus() on purpose: preventScroll here, together with forcing window.scrollTo(0, 0) on
  // scroll, was tried for the phone layouts and broke the page on a real iPhone.
  device.focus();
  const id = el.dataset.key!;
  if (MODIFIERS.has(id)) {
    if (latched.has(id)) {
      latched.delete(id);
      el.classList.remove('latched');
      release(id);
    } else {
      latched.add(id);
      el.classList.add('latched');
      press(id);
    }
    return;
  }
  el.setPointerCapture(e.pointerId);
  pointerKeys.set(e.pointerId, id);
  press(id);
});
const endPointer = (e: PointerEvent) => {
  const id = pointerKeys.get(e.pointerId);
  if (!id) return;
  pointerKeys.delete(e.pointerId);
  release(id);
  // Release latched modifiers a little later so the south bridge sees the combination.
  if (latched.size) {
    setTimeout(() => {
      for (const m of latched) {
        release(m);
        keyEls(m).forEach((x) => x.classList.remove('latched'));
      }
      latched.clear();
    }, 60);
  }
};
keyboardEl.addEventListener('pointerup', endPointer);
keyboardEl.addEventListener('pointercancel', endPointer);

// Power button: a click is the power key (or powers a switched-off device on); holding it for a
// second resets the module.
const powerBtn = $<HTMLButtonElement>('power');
const POWER_HOLD_MS = 1000;
let powerHoldTimer: ReturnType<typeof setTimeout> | undefined;
/** Set when the hold fired, so the click that ends the press is not also a power key. */
let powerHeld = false;
powerBtn.addEventListener('pointerdown', (e) => {
  if (e.pointerType !== 'mouse') haptic();
  powerHeld = false;
  clearTimeout(powerHoldTimer);
  powerHoldTimer = setTimeout(() => {
    powerHeld = true;
    haptic();
    send({ t: 'reset' });
  }, POWER_HOLD_MS);
});
for (const ev of ['pointerup', 'pointercancel', 'pointerleave'] as const) {
  powerBtn.addEventListener(ev, () => clearTimeout(powerHoldTimer));
}
powerBtn.addEventListener('click', () => {
  if (powerHeld) powerHeld = false;
  // Switched off by the firmware: a press powers the device on again (a power-on reset).
  else if (device.classList.contains('off')) send({ t: 'reset' });
  else send({ t: 'key', id: 'power', down: true });
});
// Keys held while the module resets stay held, as on the real PicoCalc, where holding F5 or Up
// while powering on enters the bootloader's flasher. A mouse press must therefore not move the
// focus to the button: the device losing focus releases every held key.
powerBtn.addEventListener('mousedown', (e) => {
  e.preventDefault();
  focusDevice();
});
// A long press on a touch screen would otherwise open the context menu.
powerBtn.addEventListener('contextmenu', (e) => e.preventDefault());

// PC keyboard (when the device has focus)
device.tabIndex = 0;
const pcHeld = new Map<string, { keys: string[]; hidShift: boolean }>();
const SHIFTS = ['shift_l', 'shift_r'];
device.addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.code === 'KeyR') return; // allow reload
  // Printable characters are typed as the character itself (with the PicoCalc's own Shift where it
  // needs one), so '(' or ':' come out right whatever the PC layout puts them on.
  const chars = e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey ? keysForChar(e.key) : undefined;
  const combo = PC_CODE_TO_COMBO[e.code];
  // Windows takes Ctrl+Esc for the Start menu before the browser sees it, so Ctrl+` (the key
  // under Esc) stands in for Esc while Ctrl is held.
  const id = e.ctrlKey && e.code === 'Backquote' ? 'esc' : PC_CODE_TO_KEY[e.code];
  if (!chars && !combo && !id) return;
  e.preventDefault();
  if (e.repeat || pcHeld.has(e.code)) return;
  const keys = chars ?? (id === 'esc' ? undefined : combo) ?? [id];
  // A character on a PicoCalc base key that the PC types with Shift: hide the held Shift meanwhile.
  const hidShift = !!chars && !chars.includes('shift_l') && SHIFTS.some((k) => held.has(k));
  if (hidShift) for (const k of SHIFTS) if (held.has(k)) send({ t: 'key', id: k, down: false });
  pcHeld.set(e.code, { keys, hidShift });
  for (const key of keys) press(key);
});
device.addEventListener('keyup', (e) => {
  const entry = pcHeld.get(e.code);
  if (!entry) return;
  e.preventDefault();
  pcHeld.delete(e.code);
  for (const key of [...entry.keys].reverse()) release(key);
  if (entry.hidShift) for (const k of SHIFTS) if (held.has(k)) send({ t: 'key', id: k, down: true });
});
device.addEventListener('blur', () => {
  pcHeld.clear();
  releaseEverything();
});
window.addEventListener('blur', () => releaseEverything());

// ---- Worker messages --------------------------------------------------------------------

const card = createCardUi(send, logWrite);
const fwName = $<HTMLSpanElement>('fw-name');

/**
 * Resolves once the page is completely drawn: everything it loads (the device photo included),
 * its fonts, the first firmware, then two frames so the result is on screen. Never rejects.
 */
async function uiDrawn(firstBoot: Promise<unknown>) {
  const loaded = document.readyState === 'complete' ? null : new Promise((r) => window.addEventListener('load', r, { once: true }));
  const photo = new Image();
  photo.src = '/picocalc.webp';
  await Promise.allSettled([loaded, photo.decode(), document.fonts.ready, firstBoot]);
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
}

// ---- SD card download progress (first visit, or Format + restore stock files) ---------------
const seedOsd = $<HTMLDivElement>('seed-osd');
const seedTitle = $<HTMLDivElement>('seed-title');
const seedBar = $<HTMLDivElement>('seed-bar');
const seedFill = $<HTMLSpanElement>('seed-fill');
const seedText = $<HTMLDivElement>('seed-text');
let seedHideTimer: ReturnType<typeof setTimeout> | undefined;

/** Lays the overlay over the LCD; the LCD moves between layouts, so follow its box. */
function placeSeedOsd() {
  const r = canvas.getBoundingClientRect();
  if (!r.width) return;
  Object.assign(seedOsd.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
}
window.addEventListener('resize', () => !seedOsd.hidden && placeSeedOsd());

function showSeed(msg: Extract<FromWorker, { t: 'seed' }>) {
  const mb = (n: number) => (n / 1048576).toFixed(1);
  const pct = msg.total ? Math.round((msg.done / msg.total) * 100) : 100;
  clearTimeout(seedHideTimer);
  seedOsd.hidden = false;
  seedOsd.classList.remove('finished');
  placeSeedOsd();
  seedFill.style.width = `${pct}%`;
  seedBar.setAttribute('aria-valuenow', String(pct));
  if (msg.state === 'progress') {
    seedTitle.textContent = 'Downloading SD card…';
    seedText.textContent = `${mb(msg.done)} of ${mb(msg.total)} MB · ${pct}%`;
    return;
  }
  seedTitle.textContent = msg.failed ? 'SD card ready, with errors' : 'SD card ready';
  seedText.textContent = msg.failed
    ? `${msg.failed} of ${msg.files} files could not be downloaded (see Emulator log)`
    : `${msg.files} files · ${mb(msg.total)} MB`;
  if (msg.failed) logWrite(`[sd card] ${msg.failed} of ${msg.files} stock files failed to download; Format + restore stock files retries.\n`);
  // Fade out, then hide.
  seedHideTimer = setTimeout(() => {
    seedOsd.classList.add('finished');
    seedHideTimer = setTimeout(() => (seedOsd.hidden = true), 450);
  }, msg.failed ? 5000 : 1200);
}

worker.onmessage = (ev: MessageEvent<FromWorker>) => {
  const msg = ev.data;
  if (card.handle(msg)) return;
  switch (msg.t) {
    case 'booted':
      fwName.textContent = msg.firmware;
      fwName.title = msg.fromFlash ? 'Running from saved flash' : 'Default firmware (not saved)';
      break;
    case 'ready':
      void uiDrawn(boot().then(sendBattery)).then(() => send({ t: 'uiReady' }));
      break;
    case 'seed':
      showSeed(msg);
      break;
    case 'frame':
      image.data.set(new Uint8ClampedArray(msg.pixels));
      ctx.putImageData(image, 0, 0);
      break;
    case 'uart':
      termWrite(decoder.decode(new Uint8Array(msg.bytes), { stream: true }));
      break;
    case 'led':
      led.classList.toggle('blink', msg.on);
      break;
    case 'power':
      device.classList.toggle('off', !msg.on);
      led.classList.toggle('on', msg.on);
      break;
    case 'backlight': {
      // Keyboard backlight: legends glow with BK2
      device.style.setProperty('--kbd-glow', String(msg.keyboard / 255));
      break;
    }
    case 'battery-flash':
      device.classList.add('bat-flash');
      setTimeout(() => device.classList.remove('bat-flash'), 1200);
      break;
    case 'audio':
      audioNode?.port.postMessage(msg.samples, [msg.samples.buffer]);
      break;
    case 'stats':
      stats.textContent = `CPU ${msg.clockMhz.toFixed(0)} MHz · ${(msg.realtime * 100).toFixed(0)}% real-time · up ${(msg.uptimeMs / 1000).toFixed(1)} s${soundOn ? audioStats : ''}`;
      break;
    case 'error':
      stats.textContent = 'crashed';
      logWrite(`[emulator error] ${msg.message}\n`);
      break;
  }
};

// ---- Fullscreen with keyboard lock ---------------------------------------------------------
// In fullscreen, Chromium's Keyboard Lock passes system shortcuts (Ctrl+Esc, Alt+Tab, the Windows
// key…) to the page. Esc is locked too, so leaving takes a long press of Esc (or F11).
type KeyboardLock = { lock(codes?: string[]): Promise<void>; unlock(): void };
const kbLock = (navigator as unknown as { keyboard?: KeyboardLock }).keyboard;
$<HTMLButtonElement>('fullscreen').addEventListener('click', async () => {
  if (document.fullscreenElement) {
    await document.exitFullscreen();
    return;
  }
  await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
  await kbLock?.lock().catch(() => {});
});
document.addEventListener('fullscreenchange', () => {
  const on = !!document.fullscreenElement;
  document.body.classList.toggle('fullscreen', on);
  if (!on) kbLock?.unlock();
  focusDevice();
});

// Phones (iPhone Safari among them) may have no element fullscreen at all.
if (!document.fullscreenEnabled) $<HTMLButtonElement>('fullscreen').hidden = true;

// ---- Options sheet (small screens) ----------------------------------------------------------
// On a phone the device fills the screen and the side panel opens over it from this button; the
// CSS media query decides when the button and the sheet exist, so on wide screens this is inert.
const optionsBtn = $<HTMLButtonElement>('options-btn');
function showOptions(open: boolean) {
  document.body.classList.toggle('panel-open', open);
  optionsBtn.setAttribute('aria-expanded', String(open));
  if (open) $<HTMLElement>('panel').scrollTop = 0;
}
optionsBtn.addEventListener('click', () => showOptions(true));
$<HTMLButtonElement>('panel-close').addEventListener('click', () => showOptions(false));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.body.classList.contains('panel-open') && !help.open) showOptions(false);
});

// ---- Phone full screen ------------------------------------------------------------------------
// Phones only (the CSS media query shows the button): the device photo gives way to an LCD as wide
// as the screen and a keyboard stretched over the rest. Where the browser has element fullscreen,
// its own bars are hidden too.
const PHONE_FULL_KEY = 'picocalc.phoneFull';
const phoneFullBtn = $<HTMLButtonElement>('phone-full-btn');
function setPhoneFull(on: boolean) {
  document.body.classList.toggle('phone-full', on);
  phoneFullBtn.textContent = on ? '✕ Exit full screen' : '⛶ Full screen';
  phoneFullBtn.setAttribute('aria-pressed', String(on));
  localStorage.setItem(PHONE_FULL_KEY, on ? 'on' : 'off');
}
phoneFullBtn.addEventListener('click', () => {
  const on = !document.body.classList.contains('phone-full');
  setPhoneFull(on);
  if (!document.fullscreenEnabled) return;
  if (on && !document.fullscreenElement) {
    document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
  } else if (!on && document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  }
});
if (localStorage.getItem(PHONE_FULL_KEY) === 'on') setPhoneFull(true);

// ---- No text selection on the device ------------------------------------------------------------
// Dragging or double-clicking the screen must not select page text (CSS user-select alone does not
// stop a selection that starts on the canvas and lands on the panel, nor iOS's double-tap select).
const selectable = (t: EventTarget | null) => t instanceof Element && !!t.closest('.panel, .help');
document.addEventListener('selectstart', (e) => {
  if (!selectable(e.target)) e.preventDefault();
});
document.addEventListener('dblclick', (e) => {
  if (!selectable(e.target)) {
    e.preventDefault();
    getSelection()?.removeAllRanges();
  }
});
// Touches on the device (keys, LCD, volume wheel) are handled through pointer events, so their
// default action is cancelled: otherwise a double tap on a key opens the iOS text magnifier, and
// a double tap anywhere zooms. The power button is left out because it works through 'click',
// which a cancelled touch would not produce.
// The mouse equivalent: a press on the LCD must not begin a drag-selection.
for (const ev of ['touchstart', 'touchend'] as const) {
  device.addEventListener(
    ev,
    (e) => {
      if (!(e.target as Element).closest('.power-btn')) e.preventDefault();
    },
    { passive: false },
  );
}
canvas.addEventListener('mousedown', (e) => {
  e.preventDefault();
  focusDevice();
});

// ---- Layout debug (?debug in the URL) ---------------------------------------------------------
// Outlines the touch areas and prints the viewport numbers, for a screenshot from a real phone.
if (new URLSearchParams(location.search).has('debug')) {
  const style = document.createElement('style');
  style.textContent =
    '.key{outline:1px solid red!important}.vol-wheel,.power-btn,.stage{outline:1px solid cyan!important}' +
    '#dbg{position:fixed;left:4px;top:40%;z-index:99;font:10px/1.3 monospace;color:#0f0;background:#000c;' +
    'padding:4px;white-space:pre;pointer-events:none}' +
    '#dbg-probe{position:fixed;visibility:hidden;top:env(safe-area-inset-top);bottom:env(safe-area-inset-bottom);height:100dvh}';
  document.head.append(style);
  const box = document.createElement('div');
  box.id = 'dbg';
  const probe = document.createElement('div');
  probe.id = 'dbg-probe';
  document.body.append(box, probe);
  let lastTouch = '';
  document.addEventListener(
    'pointerdown',
    (e) => {
      const t = e.target as HTMLElement;
      lastTouch = `${Math.round(e.clientX)},${Math.round(e.clientY)} -> ${t.dataset?.key ?? t.id ?? t.className}`;
    },
    true,
  );
  const rect = (sel: string) => {
    const r = document.querySelector(sel)?.getBoundingClientRect();
    return r ? `${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)}` : '-';
  };
  setInterval(() => {
    const vv = window.visualViewport;
    const cs = getComputedStyle(probe);
    box.textContent = [
      `inner ${innerWidth}x${innerHeight} scroll ${Math.round(scrollX)},${Math.round(scrollY)}`,
      `vv ${vv ? `${Math.round(vv.width)}x${Math.round(vv.height)} off ${Math.round(vv.offsetLeft)},${Math.round(vv.offsetTop)} z${vv.scale.toFixed(2)}` : '-'}`,
      `screen ${screen.width}x${screen.height} dvh ${cs.height}`,
      `safe top ${cs.top} bottom ${cs.bottom}`,
      `standalone ${(navigator as unknown as { standalone?: boolean }).standalone ?? '-'} fs ${!!document.fullscreenElement}`,
      `stage ${rect('.stage')}`,
      `device ${rect('.device')}`,
      `lcd ${rect('#lcd')}`,
      `key q ${rect('[data-key="q"]')}`,
      `bar ${rect('.phone-bar')}`,
      `touch ${lastTouch}`,
    ].join('\n');
  }, 300);
}

// ---- Help -----------------------------------------------------------------------------------
// A modal <dialog>: the page behind it is inert, so keys don't reach the PicoCalc while it is open.
const help = $<HTMLDialogElement>('help');
$<HTMLButtonElement>('help-btn').addEventListener('click', () => help.showModal());
$<HTMLButtonElement>('help-close').addEventListener('click', () => help.close());
help.addEventListener('click', (e) => {
  // A click on the backdrop lands on the <dialog> itself, outside its content box.
  const r = help.getBoundingClientRect();
  const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
  if (e.target === help && !inside) help.close();
});
help.addEventListener('close', () => focusDevice());

// ---- Keyboard focus -------------------------------------------------------------------------
// The PicoCalc keyboard has focus by default; it goes back to it after any control in the side
// panel is used, except text fields (terminal input) and an open <select>.
function focusDevice() {
  device.focus({ preventScroll: true });
}
const keepsFocus = (el: Element | null) =>
  !!el &&
  (el instanceof HTMLTextAreaElement ||
    (el instanceof HTMLInputElement && !['button', 'checkbox', 'radio', 'range', 'file', 'submit', 'reset'].includes(el.type)) ||
    (el as HTMLElement).isContentEditable);
device.addEventListener('pointerdown', () => focusDevice());
document.addEventListener('click', (e) => {
  const t = e.target as Element;
  if (device.contains(t) || keepsFocus(t) || t.closest('select')) return;
  // After the click finishes (a file input's dialog keeps focus until it closes; 'change' below).
  setTimeout(() => {
    if (!keepsFocus(document.activeElement) && !(document.activeElement instanceof HTMLSelectElement)) focusDevice();
  });
});
document.addEventListener('change', (e) => {
  if (!keepsFocus(e.target as Element)) setTimeout(focusDevice);
});
// Typing with nothing focused (e.g. after clicking the page background) goes to the PicoCalc.
document.addEventListener('keydown', (e) => {
  if (document.activeElement && document.activeElement !== document.body) return;
  focusDevice();
  if (!device.dispatchEvent(new KeyboardEvent('keydown', e))) e.preventDefault();
});
window.addEventListener('focus', () => {
  if (!document.activeElement || document.activeElement === document.body) focusDevice();
});
focusDevice();
