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
  esp32p4: 'emu8_picocalc_p4.bin',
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
      audioCtx = ac;
    })();
    await audioStarting;
  }
  if (!soundOn) return;
  await audioCtx!.resume();
  send({ t: 'audio', enabled: true });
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

keyboardEl.addEventListener('pointerdown', (e) => {
  const el = (e.target as HTMLElement).closest<HTMLElement>('[data-key]');
  if (!el) return;
  e.preventDefault();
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

$<HTMLButtonElement>('power').addEventListener('click', () => send({ t: 'key', id: 'power', down: true }));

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

worker.onmessage = (ev: MessageEvent<FromWorker>) => {
  const msg = ev.data;
  if (card.handle(msg)) return;
  switch (msg.t) {
    case 'booted':
      fwName.textContent = msg.firmware;
      fwName.title = msg.fromFlash ? 'Running from saved flash' : 'Default firmware (not saved)';
      break;
    case 'ready':
      void boot().then(sendBattery);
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
      stats.textContent = `CPU ${msg.clockMhz.toFixed(0)} MHz · ${(msg.realtime * 100).toFixed(0)}% real-time · up ${(msg.uptimeMs / 1000).toFixed(1)} s`;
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
