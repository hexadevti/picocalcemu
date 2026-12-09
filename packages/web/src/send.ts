/**
 * Desktop side of "send from PC" (port of pico-386 send.js). Joins the emulator's room through the
 * /api/relay worker and streams files to it, one at a time:
 *   {"t":"file",name,size,folder}  then binary chunks  then {"t":"end"}
 * The emulator answers {"t":"saved",name,path} or {"t":"error",name,msg} for each file, and
 * {"t":"ack",got} as it writes, so this side never runs more than WINDOW bytes ahead.
 * It also browses the card: {"t":"list",path} is answered with {"t":"listing",path,entries|error}.
 */
import { MAX_UPLOAD } from './folders';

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

const autoOpt = new Option('folder for its file type', 'auto');
const hereOpt = new Option('this folder: SD:/', 'here');
folderSel.append(autoOpt, hereOpt);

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
      if (m.on) list(cwd);
      else cardEl.hidden = true;
    } else if (m.t === 'listing') showListing(m as unknown as Listing);
    else if (m.t === 'ack') acked = Number(m.got) || 0;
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
    queue.push({ file: f, folder: folderSel.value === 'here' ? cwd : 'auto', li, info, fill });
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
    list(r.path.split('/').slice(0, -1).join('/')); // show it where it landed
  } else {
    li.className = 'err';
    info.textContent = r.msg || 'failed';
    if (!peerOn) throw new Error('peer gone'); // keep it queued; resumes when the emulator is back
  }
}

// ---- card browser ----
interface Listing {
  path: string;
  entries?: { name: string; dir: boolean; size: number }[];
  error?: string;
}
const cardEl = $<HTMLElement>('#card');
const crumbsEl = $<HTMLSpanElement>('#crumbs');
const entriesEl = $<HTMLUListElement>('#entries');
const cardMsg = $<HTMLDivElement>('#card-msg');
let cwd = '';
let listTimer: ReturnType<typeof setTimeout> | undefined;

function fmtSize(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function list(path: string) {
  if (!open()) return;
  ws!.send(JSON.stringify({ t: 'list', path }));
  clearTimeout(listTimer);
  // An emulator page from before the card browser never answers.
  listTimer = setTimeout(() => {
    cardEl.hidden = false;
    entriesEl.replaceChildren();
    cardMsg.textContent = 'The emulator did not send its file list: reload the emulator page to update it.';
  }, 3000);
}
$('#reload').addEventListener('click', () => list(cwd));

function enter(path: string) {
  // Opening a folder sends there; back at the root, files go by type again.
  folderSel.value = path ? 'here' : 'auto';
  list(path);
}

function showListing(l: Listing) {
  clearTimeout(listTimer);
  cardEl.hidden = false;
  if (l.error) {
    cardMsg.textContent = l.error;
    if (l.path) enter(''); // the folder went away
    return;
  }
  cwd = l.path;
  hereOpt.textContent = `this folder: SD:/${cwd}`;
  if (!cwd && folderSel.value === 'here') hereOpt.textContent = 'this folder: SD:/ (root)';
  cardMsg.textContent = l.entries!.length ? '' : 'This folder is empty.';
  const crumbs: HTMLElement[] = [];
  const parts = cwd ? cwd.split('/') : [];
  const crumb = (text: string, path: string) => {
    const a = document.createElement('a');
    a.href = '#';
    a.textContent = text;
    a.onclick = (e) => {
      e.preventDefault();
      enter(path);
    };
    crumbs.push(a);
  };
  crumb('SD:', '');
  parts.forEach((p, i) => crumb(`/${p}`, parts.slice(0, i + 1).join('/')));
  crumbsEl.replaceChildren(...crumbs);
  const rows: HTMLLIElement[] = [];
  const row = (name: string, dir: boolean, size: string, path: string) => {
    const li = document.createElement('li');
    li.className = dir ? 'dir' : 'file';
    const n = document.createElement('span');
    n.textContent = name;
    const s = document.createElement('small');
    s.textContent = size;
    li.append(n, s);
    if (dir) li.onclick = () => enter(path);
    rows.push(li);
  };
  if (cwd) row('..', true, '', parts.slice(0, -1).join('/'));
  const sorted = [...l.entries!].sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  for (const e of sorted) row(e.name, e.dir, e.dir ? '' : fmtSize(e.size), cwd ? `${cwd}/${e.name}` : e.name);
  entriesEl.replaceChildren(...rows);
}

const pre = new URLSearchParams(location.search).get('c');
if (pre) {
  codeIn.value = pre.toUpperCase();
  connect();
} else codeIn.focus();
