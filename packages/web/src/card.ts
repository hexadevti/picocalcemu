/// <reference lib="webworker" />
/**
 * The emulated SD card, owned by the emulator worker.
 *
 * The card is a FAT32 disk image. With OPFS sync access handles it lives in
 * `/cards/default.img` and persists across reloads; otherwise it is a sparse in-memory image that
 * is lost on reload. The guest reads and writes it through SdCardSpi (raw 512-byte blocks), and the
 * file manager goes through the TypeScript FAT32 driver on the same image. Because the guest keeps
 * its own FAT state, the card is ejected (SPI sees no card) while the file manager changes anything
 * and re-inserted afterwards, as a fresh card the guest has to initialise again.
 */
import { MODULES, SdCardSpi, type Board } from '@picocalc/board';
import { Fat32, FatError, formatFat32, SECTOR, SparseBlockDevice, type BlockDevice, type FatEntry } from '@picocalc/storage';
import type { CardInfo } from './protocol';

const MB = 1024 * 1024;
/** Card sizes to try for a new OPFS image, largest first (quota may refuse the big one). */
const OPFS_SIZES = [1024 * MB, 512 * MB, 256 * MB];
const MEMORY_SIZE = 256 * MB;
const REINSERT_MS = 300;
/** Every core module's firmware folder: one card serves all modules, as on a real PicoCalc. */
const APPS_FOLDERS = [...new Set(MODULES.map((m) => m.appsFolder))];

/** Most sectors gathered into one OPFS write (128 KB). */
const MAX_BATCH = 256;

/**
 * The card image in OPFS. Consecutive sector writes are gathered and written in one call:
 * formatting the card or copying a file onto it writes sector after sector, and one OPFS call
 * per 512-byte sector made that take seconds, blocking the worker (and the emulated screen).
 */
class OpfsBlockDevice implements BlockDevice {
  dirty = false;
  private batch = new Uint8Array(MAX_BATCH * SECTOR);
  private batchStart = 0;
  private batchCount = 0;
  /** Read-ahead window: sectors [aheadStart, aheadStart + aheadCount) as currently in the file. */
  private ahead = new Uint8Array(MAX_BATCH * SECTOR);
  private aheadStart = 0;
  private aheadCount = 0;
  constructor(
    readonly handle: FileSystemSyncAccessHandle,
    public sectorCount: number,
  ) {}
  readSector(lba: number, out: Uint8Array) {
    const i = lba - this.batchStart;
    if (i >= 0 && i < this.batchCount) {
      out.set(this.batch.subarray(i * SECTOR, (i + 1) * SECTOR));
      return;
    }
    let j = lba - this.aheadStart;
    if (j < 0 || j >= this.aheadCount) {
      // Mounting reads the whole FAT sector by sector: fetch a window per OPFS call instead.
      const count = Math.max(0, Math.min(MAX_BATCH, this.sectorCount - lba));
      const n = this.handle.read(this.ahead.subarray(0, count * SECTOR), { at: lba * SECTOR });
      if (n < count * SECTOR) this.ahead.fill(0, n, count * SECTOR);
      this.aheadStart = lba;
      this.aheadCount = count;
      j = 0;
      if (!count) {
        out.fill(0, 0, SECTOR);
        return;
      }
    }
    out.set(this.ahead.subarray(j * SECTOR, (j + 1) * SECTOR));
  }
  writeSector(lba: number, data: Uint8Array) {
    const j = lba - this.aheadStart;
    if (j >= 0 && j < this.aheadCount) this.ahead.set(data.subarray(0, SECTOR), j * SECTOR);
    const i = lba - this.batchStart;
    if (i >= 0 && i < this.batchCount) {
      this.batch.set(data.subarray(0, SECTOR), i * SECTOR); // rewrite inside the batch
    } else {
      if (i !== this.batchCount || this.batchCount === MAX_BATCH) {
        this.drain();
        this.batchStart = lba;
      }
      this.batch.set(data.subarray(0, SECTOR), this.batchCount * SECTOR);
      this.batchCount++;
    }
    this.dirty = true;
  }
  /** Writes the gathered sectors to the file (needed before touching `handle` directly). */
  drain() {
    if (!this.batchCount) return;
    this.handle.write(this.batch.subarray(0, this.batchCount * SECTOR), { at: this.batchStart * SECTOR });
    this.batchCount = 0;
  }
  /** Drops gathered sectors (the image is being replaced). */
  discard() {
    this.batchCount = 0;
    this.aheadCount = 0;
  }
  flush() {
    this.drain();
    if (this.dirty) {
      this.handle.flush();
      this.dirty = false;
    }
  }
}

interface Writer {
  path: string;
  w: ReturnType<Fat32['createWriter']>;
}

