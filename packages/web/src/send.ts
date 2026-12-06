/**
 * Desktop side of "send from PC" (port of pico-386 send.js). Joins the emulator's room through the
 * /api/relay worker and streams files to it, one at a time:
 *   {"t":"file",name,size,folder}  then binary chunks  then {"t":"end"}
 * The emulator answers {"t":"saved",name,path} or {"t":"error",name,msg} for each file, and
 * {"t":"ack",got} as it writes, so this side never runs more than WINDOW bytes ahead.
 */
import { FOLDERS, MAX_UPLOAD } from './folders';

const $ = <T extends HTMLElement>(s: string) => document.querySelector(s) as T;
const CHUNK = 256 * 1024;
const HIGH_WATER = 4 * 1024 * 1024;
const WINDOW = 8 * 1024 * 1024;

interface Job {
  file: File;
  folder: string;
  li: HTMLLIElement;
  info: HTMLElement;
  fill: HTMLElement;
}
type Reply = { t: 'saved'; path: string } | { t: 'error'; msg?: string };

let ws: WebSocket | null = null;
let peerOn = false;
let busy = false;
let waiter: ((r: Reply) => void) | null = null;
let acked = -1; // what the emulator has written of this file; -1: it doesn't ack
const queue: Job[] = [];

const codeIn = $<HTMLInputElement>('#code');
const stateEl = $<HTMLSpanElement>('#state');
const drop = $<HTMLDivElement>('#drop');
const pick = $<HTMLButtonElement>('#pick');
const filesIn = $<HTMLInputElement>('#files');
const folderSel = $<HTMLSelectElement>('#folder');

for (const f of ['auto', ...FOLDERS]) {
  const o = document.createElement('option');
  o.value = f;
  o.textContent = f === 'auto' ? 'auto (by file type)' : f ? `${f}/` : '/ (root)';
  folderSel.append(o);
}

function setState(text: string, cls = '') {
  stateEl.textContent = text;
  stateEl.className = cls;
}
function setReady(on: boolean) {
  peerOn = on;
  drop.setAttribute('aria-disabled', on ? 'false' : 'true');
  pick.disabled = !on;
  if (on) pump();
}

codeIn.addEventListener('input', () => {
  codeIn.value = codeIn.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
});
codeIn.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') connect();
});
$('#connect').addEventListener('click', connect);

function connect() {
  const code = codeIn.value.trim().toUpperCase();
  if (!/^[A-HJ-NP-Z2-9]{5}$/.test(code)) {
    setState('That is not a valid code', 'off');
    codeIn.focus();
    return;
  }
  if (ws) {
    ws.onclose = null;
    ws.close();
  }
  setReady(false);
  setState('Connecting…');
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const sock = new WebSocket(`${proto}//${location.host}/api/relay/${code}?role=send`);
  ws = sock;
  sock.binaryType = 'arraybuffer';
  sock.onmessage = (e) => {
    if (typeof e.data !== 'string') return;
    let m: { t: string; on?: boolean; got?: number; path?: string; msg?: string };
    try {
      m = JSON.parse(e.data);
    } catch {
      return;
    }
    if (m.t === 'peer') {
      setState(m.on ? 'Connected' : 'Emulator not connected', m.on ? 'on' : 'off');
      setReady(!!m.on);
      if (!m.on && waiter) waiter({ t: 'error', msg: 'The emulator went away' });
    } else if (m.t === 'ack') acked = Number(m.got) || 0;
    else if ((m.t === 'saved' || m.t === 'error') && waiter) waiter(m as Reply);
  };
  sock.onclose = () => {
    setState('Disconnected', 'off');
    setReady(false);
    ws = null;
    if (waiter) waiter({ t: 'error', msg: 'Disconnected' });
  };
  try {
    history.replaceState(null, '', `?c=${code}`);
  } catch {
    /* ignore */
  }
}

// ---- file picking ----
pick.addEventListener('click', () => filesIn.click());
filesIn.addEventListener('change', () => {
  enqueue([...(filesIn.files ?? [])]);
  filesIn.value = '';
});
for (const ev of ['dragenter', 'dragover'] as const) {
  document.addEventListener(ev, (e) => {
    e.preventDefault();
    if (peerOn) drop.classList.add('over');
  });
}
for (const ev of ['dragleave', 'drop'] as const) {
  document.addEventListener(ev, (e) => {
    e.preventDefault();
    if (ev === 'dragleave' && e.relatedTarget) return;
    drop.classList.remove('over');
    if (ev === 'drop' && peerOn) enqueue([...(e.dataTransfer?.files ?? [])]);
  });
}

function enqueue(files: File[]) {
  for (const f of files) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = f.name;
    const info = document.createElement('small');
    info.textContent = 'queued';
    const bar = document.createElement('div');
    bar.className = 'bar';
    const fill = document.createElement('i');
    bar.append(fill);
    li.append(name, info, bar);
    $('#list').prepend(li);
    if (f.size > MAX_UPLOAD) {
      li.className = 'err';
      info.textContent = 'too big (512 MB max)';
      continue;
    }
    queue.push({ file: f, folder: folderSel.value, li, info, fill });
  }
  pump();
}

async function pump() {
  if (busy) return;
  busy = true;
  try {
    while (queue.length && peerOn && ws && ws.readyState === WebSocket.OPEN) {
      try {
        await sendOne(queue[0]);
        queue.shift();
      } catch {
        break;
      }
    }
  } finally {
    busy = false;
  }
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const open = () => !!ws && ws.readyState === WebSocket.OPEN;

async function sendOne(job: Job) {
  const { file, li, info, fill } = job;
  info.textContent = 'sending';
  const done = new Promise<Reply>((res) => (waiter = res));
  try {
    acked = -1;
    ws!.send(JSON.stringify({ t: 'file', name: file.name, size: file.size, folder: job.folder }));
    for (let i = 0; i < 100 && acked < 0 && open(); i++) await pause(20); // 2 s for the first ack
    for (let off = 0; off < file.size; off += CHUNK) {
      while (ws && ws.bufferedAmount > HIGH_WATER) await pause(20);
      while (open() && peerOn && acked >= 0 && off - acked > WINDOW) await pause(20);
      if (!open()) break;
      ws!.send(await file.slice(off, off + CHUNK).arrayBuffer());
      fill.style.width = `${Math.round((100 * Math.min(file.size, off + CHUNK)) / file.size)}%`;
    }
    if (open()) ws!.send('{"t":"end"}');
  } catch (e) {
    waiter?.({ t: 'error', msg: String(e) });
  }
  const r = await done;
  waiter = null;
  fill.style.width = '100%';
  if (r.t === 'saved') {
    li.className = 'ok';
    info.textContent = `→ ${r.path}`;
  } else {
    li.className = 'err';
    info.textContent = r.msg || 'failed';
    if (!peerOn) throw new Error('peer gone'); // keep it queued; resumes when the emulator is back
  }
}

const pre = new URLSearchParams(location.search).get('c');
if (pre) {
  codeIn.value = pre.toUpperCase();
  connect();
} else codeIn.focus();
