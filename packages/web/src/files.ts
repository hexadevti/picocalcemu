/**
 * SD card panel: file manager, uploads (picker + drag and drop), flashing firmware from the card,
 * whole-image export/import, and "receive from PC" through the relay (same protocol as pico-386:
 * the /send page streams {"t":"file",name,size,folder} + binary chunks + {"t":"end"}).
 */
import type { FatEntry } from '@picocalc/storage';
import type { CardInfo, FromWorker, FsOp, FsResult, ToWorker } from './protocol';
import { cleanName, extOf, joinPath, MAX_UPLOAD, routeUpload, SNIFFED } from './routing';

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
  const uploadIn = $<HTMLInputElement>('card-upload');
  const recvBtn = $<HTMLButtonElement>('card-recv');
  const recvBox = $<HTMLDivElement>('recv');

  let cwd = '';
  let info: CardInfo | null = null;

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
        li.dataset.fw = path;
        li.classList.toggle('running', isRunning(path));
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

  // ---- Running firmware ------------------------------------------------------------------
  // The worker reports only the running image's file name, so the card path it was flashed from is
  // remembered per module (across reloads too); without one, any image with that name is marked.
  const FW_PATH_KEY = 'picocalc.fwpath.';
  let runningName = '';
  let runningPath: string | null = null;
  let flashingPath: string | null = null;
  const baseName = (p: string) => p.split('/').pop()!;
  function isRunning(path: string) {
    return runningPath ? path === runningPath : !!runningName && baseName(path) === runningName;
  }
  function onBooted(module: string, firmware: string) {
    if (flashingPath && baseName(flashingPath) === firmware) {
      localStorage.setItem(FW_PATH_KEY + module, flashingPath);
    }
    flashingPath = null;
    const saved = localStorage.getItem(FW_PATH_KEY + module);
    runningName = firmware;
    runningPath = saved && baseName(saved) === firmware ? saved : null;
    for (const li of listEl.querySelectorAll<HTMLElement>('li[data-fw]')) {
      li.classList.toggle('running', isRunning(li.dataset.fw!));
    }
  }

  // ---- Actions ---------------------------------------------------------------------------
  async function flash(path: string) {
    flashingPath = path;
    setStatus(`Flashing ${path}…`);
    try {
      const name = await fs<string>({ op: 'flash', path });
      setStatus(`Flashed ${name}; the module was reset.`);
    } catch (e) {
      flashingPath = null;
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

  /** Uploads files into the card folder open in the file browser. */
  async function upload(files: File[]) {
    let ok = 0;
    const folder = cwd;
    for (const f of files) {
      const name = cleanName(f.name);
      if (!name) continue;
      const path = joinPath(folder, name);
      setStatus(`Uploading ${path}…`);
      try {
        await writeFile(path, f, (p) => setStatus(`Uploading ${path} ${p}%`));
        ok++;
      } catch (e) {
        setStatus(`${name}: ${(e as Error).message}`);
        log(`[sd] upload of ${name} failed: ${(e as Error).message}\n`);
      }
    }
    if (ok) {
      setStatus(`Saved ${ok} file${ok > 1 ? 's' : ''} to ${folder ? `${folder}/` : 'the card root'}`);
    }
    refresh();
  }

  // "Upload…" opens a small menu: a browser picker takes either files or one folder, never both.
  const uploadBtn = $<HTMLButtonElement>('card-upload-btn');
  const uploadPop = $<HTMLElement>('card-upload-pop');
  function showUploadMenu(open: boolean) {
    uploadPop.hidden = !open;
    uploadBtn.setAttribute('aria-expanded', String(open));
  }
  uploadBtn.addEventListener('click', () => showUploadMenu(uploadPop.hidden));
  $<HTMLButtonElement>('card-upload-files').addEventListener('click', () => {
    showUploadMenu(false);
    uploadIn.click();
  });
  $<HTMLButtonElement>('card-upload-folder').addEventListener('click', () => {
    showUploadMenu(false);
    $<HTMLInputElement>('card-upload-dir').click();
  });
  document.addEventListener('pointerdown', (e) => {
    if (!uploadPop.hidden && !(e.target as Element).closest('.upload-menu')) showUploadMenu(false);
  });
  uploadPop.parentElement!.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !uploadPop.hidden) {
      e.stopPropagation();
      showUploadMenu(false);
      uploadBtn.focus();
    }
  });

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
  async function uploadTree(
    tree: TreeItem[],
    base: string,
    label: string,
    skipUnchanged = false,
    onProgress?: (n: number, total: number) => void,
  ) {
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
        onProgress?.(n, total);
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
    if (failed) parts.push(`${failed} failed (see the emulator log)`);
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

  // "Sync PC folder…": links a PC folder (File System Access API) with the card folder open when it
  // was picked, and syncs both ways: files missing on one side are copied there (so an empty PC
  // folder receives the whole card folder), a file changed on one side replaces the other copy, and
  // a file or folder deleted on one side since the last sync is deleted on the other (unless that
  // copy was changed meanwhile: then it is copied back). The link and what the last sync saw are
  // kept in IndexedDB, so deletions are still recognised after a reload.
  const syncBtn = $<HTMLButtonElement>('card-sync');
  const syncAgain = $<HTMLButtonElement>('card-sync-again');
  const syncForget = $<HTMLButtonElement>('card-sync-forget');
  /** Per file (lower-case card path relative to base): sizes and times both sides had after the last sync. */
  type SyncMark = { size: number; pc: number; card: number };
  /** `last`: the outcome of the last sync (shown again after a reload). */
  /**
   * `fails`: files the last attempt could not copy or delete (key → what both sides looked like
   * then). Auto sync leaves them alone until one side changes; a clicked sync tries them again.
   * Kept for the session only.
   */
  type SyncLink = {
    dir: FileSystemDirectoryHandle;
    base: string;
    marks: Map<string, SyncMark>;
    dirs: Set<string>;
    last?: SyncResult;
    fails?: Map<string, string>;
  };
  let synced: SyncLink | null = null;
  let syncing = false;
  const canPickDir = 'showDirectoryPicker' in window;
  if (!canPickDir) {
    syncBtn.disabled = true;
    syncBtn.title = 'Needs Chrome or Edge (File System Access API); use "Upload… → Folder…" instead';
  }
  function showSynced(progress?: string) {
    syncAgain.hidden = syncForget.hidden = autoLabel.hidden = !synced;
    syncBtn.disabled = syncing || !canPickDir;
    syncAgain.disabled = syncForget.disabled = syncing;
    syncAgain.classList.toggle('syncing', syncing);
    if (!synced) return;
    syncAgain.textContent = syncing
      ? `⟳ Syncing ${synced.dir.name}${progress ? ` ${progress}` : ''}…`
      : needsClick
        ? `⟳ Sync ${synced.dir.name} (click to allow)`
        : `⟳ Sync ${synced.dir.name}`;
    syncAgain.title = `Sync the PC folder ${synced.dir.name} with SD:/${synced.base} both ways (new, changed and deleted files)`;
  }

  /** Every file and folder under the card folder `base`, keyed by lower-case relative path. */
  async function scanCard(base: string, rel: string, files: Map<string, { rel: string; e: FatEntry }>, dirs: Map<string, string>) {
    let entries: FatEntry[];
    try {
      entries = await fs<FatEntry[]>({ op: 'list', path: base ? (rel ? `${base}/${rel}` : base) : rel });
    } catch (e) {
      // Only a linked folder that does not exist yet reads as empty; any other failure (no card,
      // unreadable FAT) must stop the sync, or every file would look deleted on the card.
      if (!rel && (e as FsError).code === 'ENOENT') return;
      throw e;
    }
    for (const e of entries) {
      if (e.name === '.' || e.name === '..' || e.name.startsWith('.')) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.dir) {
        dirs.set(r.toLowerCase(), r);
        await scanCard(base, r, files, dirs);
      } else files.set(r.toLowerCase(), { rel: r, e });
    }
  }

  async function pcDirFor(root: FileSystemDirectoryHandle, rel: string) {
    let d = root;
    for (const part of rel.split('/').filter(Boolean)) d = await d.getDirectoryHandle(part, { create: true });
    return d;
  }

  /** Copies a card file into the PC folder; returns the PC copy's time. */
  async function cardToPc(root: FileSystemDirectoryHandle, cardPath: string, rel: string, size: number, onPct: (p: number) => void) {
    const slash = rel.lastIndexOf('/');
    const d = await pcDirFor(root, slash < 0 ? '' : rel.slice(0, slash));
    const fh = await d.getFileHandle(rel.slice(slash + 1), { create: true });
    const w = await (fh as FileSystemFileHandle & { createWritable(): Promise<FileSystemWritableFileStream> }).createWritable();
    try {
      for (let pos = 0; pos < size; pos += PIECE) {
        await w.write(await fs<ArrayBuffer>({ op: 'read', path: cardPath, pos, len: Math.min(PIECE, size - pos) }));
        onPct(Math.floor((100 * Math.min(size, pos + PIECE)) / Math.max(1, size)));
      }
      await w.close();
    } catch (e) {
      await w.abort().catch(() => {});
      throw e;
    }
    return (await fh.getFile()).lastModified;
  }

  async function removePc(root: FileSystemDirectoryHandle, rel: string) {
    const slash = rel.lastIndexOf('/');
    let d = root;
    for (const part of (slash < 0 ? '' : rel.slice(0, slash)).split('/').filter(Boolean)) d = await d.getDirectoryHandle(part);
    await d.removeEntry(rel.slice(slash + 1));
  }

  type Plan = { k: string; dirn: 'toCard' | 'toPc' | 'delCard' | 'delPc' | null; pc?: { rel: string; file: File }; card?: { rel: string; e: FatEntry } };

  /** Syncs the linked folders. `auto`: started by the watcher, so it stays quiet when nothing changed. */
  async function runSync(auto = false) {
    if (!synced || syncing) return;
    const link = synced;
    const { dir, base, marks } = link;
    const d = dir as SyncableDir;
    if (auto) {
      // No user gesture here, so permission can only be checked, not asked for.
      if ((await d.queryPermission?.({ mode: 'readwrite' })) !== 'granted') {
        if (!needsClick) {
          needsClick = true;
          showSynced();
        }
        return;
      }
    } else {
      const perm = await d.requestPermission?.({ mode: 'readwrite' });
      if (perm && perm !== 'granted') {
        setStatus('No permission to read and write the PC folder.');
        return;
      }
    }
    needsClick = false;
    syncing = true;
    let shown = false; // the "syncing" look is only switched on once there is work (auto mode)
    const busy = (progress?: string) => {
      shown = true;
      showSynced(progress);
    };
    if (!auto) {
      busy();
      setStatus(`Scanning ${dir.name} and SD:/${base}…`);
    }
    let toCard = 0;
    let toPc = 0;
    let delCard = 0;
    let delPc = 0;
    let same = 0;
    let failed = 0;
    try {
      const pcItems: TreeItem[] = [];
      await walkHandle(dir, '', pcItems);
      const pcFiles = new Map<string, { rel: string; file: File }>();
      const pcDirs = new Map<string, string>();
      for (const it of pcItems) {
        const rel = cleanRel(it.rel);
        if (!rel) continue;
        if (it.file) pcFiles.set(rel.toLowerCase(), { rel, file: await it.file() });
        else pcDirs.set(rel.toLowerCase(), rel);
      }
      const cardFiles = new Map<string, { rel: string; e: FatEntry }>();
      const cardDirs = new Map<string, string>();
      await scanCard(base, '', cardFiles, cardDirs);

      // ---- Plan ----
      // Folders: one missing on a side was deleted there if the last sync saw it, else it is new.
      const mkCardDirs: string[] = [];
      const mkPcDirs: string[] = [];
      const dropPcDirs: string[] = [];
      const dropCardDirs: string[] = [];
      for (const [k, rel] of pcDirs) if (!cardDirs.has(k)) (link.dirs.has(k) ? dropPcDirs : mkCardDirs).push(rel);
      for (const [k, rel] of cardDirs) if (!pcDirs.has(k)) (link.dirs.has(k) ? dropCardDirs : mkPcDirs).push(rel);
      const plan: Plan[] = [];
      for (const k of [...new Set([...pcFiles.keys(), ...cardFiles.keys()])].sort()) {
        const pc = pcFiles.get(k);
        const card = cardFiles.get(k);
        const mark = marks.get(k);
        let dirn: Plan['dirn'];
        if (pc && !card) {
          // Gone from the card: deleted there if the last sync had it and the PC copy is untouched.
          const untouched = mark && pc.file.size === mark.size && pc.file.lastModified === mark.pc;
          dirn = untouched ? 'delPc' : 'toCard';
        } else if (card && !pc) {
          const untouched = mark && card.e.size === mark.size && card.e.mtime === mark.card;
          dirn = untouched ? 'delCard' : 'toPc';
        } else {
          const p = pc!.file;
          const c = card!.e;
          const pcChanged = mark ? p.size !== mark.size || p.lastModified !== mark.pc : true;
          const cardChanged = mark ? c.size !== mark.size || c.mtime !== mark.card : true;
          if (!mark && p.size === c.size) dirn = null; // first sync: same size, take it as the same file
          else if (pcChanged && cardChanged) dirn = p.lastModified >= c.mtime ? 'toCard' : 'toPc';
          else dirn = pcChanged ? 'toCard' : cardChanged ? 'toPc' : null;
        }
        plan.push({ k, dirn, pc, card });
      }
      // Files that failed last time and look the same are not retried (and not logged again) by
      // auto sync: a file too big for the card would otherwise fail every few seconds.
      const fails = (link.fails ??= new Map());
      if (!auto) fails.clear();
      const sig = (x: Plan) => `${x.dirn}:${x.pc?.file.size}:${x.pc?.file.lastModified}:${x.card?.e.size}:${x.card?.e.mtime}`;
      for (const k of [...fails.keys()]) if (!pcFiles.has(k) && !cardFiles.has(k)) fails.delete(k);
      const stuck = (x: Plan) => !!x.dirn && fails.get(x.k) === sig(x);
      const work = plan.filter((x) => x.dirn && !stuck(x));
      if (!work.length && !mkCardDirs.length && !mkPcDirs.length && !dropPcDirs.length && !dropCardDirs.length) {
        for (const x of plan) if (!x.dirn) marks.set(x.k, { size: x.pc!.file.size, pc: x.pc!.file.lastModified, card: x.card!.e.mtime });
        if (!auto) {
          link.last = { at: Date.now(), auto, summary: `already in sync (${plan.length} files)` };
          setStatus(syncResultText(link));
        }
        return;
      }

      // Safety: a whole side emptied at once (wrong card, folder moved away) is not taken as
      // "delete everything on the other side" without asking.
      const wipeCard = plan.length > 1 && plan.every((x) => x.dirn === 'delCard');
      const wipePc = plan.length > 1 && plan.every((x) => x.dirn === 'delPc');
      if (wipeCard || wipePc) {
        const where = wipeCard ? `SD:/${base || ''}` : `the PC folder ${dir.name}`;
        const msg = `${wipeCard ? `The PC folder ${dir.name}` : `SD:/${base}`} is now empty. Delete all ${plan.length} files in ${where} too?`;
        if (auto || !confirm(msg)) {
          setAuto(false);
          setStatus(`Sync stopped: ${wipeCard ? `${dir.name}` : `SD:/${base}`} is empty, and that would delete every file in ${where}. Auto sync is off; click ⟳ Sync to decide.`);
          return;
        }
      }

      // ---- Apply ----
      busy();
      for (const rel of mkCardDirs) await fs({ op: 'mkdirs', path: joinPath(base, rel) });
      for (const rel of mkPcDirs) await pcDirFor(dir, rel);
      if (!auto) cwd = base; // show the linked card folder while it syncs
      refresh();
      let n = 0;
      for (const x of plan) {
        const { k, dirn, pc, card } = x;
        if (!dirn) {
          same++;
          marks.set(k, { size: pc!.file.size, pc: pc!.file.lastModified, card: card!.e.mtime });
          continue;
        }
        if (stuck(x)) {
          failed++;
          continue;
        }
        n++;
        const step = `${n}/${work.length}`;
        busy(step);
        const rel = pc?.rel ?? card!.rel;
        const cardPath = joinPath(base, card?.rel ?? rel);
        try {
          switch (dirn) {
            case 'toCard': {
              const f = pc!.file;
              setStatus(`PC → card ${step}: ${rel}`);
              await writeFile(cardPath, f, (p) => setStatus(`PC → card ${step}: ${rel} ${p}%`));
              const st = await fs<FatEntry | null>({ op: 'stat', path: cardPath });
              marks.set(k, { size: f.size, pc: f.lastModified, card: st?.mtime ?? 0 });
              toCard++;
              break;
            }
            case 'toPc': {
              const e = card!.e;
              setStatus(`Card → PC ${step}: ${rel}`);
              const pcTime = await cardToPc(dir, cardPath, card!.rel, e.size, (p) => setStatus(`Card → PC ${step}: ${rel} ${p}%`));
              marks.set(k, { size: e.size, pc: pcTime, card: e.mtime });
              toPc++;
              break;
            }
            case 'delCard':
              setStatus(`Deleting on card ${step}: ${rel}`);
              await fs({ op: 'unlink', path: cardPath });
              marks.delete(k);
              delCard++;
              break;
            case 'delPc':
              setStatus(`Deleting on PC ${step}: ${rel}`);
              await removePc(dir, pc!.rel);
              marks.delete(k);
              delPc++;
              break;
          }
          fails.delete(k);
        } catch (e) {
          failed++;
          fails.set(k, sig(x));
          let why = (e as Error).message;
          // Chrome and Edge refuse to let a page create some names in a PC folder (.ini, .cfg,
          // .lnk, names starting with ~, …); there is no way around it from here.
          if (dirn === 'toPc' && /name is not allowed/i.test(why)) {
            why = 'the browser does not let a web page create a file with this name in a PC folder; it stays on the card only';
          }
          log(`[sd] sync ${rel}: ${why}\n`);
        }
      }
      // Deleting on the card frees space: files that did not fit get another try next time.
      if (delCard) for (const [k, s] of [...fails]) if (s.startsWith('toCard:')) fails.delete(k);
      for (const k of [...marks.keys()]) if (!pcFiles.has(k) && !cardFiles.has(k)) marks.delete(k); // gone on both sides

      // Deleted folders, deepest first; one that still holds something (a file changed on the
      // other side meanwhile) is kept, and the next sync copies it back across.
      const byDepth = (a: string, b: string) => b.split('/').length - a.split('/').length;
      const goneDirs = new Set<string>();
      for (const rel of dropCardDirs.sort(byDepth)) {
        try {
          await fs({ op: 'unlink', path: joinPath(base, rel) });
          goneDirs.add(rel.toLowerCase());
        } catch {
          /* not empty */
        }
      }
      for (const rel of dropPcDirs.sort(byDepth)) {
        try {
          await removePc(dir, rel);
          goneDirs.add(rel.toLowerCase());
        } catch {
          /* not empty */
        }
      }
      link.dirs = new Set([...pcDirs.keys(), ...cardDirs.keys()].filter((k) => !goneDirs.has(k)));

      const parts: string[] = [];
      if (toCard) parts.push(`${toCard} to card`);
      if (toPc) parts.push(`${toPc} to PC`);
      if (delCard) parts.push(`${delCard} deleted on card`);
      if (delPc) parts.push(`${delPc} deleted on PC`);
      parts.push(`${same} unchanged`);
      if (failed) parts.push(`${failed} failed (see the emulator log)`);
      link.last = { at: Date.now(), auto, summary: parts.join(', ') };
      setStatus(syncResultText(link));
    } catch (e) {
      link.last = { at: Date.now(), auto, summary: (e as Error).message, failed: true };
      setStatus(`Sync failed: ${(e as Error).message}`);
      log(`[sd] sync of ${dir.name} failed: ${(e as Error).message}\n`);
    } finally {
      if (shown || !auto) await saveLink(link); // quiet auto checks change nothing worth storing
      syncing = false;
      if (shown) showSynced();
      if (shown) refresh();
    }
  }

  // ---- Auto sync: checks both sides every few seconds; quiet unless something changed ----
  const AUTO_MS = 3000;
  /** The emulated PicoCalc wrote to the card this recently: wait, it may be mid-file. */
  const GUEST_QUIET_MS = 2000;
  const autoBox = $<HTMLInputElement>('card-sync-auto');
  const autoLabel = $<HTMLLabelElement>('card-sync-auto-label');
  let needsClick = false;
  let lastGuestWrite = 0;
  function setAuto(on: boolean) {
    autoBox.checked = on;
    localStorage.setItem('picocalc-sync-auto', on ? '1' : '0');
  }
  autoBox.checked = localStorage.getItem('picocalc-sync-auto') !== '0';
  autoBox.addEventListener('change', () => {
    setAuto(autoBox.checked);
    if (autoBox.checked) void runSync();
  });
  setInterval(() => {
    if (!synced || syncing || !autoBox.checked || document.hidden) return;
    if (performance.now() - lastGuestWrite < GUEST_QUIET_MS) return;
    void runSync(true);
  }, AUTO_MS);
  syncBtn.addEventListener('click', async () => {
    let dir: FileSystemDirectoryHandle;
    try {
      dir = await (window as unknown as { showDirectoryPicker(o?: object): Promise<FileSystemDirectoryHandle> }).showDirectoryPicker({
        id: 'picocalc-sd',
        mode: 'readwrite',
      });
    } catch (e) {
      if ((e as Error).name !== 'AbortError') setStatus(`Could not open the folder: ${(e as Error).message}`);
      return; // AbortError: the picker was cancelled
    }
    synced = { dir, base: cwd, marks: new Map(), dirs: new Set() };
    needsClick = false;
    await runSync();
  });
  syncAgain.addEventListener('click', () => void runSync());
  syncForget.addEventListener('click', () => {
    synced = null;
    void saveLink(null);
    showSynced();
    setStatus('PC folder forgotten (the files already on the card stay).');
  });
  showSynced();
  if (canPickDir)
    void loadLink().then((l) => {
      if (l && !synced) {
        synced = l;
        showSynced();
        if (l.last && !statusEl.textContent) setStatus(syncResultText(l));
      }
    });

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
      // alongside go there too.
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
    let m: { t: string; on?: boolean; name?: string; size?: number; folder?: string; path?: string };
    try {
      m = JSON.parse(data);
    } catch {
      return;
    }
    if (m.t === 'peer') {
      recvStatus(m.on ? 'PC connected. Drop files on the /send page.' : 'Waiting for the PC…');
    } else if (m.t === 'list') {
      // /send browses the card: names, folders and sizes of one folder ('' = root).
      const path = m.path ? cleanRel(m.path) : '';
      if (path === null) return reply({ t: 'listing', path: m.path, error: 'bad path' });
      try {
        const entries = await fs<FatEntry[]>({ op: 'list', path: path || '/' });
        reply({ t: 'listing', path, entries: entries.map((e) => ({ name: e.name, dir: e.dir, size: e.size })) });
      } catch (err) {
        reply({ t: 'listing', path, error: (err as Error).message });
      }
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
      // a folder of the card the /send page browsed to, or one of the usual ones
      const folder = asked === 'auto' ? null : asked === '' ? '' : cleanRel(asked);
      if (folder !== null) inc.folder = folder;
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
      case 'booted':
        onBooted(msg.module, msg.firmware);
        return false; // main.ts shows it too
      case 'sd-activity':
        if (msg.write) lastGuestWrite = performance.now();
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
  requestPermission?(o: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
  queryPermission?(o: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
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

// ---- Sync link persistence (IndexedDB: directory handles can be stored there) -------------
const SYNC_DB = 'picocalc-sync';
/** How the last sync of a link went: when, whether the watcher started it, and what it did. */
type SyncResult = { at: number; auto: boolean; summary: string; failed?: boolean };
type StoredLink = { dir: FileSystemDirectoryHandle; base: string; marks: [string, { size: number; pc: number; card: number }][]; dirs: string[]; last?: SyncResult };

/** The status line for a link's last sync, with the date when it was not today. */
function syncResultText(link: { dir: FileSystemDirectoryHandle; base: string; last?: SyncResult }) {
  const r = link.last;
  if (!r) return '';
  const d = new Date(r.at);
  const when = d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString() : d.toLocaleString();
  if (r.failed) return `Sync of ${link.dir.name} ⇄ SD:/${link.base} failed at ${when}: ${r.summary}`;
  return `${r.auto ? 'Auto-synced' : 'Synced'} ${link.dir.name} ⇄ SD:/${link.base} at ${when}: ${r.summary}`;
}

function syncDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(SYNC_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('link');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveLink(link: { dir: FileSystemDirectoryHandle; base: string; marks: Map<string, StoredLink['marks'][number][1]>; dirs: Set<string>; last?: SyncResult } | null) {
  try {
    const db = await syncDb();
    const tx = db.transaction('link', 'readwrite');
    const store = tx.objectStore('link');
    if (link) store.put({ dir: link.dir, base: link.base, marks: [...link.marks], dirs: [...link.dirs], last: link.last } satisfies StoredLink, 'current');
    else store.delete('current');
    await new Promise((res, rej) => ((tx.oncomplete = res), (tx.onerror = () => rej(tx.error))));
    db.close();
  } catch {
    /* no IndexedDB: the link lasts until reload */
  }
}

async function loadLink() {
  try {
    const db = await syncDb();
    const req = db.transaction('link').objectStore('link').get('current');
    const v = await new Promise<StoredLink | undefined>((res, rej) => ((req.onsuccess = () => res(req.result)), (req.onerror = () => rej(req.error))));
    db.close();
    return v ? { dir: v.dir, base: v.base, marks: new Map(v.marks), dirs: new Set(v.dirs), last: v.last } : null;
  } catch {
    return null;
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