export class Card {
  dev: BlockDevice;
  backend: 'opfs' | 'memory';
  /** Why OPFS was not used, shown to the user. */
  warning = '';
  private fs: Fat32 | null = null;
  private board: Board | null = null;
  private sd: SdCardSpi | null = null;
  private ejectHolds = 0;
  private reinsertTimer: ReturnType<typeof setTimeout> | null = null;
  private guestWrote = false;
  private readonly writers = new Map<number, Writer>();
  private nextWriter = 1;
  /** Called with true/false on card activity (for the activity LED) and on eject/insert. */
  onChange?: () => void;
  onActivity?: (write: boolean) => void;

  private constructor(dev: BlockDevice, backend: 'opfs' | 'memory') {
    this.dev = dev;
    this.backend = backend;
  }

  /** Opens the persistent card, formatting and seeding it on first use. */
  static async open(seed: (fs: Fat32) => Promise<void>): Promise<Card> {
    let card: Card | null = null;
    let fresh = false;
    let warning = '';
    try {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle('cards', { create: true });
      const file = await dir.getFileHandle('default.img', { create: true });
      const handle = await openExclusive(file);
      let size = handle.getSize();
      if (size < SECTOR * 4096) {
        fresh = true;
        size = 0;
        for (const s of OPFS_SIZES) {
          try {
            handle.truncate(s);
            size = s;
            break;
          } catch {
            /* quota: try smaller */
          }
        }
        if (!size) {
          handle.close();
          throw new Error('not enough storage quota for a card image');
        }
      }
      card = new Card(new OpfsBlockDevice(handle, Math.floor(size / SECTOR)), 'opfs');
    } catch (e) {
      warning = `SD card is kept in memory only (${e instanceof Error ? e.message : String(e)}); files are lost on reload.`;
      card = new Card(SparseBlockDevice.ofSize(MEMORY_SIZE), 'memory');
      fresh = true;
    }
    card.warning = warning;
    if (!fresh) {
      try {
        const fs = card.mount();
        // Cards made before a module was added lack its folder.
        const missing = APPS_FOLDERS.filter((f) => !fs.stat(f));
        if (missing.length) {
          for (const f of missing) fs.mkdirs(f);
          fs.flush();
          card.dev.flush?.();
        }
      } catch {
        // Not FAT32 (e.g. an imported image of another kind): leave it; the user can format.
      }
    } else {
      await card.format(seed);
    }
    return card;
  }

  // ---- Guest side --------------------------------------------------------------------

  /** Plugs the card into a (new) board. */
  attach(board: Board) {
    this.board = board;
    this.sd = null;
    if (this.ejectHolds === 0 && !this.reinsertTimer) this.insert();
    else board.sdCard = null;
  }

  get inserted() {
    return !!this.board?.sdCard;
  }

  private insert() {
    this.reinsertTimer = null;
    if (!this.board) return;
    const sd = new SdCardSpi(this.dev);
    sd.onActivity = (write) => {
      if (write) this.guestWrote = true;
      this.onActivity?.(write);
    };
    this.sd = sd;
    this.board.sdCard = sd;
    this.onChange?.();
  }

  private eject() {
    if (this.board?.sdCard) {
      this.board.sdCard = null;
      this.sd = null;
      this.onChange?.();
    }
  }

  /** Keeps the card out of the slot while the file manager changes it. */
  private hold() {
    if (this.reinsertTimer) {
      clearTimeout(this.reinsertTimer);
      this.reinsertTimer = null;
    }
    this.ejectHolds++;
    this.eject();
  }

  private release() {
    this.ejectHolds = Math.max(0, this.ejectHolds - 1);
    if (this.ejectHolds === 0 && this.writers.size === 0) {
      this.fs?.flush();
      this.dev.flush?.();
      if (this.reinsertTimer) clearTimeout(this.reinsertTimer);
      this.reinsertTimer = setTimeout(() => this.insert(), REINSERT_MS);
    }
  }

  /** Runs a change to the card with the card ejected. */
  private change<T>(fn: (fs: Fat32) => T): T {
    this.hold();
    try {
      return fn(this.volume());
    } finally {
      this.release();
    }
  }

  /** Periodic durability flush (OPFS writes are buffered by the browser). */
  flushIdle() {
    this.dev.flush?.();
  }

  // ---- File manager side -------------------------------------------------------------

  private mount() {
    this.fs = Fat32.mount(this.dev);
    this.guestWrote = false;
    return this.fs;
  }

  /** The FAT volume, re-read if the guest has written to the card since it was last read. */
  private volume(): Fat32 {
    if (!this.fs || (this.guestWrote && this.writers.size === 0)) return this.mount();
    return this.fs;
  }

