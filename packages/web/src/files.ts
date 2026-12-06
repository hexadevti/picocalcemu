/**
 * SD card panel: file manager, uploads (picker + drag and drop), flashing firmware from the card,
 * whole-image export/import, and "receive from PC" through the relay (same protocol as pico-386:
 * the /send page streams {"t":"file",name,size,folder} + binary chunks + {"t":"end"}).
 */
import type { FatEntry } from '@picocalc/storage';
import type { CardInfo, FromWorker, FsOp, FsResult, ToWorker } from './protocol';
import { cleanName, extOf, FOLDERS, HEAD_BYTES, joinPath, MAX_UPLOAD, routeUpload, SNIFFED } from './routing';

const PIECE = 4 * 1024 * 1024;
const RECV_IDLE_MS = 10 * 60 * 1000;
const ACK_EVERY = 1024 * 1024;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

type Send = (msg: ToWorker, transfer?: Transferable[]) => void;

class FsError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

export function fmtSize(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function createCardUi(send: Send, log: (text: string) => void) {
  // ---- RPC ------------------------------------------------------------------------------
  let nextId = 1;
  const pending = new Map<number, { resolve: (r: FsResult) => void; reject: (e: Error) => void }>();
  function fs<T extends FsResult>(op: FsOp, transfer: Transferable[] = []): Promise<T> {
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (r: FsResult) => void, reject });
      send({ t: 'fs', id, op }, transfer);
    });
  }

  // ---- Elements ---------------------------------------------------------------------------
  const listEl = $<HTMLUListElement>('card-list');
  const pathEl = $<HTMLDivElement>('card-path');
  const infoEl = $<HTMLSpanElement>('card-info');
  const statusEl = $<HTMLDivElement>('card-status');
  const sdLed = $<HTMLSpanElement>('sd-led');
  const folderSel = $<HTMLSelectElement>('card-folder');
  const uploadIn = $<HTMLInputElement>('card-upload');
  const recvBtn = $<HTMLButtonElement>('card-recv');
  const recvBox = $<HTMLDivElement>('recv');

  let cwd = '';
  let info: CardInfo | null = null;

  for (const f of ['auto', ...FOLDERS]) {
    const o = document.createElement('option');
    o.value = f;
    o.textContent = f === 'auto' ? 'auto (by file type)' : f ? `${f}/` : '/ (root)';
    folderSel.append(o);
  }

  const setStatus = (text: string) => (statusEl.textContent = text);

  function showInfo(i: CardInfo) {
    info = i;
    const where = i.backend === 'opfs' ? 'saved in browser' : 'memory only';
    infoEl.textContent = i.error
      ? `unreadable (${i.error})`
      : `${fmtSize(i.freeBytes)} free of ${fmtSize(i.totalBytes)} · ${where}${i.inserted ? '' : ' · ejected'}`;
    infoEl.title = i.warning;
    if (i.warning) setStatus(i.warning);
  }

  // ---- Listing ---------------------------------------------------------------------------
  async function refresh() {
    let entries: FatEntry[];
    try {
      entries = await fs<FatEntry[]>({ op: 'list', path: cwd || '/' });
    } catch (e) {
      if (cwd) {
        cwd = '';
        return refresh();
      }
      listEl.replaceChildren();
      setStatus(String((e as Error).message));
      return;
    }
    entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true }));
    renderPath();
    const rows: HTMLLIElement[] = [];
    if (cwd) rows.push(row({ name: '..', dir: true, size: 0, mtime: 0 }, true));
    for (const e of entries) rows.push(row(e, false));
    listEl.replaceChildren(...rows);
  }

  function renderPath() {
    const parts = cwd ? cwd.split('/') : [];
    const crumbs: HTMLElement[] = [];
    const root = document.createElement('a');
    root.textContent = 'SD:';
    root.href = '#';
    root.onclick = (e) => {
      e.preventDefault();
      cwd = '';
      refresh();
    };
    crumbs.push(root);
    parts.forEach((p, i) => {
      const a = document.createElement('a');
      a.textContent = `/${p}`;
      a.href = '#';
      a.onclick = (e) => {
        e.preventDefault();
        cwd = parts.slice(0, i + 1).join('/');
        refresh();
      };
      crumbs.push(a);
    });
    pathEl.replaceChildren(...crumbs);
  }

  function button(label: string, title: string, fn: () => void) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.title = title;
    b.onclick = (e) => {
      e.stopPropagation();
      fn();
    };
    return b;
  }

  function row(e: FatEntry, up: boolean) {
    const li = document.createElement('li');
    li.className = e.dir ? 'dir' : 'file';
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = (e.dir ? '📁 ' : '') + e.name;
    const size = document.createElement('small');
    size.textContent = e.dir ? '' : fmtSize(e.size);
    const actions = document.createElement('span');
    actions.className = 'actions';
    const path = up ? cwd.split('/').slice(0, -1).join('/') : joinPath(cwd, e.name);
    if (e.dir) {
      li.onclick = () => {
        cwd = path;
        refresh();
      };
    } else {
      const ext = extOf(e.name);
      if (ext === 'uf2' || ext === 'bin') {
        actions.append(button('Flash', 'Write into the core module flash and reset', () => flash(path)));
      }
      actions.append(button('⬇', 'Download', () => download(path, e.size)));
    }
    if (!up) {
      actions.append(button('✎', 'Rename', () => rename(path, e.name)));
      actions.append(button('✕', 'Delete', () => remove(path, e)));
    }
    li.append(name, size, actions);
    return li;
  }

  // ---- Actions ---------------------------------------------------------------------------
  async function flash(path: string) {
    setStatus(`Flashing ${path}…`);
    try {
      const name = await fs<string>({ op: 'flash', path });
      setStatus(`Flashed ${name}; the module was reset.`);
    } catch (e) {
      setStatus(`Flash failed: ${(e as Error).message}`);
    }
  }

  async function download(path: string, size: number) {
    const parts: ArrayBuffer[] = [];
    try {
      for (let pos = 0; pos < size; pos += PIECE) {
        parts.push(await fs<ArrayBuffer>({ op: 'read', path, pos, len: Math.min(PIECE, size - pos) }));
        setStatus(`Reading ${path} ${Math.floor((100 * (pos + PIECE)) / Math.max(size, 1))}%`);
      }
    } catch (e) {
      setStatus(`Download failed: ${(e as Error).message}`);
      return;
    }
    saveBlob(new Blob(parts), path.split('/').pop()!);
    setStatus('');
  }

  async function rename(path: string, old: string) {
    const to = prompt(`Rename ${old} to (a path moves it):`, old);
    if (!to || to === old) return;
    const dest = to.includes('/') ? to.replace(/^\/+/, '') : joinPath(cwd, to);
    try {
      await fs({ op: 'rename', from: path, to: dest });
    } catch (e) {
      setStatus(`Rename failed: ${(e as Error).message}`);
    }
    refresh();
  }

  async function remove(path: string, e: FatEntry) {
    if (!confirm(`Delete ${path}${e.dir ? ' and everything in it' : ''}?`)) return;
    try {
      await fs({ op: 'unlink', path, recursive: e.dir });
    } catch (err) {
      setStatus(`Delete failed: ${(err as Error).message}`);
    }
    refresh();
  }

  /** Streams a File onto the card in pieces (the whole file is never held twice). */
  async function writeFile(path: string, file: Blob, onPct: (p: number) => void) {
    if (file.size > MAX_UPLOAD) throw new Error(`larger than ${fmtSize(MAX_UPLOAD)}`);
    const handle = await fs<number>({ op: 'openWrite', path, size: file.size });
    try {
      for (let pos = 0; pos < file.size; pos += PIECE) {
        const data = await file.slice(pos, pos + PIECE).arrayBuffer();
        await fs({ op: 'write', handle, data }, [data]);
        onPct(Math.floor((100 * Math.min(file.size, pos + PIECE)) / Math.max(1, file.size)));
      }
    } catch (e) {
      await fs({ op: 'close', handle, abort: true }).catch(() => {});
      throw e;
    }
    await fs({ op: 'close', handle });
  }

  async function folderFor(file: File) {
    if (folderSel.value !== 'auto') return folderSel.value;
    const head = SNIFFED.has(extOf(file.name)) ? new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer()) : undefined;
    return routeUpload(file.name, head);
  }

  async function upload(files: File[]) {
    let ok = 0;
    let last = '';
    for (const f of files) {
      const name = cleanName(f.name);
      if (!name) continue;
      const folder = await folderFor(f);
      const path = joinPath(folder, name);
      setStatus(`Uploading ${path}…`);
      try {
        await writeFile(path, f, (p) => setStatus(`Uploading ${path} ${p}%`));
        ok++;
        last = folder;
      } catch (e) {
        setStatus(`${name}: ${(e as Error).message}`);
        log(`[sd] upload of ${name} failed: ${(e as Error).message}\n`);
      }
    }
    if (ok) {
      setStatus(`Saved ${ok} file${ok > 1 ? 's' : ''} to ${last ? `${last}/` : 'the card root'}`);
      cwd = last;
    }
    refresh();
  }

  uploadIn.addEventListener('change', () => {
    const files = [...(uploadIn.files ?? [])];
    uploadIn.value = '';
    if (files.length) upload(files);
  });

  // ---- Folder trees (folder picker, dropped folders, synced PC folder) ------------------------
  /**
   * Copies a tree into the card folder `base`, keeping the relative paths. Files whose card copy
   * has the same size and is not older are skipped when `skipUnchanged` is set (folder sync).
   */
  async function uploadTree(tree: TreeItem[], base: string, label: string, skipUnchanged = false) {
    let ok = 0;
    let skipped = 0;
    let failed = 0;
    const total = tree.filter((t) => t.file).length;
    let n = 0;
    for (const item of tree) {
      const rel = cleanRel(item.rel);
      if (!rel) continue;
      const path = joinPath(base, rel);
      try {
        if (!item.file) {
          await fs({ op: 'mkdirs', path });
          continue;
        }
        const file = await item.file();
        n++;
        if (skipUnchanged) {
          const old = await fs<FatEntry | null>({ op: 'stat', path }).catch(() => null);
          // FAT keeps time in 2 s steps, so allow that much slack.
          if (old && !old.dir && old.size === file.size && old.mtime + 2000 >= file.lastModified) {
            skipped++;
            continue;
          }
        }
        setStatus(`${label} ${n}/${total}: ${path}`);
        await writeFile(path, file, (p) => setStatus(`${label} ${n}/${total}: ${path} ${p}%`));
        ok++;
      } catch (e) {
        failed++;
        log(`[sd] ${path}: ${(e as Error).message}\n`);
      }
    }
    const parts = [`${ok} file${ok === 1 ? '' : 's'} copied`];
    if (skipped) parts.push(`${skipped} unchanged`);
    if (failed) parts.push(`${failed} failed (see the terminal)`);
    setStatus(`${label}: ${parts.join(', ')} → SD:/${base}`);
    refresh();
  }

  // "Upload folder…": <input webkitdirectory> lists every file with its path under the chosen folder.
  const dirIn = $<HTMLInputElement>('card-upload-dir');
  dirIn.addEventListener('change', () => {
    const files = [...(dirIn.files ?? [])];
    dirIn.value = '';
    if (!files.length) return;
    const tree: TreeItem[] = files.map((f) => ({ rel: f.webkitRelativePath || f.name, file: async () => f }));
    void uploadTree(tree, cwd, 'Copying folder');
  });

  // "Sync PC folder…": remembers a folder picked with the File System Access API; each sync copies
  // new and changed files from it into a same-named folder on the card (PC → card only).
  const syncBtn = $<HTMLButtonElement>('card-sync');
  const syncAgain = $<HTMLButtonElement>('card-sync-again');
  const syncForget = $<HTMLButtonElement>('card-sync-forget');
  let synced: { dir: FileSystemDirectoryHandle; base: string } | null = null;
  const canPickDir = 'showDirectoryPicker' in window;
  if (!canPickDir) {
    syncBtn.disabled = true;
    syncBtn.title = 'Needs a Chromium-based browser (File System Access API); use "Upload folder…" instead';
  }
  function showSynced() {
    syncAgain.hidden = syncForget.hidden = !synced;
    syncAgain.textContent = synced ? `⟳ Sync ${synced.dir.name}` : '';
    syncAgain.title = synced ? `Copy new and changed files from the PC folder ${synced.dir.name} to SD:/${synced.base}` : '';
  }
  async function runSync() {
    if (!synced) return;
    const { dir, base } = synced;
    const perm = await (dir as SyncableDir).requestPermission?.({ mode: 'read' });
    if (perm && perm !== 'granted') {
      setStatus('No permission to read the PC folder.');
      return;
    }
    setStatus(`Scanning ${dir.name}…`);
    const tree: TreeItem[] = [];
    await walkHandle(dir, '', tree);
    await uploadTree(tree, base, `Syncing ${dir.name}`, true);
  }
  syncBtn.addEventListener('click', async () => {
    let dir: FileSystemDirectoryHandle;
    try {
      dir = await (window as unknown as { showDirectoryPicker(o?: object): Promise<FileSystemDirectoryHandle> }).showDirectoryPicker({
        id: 'picocalc-sd',
        mode: 'read',
      });
    } catch {
      return; // cancelled
    }
    const base = joinPath(cwd, cleanName(dir.name) || 'pc');
    synced = { dir, base };
    showSynced();
    await runSync();
  });
  syncAgain.addEventListener('click', () => void runSync());
  syncForget.addEventListener('click', () => {
    synced = null;
    showSynced();
    setStatus('PC folder forgotten (the files already on the card stay).');
  });
  showSynced();

  $<HTMLButtonElement>('card-mkdir').addEventListener('click', async () => {
    const name = cleanName(prompt('New folder name:') ?? '');
    if (!name) return;
    try {
      await fs({ op: 'mkdirs', path: joinPath(cwd, name) });
    } catch (e) {
      setStatus(`New folder failed: ${(e as Error).message}`);
    }
    refresh();
  });

  $<HTMLButtonElement>('card-export').addEventListener('click', async () => {
    const i = await fs<CardInfo>({ op: 'info' });
    const parts: ArrayBuffer[] = [];
    try {
      for (let pos = 0; pos < i.imageBytes; pos += PIECE) {
        parts.push(await fs<ArrayBuffer>({ op: 'imageRead', pos, len: PIECE }));
        setStatus(`Exporting image ${Math.floor((100 * (pos + PIECE)) / i.imageBytes)}%`);
      }
    } catch (e) {
      setStatus(`Export failed: ${(e as Error).message}`);
      return;
    }
    saveBlob(new Blob(parts), 'picocalc-sd.img');
    setStatus('Image exported. Write it to a real card with dd or Raspberry Pi Imager.');
  });

  const importIn = $<HTMLInputElement>('card-import');
  importIn.addEventListener('change', async () => {
    const file = importIn.files?.[0];
    importIn.value = '';
    if (!file) return;
    if (!confirm(`Replace the whole SD card with ${file.name} (${fmtSize(file.size)})?`)) return;
    try {
      await fs({ op: 'importBegin', size: file.size });
      for (let pos = 0; pos < file.size; pos += PIECE) {
        const data = await file.slice(pos, pos + PIECE).arrayBuffer();
        await fs({ op: 'importWrite', pos, data }, [data]);
        setStatus(`Importing ${Math.floor((100 * Math.min(file.size, pos + PIECE)) / file.size)}%`);
      }
    } catch (e) {
      setStatus(`Import failed: ${(e as Error).message}`);
    } finally {
      await fs({ op: 'importEnd' }).catch(() => {});
    }
    cwd = '';
    setStatus(info?.error ? `Imported, but: ${info.error}` : 'Image imported.');
    refresh();
  });

  $<HTMLButtonElement>('card-format').addEventListener('click', async () => {
    const seed = confirm('Erase the SD card?\n\nOK: format and restore the stock PicoCalc files\nCancel: keep the card');
    if (!seed) return;
    setStatus('Formatting…');
    try {
      await fs({ op: 'format', seed: true });
      setStatus('Card formatted and restored.');
    } catch (e) {
      setStatus(`Format failed: ${(e as Error).message}`);
    }
    cwd = '';
    refresh();
  });

  // ---- Drag and drop onto the device or the card panel -----------------------------------
  function dropTarget(el: HTMLElement) {
    el.addEventListener('dragover', (e) => {
      if (!e.dataTransfer?.types.includes('Files')) return;
      e.preventDefault();
      el.classList.add('drop-over');
    });
    el.addEventListener('dragleave', (e) => {
      if (e.relatedTarget && el.contains(e.relatedTarget as Node)) return;
      el.classList.remove('drop-over');
    });
    el.addEventListener('drop', (e) => {
      el.classList.remove('drop-over');
      const dt = e.dataTransfer;
      const files = [...(dt?.files ?? [])];
      if (!files.length) return;
      e.preventDefault();
      // Entries must be taken synchronously, inside the drop event.
      const entries = [...(dt?.items ?? [])].map((it) => it.webkitGetAsEntry?.() ?? null);
      if (!entries.some((en) => en?.isDirectory)) {
        upload(files);
        return;
      }
      // Folders keep their structure under the card folder shown in the list; loose files dropped
      // alongside go there too (not to the auto folder), so the whole drop lands together.
      void (async () => {
        setStatus('Scanning the dropped folder…');
        const tree: TreeItem[] = [];
        for (const en of entries) if (en) await walkEntry(en, '', tree);
        await uploadTree(tree, cwd, 'Copying');
      })();
    });
  }
  dropTarget($('device'));
  dropTarget($('card'));

  // ---- Receive from PC (relay) -------------------------------------------------------------
  interface Incoming {
    name: string;
    size: number;
    folder: string | null; // null: decide from the first chunk (UF2 family)
    path: string;
    handle: number | null;
    got: number;
    acked: number;
    bad: string;
  }
  interface Room {
    ws: WebSocket;
    code: string;
    idle: ReturnType<typeof setTimeout> | undefined;
    chain: Promise<void>;
    cur: Incoming | null;
  }
  let recv: Room | null = null;

  const recvStatus = (text: string) => {
    const el = recvBox.querySelector<HTMLElement>('.recv-status');
    if (el) el.textContent = text;
  };
  const touch = (r: Room) => {
    clearTimeout(r.idle);
    r.idle = setTimeout(recvStop, RECV_IDLE_MS);
  };

  function newCode() {
    const r = crypto.getRandomValues(new Uint8Array(5));
    return [...r].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
  }

  function recvStart() {
    recvStop();
    const code = newCode();
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/api/relay/${code}?role=recv`);
    ws.binaryType = 'arraybuffer';
    const room: Room = { ws, code, idle: undefined, chain: Promise.resolve(), cur: null };
    recv = room;
    const link = `${location.origin}/send.html?c=${code}`;
    recvBox.hidden = false;
    recvBox.innerHTML = '';
    const codeEl = document.createElement('div');
    codeEl.className = 'recv-code';
    codeEl.textContent = code;
    const how = document.createElement('div');
    how.className = 'hint';
    how.append('On a PC, open ');
    const a = document.createElement('a');
    a.href = link;
    a.target = '_blank';
    a.textContent = `${location.host}/send.html`;
    how.append(a, ' and enter this code.');
    const st = document.createElement('div');
    st.className = 'recv-status';
    recvBox.append(codeEl, how, st);
    recvBtn.textContent = 'Stop receiving';
    recvStatus('Connecting…');
    touch(room);
    const reply = (o: object) => {
      try {
        ws.send(JSON.stringify(o));
      } catch {
        /* closed */
      }
    };
    ws.onopen = () => recvStatus('Waiting for the PC…');
    ws.onclose = () => {
      if (recv === room) recvStatus('Connection closed. Press "Receive from PC" again for a new code.');
    };
    ws.onmessage = (e) => {
      if (recv !== room) return;
      touch(room);
      room.chain = room.chain.then(() => recvMsg(room, e.data, reply)).catch((err) => console.warn('recv', err));
    };
  }

  async function openIncoming(c: Incoming, head?: Uint8Array) {
    const folder = c.folder ?? routeUpload(c.name, head);
    c.folder = folder;
    c.path = joinPath(folder, c.name);
    c.handle = await fs<number>({ op: 'openWrite', path: c.path, size: c.size });
  }

  async function recvMsg(room: Room, data: string | ArrayBuffer, reply: (o: object) => void) {
    if (recv !== room) return;
    const c = room.cur;
    if (typeof data !== 'string') {
      const b = new Uint8Array(data);
      if (!c) return;
      if (c.bad) {
        // keep /send moving to its end, which gets the error
        c.got += b.length;
        reply({ t: 'ack', got: c.got });
        return;
      }
      if (c.got + b.length > c.size) {
        c.bad = 'more data than announced';
        return;
      }
      try {
        if (c.handle === null) await openIncoming(c, b);
        await fs({ op: 'write', handle: c.handle!, data: b.slice().buffer }, []);
      } catch (err) {
        c.bad = (err as Error).message;
        return;
      }
      c.got += b.length;
      // acked once written, so /send never runs more than its window ahead of the card
      if (c.got - c.acked >= ACK_EVERY || c.got === c.size) {
        c.acked = c.got;
        reply({ t: 'ack', got: c.got });
      }
      recvStatus(`Receiving ${c.name} ${Math.floor((100 * c.got) / Math.max(1, c.size))}%`);
      return;
    }
    let m: { t: string; on?: boolean; name?: string; size?: number; folder?: string };
    try {
      m = JSON.parse(data);
    } catch {
      return;
    }
    if (m.t === 'peer') {
      recvStatus(m.on ? 'PC connected. Drop files on the /send page.' : 'Waiting for the PC…');
    } else if (m.t === 'file') {
      if (c?.handle != null) {
        room.cur = null;
        await fs({ op: 'close', handle: c.handle, abort: true }).catch(() => {});
      }
      const name = cleanName(m.name ?? '');
      const size = Number(m.size) || 0;
      const inc: Incoming = { name: name || '?', size, folder: null, path: '', handle: null, got: 0, acked: 0, bad: '' };
      room.cur = inc;
      if (!name || size < 0 || size > MAX_UPLOAD) {
        inc.bad = size > MAX_UPLOAD ? `larger than ${fmtSize(MAX_UPLOAD)}` : 'bad name';
        reply({ t: 'ack', got: 0 });
        return;
      }
      const asked = m.folder ?? 'auto';
      if (asked !== 'auto' && FOLDERS.includes(asked)) inc.folder = asked;
      else if (!SNIFFED.has(extOf(name))) inc.folder = routeUpload(name);
      try {
        // A .uf2/.bin waits for its first chunk to pick its module's apps folder; empty files open now.
        if (inc.folder !== null || size === 0) await openIncoming(inc);
        reply({ t: 'ack', got: 0 }); // tells /send this side acks: it then keeps under its window
      } catch (err) {
        inc.bad = (err as Error).message;
        reply({ t: 'error', name, msg: inc.bad });
        return;
      }
      recvStatus(`Receiving ${name} 0%`);
    } else if (m.t === 'end' && c) {
      room.cur = null;
      if (c.handle !== null) await fs({ op: 'close', handle: c.handle, abort: !!c.bad || c.got !== c.size }).catch(() => {});
      if (c.bad || c.got !== c.size) {
        reply({ t: 'error', name: c.name, msg: c.bad || 'incomplete file' });
        recvStatus(`${c.name}: ${c.bad || 'incomplete file'}`);
        return;
      }
      reply({ t: 'saved', name: c.name, path: c.path });
      recvStatus(`Saved ${c.path}`);
      log(`[sd] received ${c.path} (${fmtSize(c.size)})\n`);
      cwd = c.folder ?? '';
      refresh();
    }
  }

  function recvStop() {
    const room = recv;
    if (!room) return;
    recv = null;
    clearTimeout(room.idle);
    room.ws.onclose = null;
    try {
      room.ws.close();
    } catch {
      /* already closed */
    }
    recvBox.hidden = true;
    recvBtn.textContent = 'Receive from PC';
    // a file cut off halfway is not kept
    room.chain.then(async () => {
      const c = room.cur;
      room.cur = null;
      if (c?.handle != null) await fs({ op: 'close', handle: c.handle, abort: true }).catch(() => {});
    });
  }

  recvBtn.addEventListener('click', () => (recv ? recvStop() : recvStart()));

  // ---- Worker messages -------------------------------------------------------------------
  let ledTimer: ReturnType<typeof setTimeout> | undefined;
  let loaded = false;
  function handle(msg: FromWorker): boolean {
    switch (msg.t) {
      case 'fs-done': {
        const p = pending.get(msg.id);
        if (!p) return true;
        pending.delete(msg.id);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new FsError(msg.error, msg.code));
        return true;
      }
      case 'card':
        showInfo(msg.info);
        if (!loaded) {
          loaded = true;
          refresh();
        }
        return true;
      case 'sd-activity':
        sdLed.classList.add(msg.write ? 'write' : 'read');
        clearTimeout(ledTimer);
        ledTimer = setTimeout(() => sdLed.classList.remove('read', 'write'), 120);
        return true;
    }
    return false;
  }

  return { handle, refresh, upload };
}

/** One entry of a folder tree to copy: a file (with a lazy getter) or, without `file`, a folder. */
interface TreeItem {
  rel: string;
  file?: () => Promise<File>;
}

type SyncableDir = FileSystemDirectoryHandle & {
  requestPermission?(o: { mode: 'read' }): Promise<PermissionState>;
  values(): AsyncIterable<FileSystemHandle>;
};

/** Cleans every segment of a relative path for FAT; null for hidden (dot) files and folders. */
export function cleanRel(rel: string): string | null {
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  if (!parts.length || parts.some((p) => p.startsWith('.'))) return null;
  const clean = parts.map(cleanName);
  return clean.every(Boolean) ? clean.join('/') : null;
}

async function walkEntry(entry: FileSystemEntry, prefix: string, out: TreeItem[]) {
  const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
  if (entry.name.startsWith('.')) return;
  if (entry.isFile) {
    const fe = entry as FileSystemFileEntry;
    out.push({ rel, file: () => new Promise<File>((res, rej) => fe.file(res, rej)) });
    return;
  }
  out.push({ rel });
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  // readEntries returns the listing in batches (100 at a time in Chrome) until an empty one.
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
    if (!batch.length) break;
    for (const child of batch) await walkEntry(child, rel, out);
  }
}

async function walkHandle(dir: FileSystemDirectoryHandle, prefix: string, out: TreeItem[]) {
  for await (const h of (dir as SyncableDir).values()) {
    if (h.name.startsWith('.')) continue;
    const rel = prefix ? `${prefix}/${h.name}` : h.name;
    if (h.kind === 'file') {
      out.push({ rel, file: () => (h as FileSystemFileHandle).getFile() });
    } else {
      out.push({ rel });
      await walkHandle(h as FileSystemDirectoryHandle, rel, out);
    }
  }
}

function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