  info(): CardInfo {
    let fs: Fat32 | null = null;
    let error = '';
    try {
      fs = this.volume();
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    return {
      backend: this.backend,
      warning: this.warning,
      imageBytes: this.dev.sectorCount * SECTOR,
      totalBytes: fs?.totalBytes ?? 0,
      freeBytes: fs?.freeBytes ?? 0,
      inserted: this.inserted,
      error,
    };
  }

  list(path: string): FatEntry[] {
    return this.volume().list(path);
  }

  stat(path: string) {
    return this.volume().stat(path);
  }

  read(path: string, pos: number, len: number) {
    return this.volume().readRange(path, pos, len);
  }

  readAll(path: string) {
    return this.volume().readFile(path);
  }

  mkdirs(path: string) {
    this.change((fs) => fs.mkdirs(path));
  }

  unlink(path: string, recursive: boolean) {
    this.change((fs) => fs.unlink(path, recursive));
  }

  rename(from: string, to: string) {
    this.change((fs) => fs.rename(from, to));
  }

  /** Starts a streamed write. The card stays ejected until every writer is closed. */
  openWrite(path: string, size: number): number {
    this.hold();
    try {
      const fs = this.volume();
      const old = fs.stat(path);
      if (old?.dir) throw new FatError('EISDIR', path);
      const available = fs.freeBytes + (old ? Math.ceil(old.size / fs.clusterBytes) * fs.clusterBytes : 0);
      if (size > available) throw new FatError('ENOSPC', `${path}: needs ${size} bytes, ${available} free`);
      const parent = path.split('/').slice(0, -1).join('/');
      if (parent) fs.mkdirs(parent);
      const id = this.nextWriter++;
      this.writers.set(id, { path, w: fs.createWriter(path) });
      return id;
    } catch (e) {
      this.release();
      throw e;
    }
  }

  write(id: number, data: Uint8Array) {
    const wr = this.writers.get(id);
    if (!wr) throw new FatError('EINVAL', 'no such writer');
    wr.w.write(data);
    return wr.w.size;
  }

  close(id: number, abort = false) {
    const wr = this.writers.get(id);
    if (!wr) return;
    this.writers.delete(id);
    try {
      wr.w.close();
      if (abort) this.volume().unlink(wr.path);
    } finally {
      this.release();
    }
  }

  /** Re-creates an empty FAT32 volume, then fills it from the seed. */
  async format(seed?: (fs: Fat32) => Promise<void>) {
    this.hold();
    for (const id of [...this.writers.keys()]) this.writers.delete(id);
    try {
      formatFat32(this.dev, { label: 'PICOCALC' });
      const fs = this.mount();
      for (const f of APPS_FOLDERS) fs.mkdirs(f);
      if (seed) await seed(fs);
      fs.flush();
    } finally {
      this.release();
    }
  }

  // ---- Raw image ---------------------------------------------------------------------

  /** Reads raw image bytes (for export). */
  readImage(pos: number, len: number) {
    const total = this.dev.sectorCount * SECTOR;
    len = Math.max(0, Math.min(len, total - pos));
    const out = new Uint8Array(len);
    if (this.dev instanceof OpfsBlockDevice) {
      this.fs?.flush();
      this.dev.drain();
      this.dev.handle.read(out, { at: pos });
      return out;
    }
    const sector = new Uint8Array(SECTOR);
    for (let off = 0; off < len; off += SECTOR) {
      this.dev.readSector((pos + off) / SECTOR, sector);
      out.set(sector.subarray(0, Math.min(SECTOR, len - off)), off);
    }
    return out;
  }

  /** Begins replacing the whole image (import). The card stays ejected until importEnd. */
  importBegin(size: number) {
    this.hold();
    this.fs = null;
    size = Math.ceil(size / SECTOR) * SECTOR;
    if (this.dev instanceof OpfsBlockDevice) {
      this.dev.discard();
      this.dev.handle.truncate(0);
      this.dev.handle.truncate(size);
      this.dev.sectorCount = size / SECTOR;
    } else {
      this.dev = new SparseBlockDevice(size / SECTOR);
    }
  }

  importWrite(pos: number, data: Uint8Array) {
    if (this.dev instanceof OpfsBlockDevice) {
      this.dev.discard(); // the direct write below would leave the read-ahead stale
      this.dev.handle.write(data, { at: pos });
      this.dev.dirty = true;
      return;
    }
    const sector = new Uint8Array(SECTOR);
    for (let off = 0; off < data.length; off += SECTOR) {
      sector.fill(0);
      sector.set(data.subarray(off, off + SECTOR));
      this.dev.writeSector((pos + off) / SECTOR, sector);
    }
  }

  importEnd() {
    this.dev.flush?.();
    try {
      this.mount();
    } catch {
      this.fs = null;
    } finally {
      this.release();
    }
  }
}

/**
 * Opens the card image for synchronous access. Only one handle may be open per file, and on a
 * reload the previous page's worker can still hold it for a moment, so retry briefly before
 * falling back to a memory card (which would also mean re-seeding it).
 */
async function openExclusive(file: FileSystemFileHandle): Promise<FileSystemSyncAccessHandle> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await file.createSyncAccessHandle();
    } catch (e) {
      const locked = e instanceof DOMException && e.name === 'NoModificationAllowedError';
      if (!locked || attempt >= 10) throw e;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}
