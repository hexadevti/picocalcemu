/**
 * FAT32 with long file names over a synchronous 512-byte block device: format, mount, and the
 * file operations the SD file manager needs (list/stat/read/write/mkdir/unlink/rename).
 *
 * The whole FAT is cached in memory; call `flush()` to write dirty FAT sectors (to every FAT copy)
 * and the FSInfo sector back to the device.
 */

export const SECTOR = 512;

export interface BlockDevice {
  readonly sectorCount: number;
  readSector(lba: number, out: Uint8Array): void;
  writeSector(lba: number, data: Uint8Array): void;
  flush?(): void;
}

export interface FatEntry {
  name: string;
  dir: boolean;
  size: number;
  /** ms since epoch */
  mtime: number;
}

interface DirSlot extends FatEntry {
  shortName: Uint8Array;
  attr: number;
  cluster: number;
  /** byte offset of the 8.3 entry in the directory's data */
  offset: number;
  /** byte offset of the first LFN entry (== offset when there is none) */
  firstOffset: number;
}

interface DirData {
  cluster: number;
  clusters: number[];
  buf: Uint8Array;
}

const ATTR_RO = 0x01;
const ATTR_HIDDEN = 0x02;
const ATTR_SYSTEM = 0x04;
const ATTR_VOLUME = 0x08;
const ATTR_DIR = 0x10;
const ATTR_ARCHIVE = 0x20;
const ATTR_LFN = 0x0f;

const EOC = 0x0fffffff;
const FAT_MASK = 0x0fffffff;

export class FatError extends Error {
  constructor(
    readonly code: 'ENOENT' | 'EEXIST' | 'ENOTDIR' | 'EISDIR' | 'ENOTEMPTY' | 'ENOSPC' | 'EINVAL' | 'EBADFS',
    message: string,
  ) {
    super(`${code}: ${message}`);
  }
}

// ---- Helpers ---------------------------------------------------------------------------------

const u16 = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8);
const u32 = (b: Uint8Array, o: number) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const w16 = (b: Uint8Array, o: number, v: number) => {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
};
const w32 = (b: Uint8Array, o: number, v: number) => {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
  b[o + 2] = (v >>> 16) & 0xff;
  b[o + 3] = (v >>> 24) & 0xff;
};

function fatTime(ms: number) {
  const d = new Date(ms);
  const year = Math.max(1980, d.getFullYear());
  return {
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
  };
}

function fromFatTime(date: number, time: number) {
  if (!date) return 0;
  return new Date(
    1980 + (date >> 9),
    ((date >> 5) & 0xf) - 1,
    date & 0x1f,
    time >> 11,
    (time >> 5) & 0x3f,
    (time & 0x1f) * 2,
  ).getTime();
}

const SHORT_VALID = /^[A-Z0-9!#$%&'()\-@^_`{}~]$/;

function shortChecksum(short: Uint8Array) {
  let sum = 0;
  for (let i = 0; i < 11; i++) sum = (((sum & 1) << 7) + (sum >> 1) + short[i]) & 0xff;
  return sum;
}

function shortToString(short: Uint8Array, caseFlags: number) {
  const dec = (from: number, to: number) => String.fromCharCode(...short.subarray(from, to)).trimEnd();
  let base = dec(0, 8);
  if (short[0] === 0x05) base = 'å' + base.slice(1);
  let ext = dec(8, 11);
  if (caseFlags & 0x08) base = base.toLowerCase();
  if (caseFlags & 0x10) ext = ext.toLowerCase();
  return ext ? `${base}.${ext}` : base;
}

/** Splits into path components, rejecting `.`/`..` games. */
export function splitPath(path: string) {
  const parts = path.split(/[\\/]+/).filter((p) => p && p !== '.');
  if (parts.includes('..')) throw new FatError('EINVAL', `relative path: ${path}`);
  return parts;
}

const INVALID_LFN = /[\u0000-\u001f"*/:<>?\\|]/;

// ---- Format --------------------------------------------------------------------------------

export interface FormatOptions {
  label?: string;
  /** Partition start LBA; 0 = superfloppy (no MBR). Default 2048 (1 MiB aligned, like SD cards). */
  partitionStart?: number;
  volumeId?: number;
}

export function formatFat32(dev: BlockDevice, opts: FormatOptions = {}) {
  const partStart = opts.partitionStart ?? 2048;
  const total = dev.sectorCount - partStart;
  if (total < 65536 + 64) throw new FatError('EINVAL', 'volume too small for FAT32 (needs >= 33 MB)');
  // Pick the cluster size per Microsoft's table, but small enough to keep >= 65525 clusters.
  let spc = total <= 16777216 /* 8 GiB */ ? 8 : total <= 33554432 ? 16 : total <= 67108864 ? 32 : 64;
  while (spc > 1 && total / spc < 65600) spc >>= 1;
  const reserved = 32;
  const numFats = 2;
  // FAT size (sectors): solve for clusters
  let fatSize = 1;
  for (;;) {
    const clusters = Math.floor((total - reserved - numFats * fatSize) / spc);
    const need = Math.ceil(((clusters + 2) * 4) / SECTOR);
    if (need <= fatSize) break;
    fatSize = need;
  }
  const clusters = Math.floor((total - reserved - numFats * fatSize) / spc);
  const zero = new Uint8Array(SECTOR);

  // MBR
  if (partStart > 0) {
    const mbr = new Uint8Array(SECTOR);
    const p = 446;
    mbr[p] = 0x00;
    // CHS fields: use the LBA-only marker values
    mbr.set([0xfe, 0xff, 0xff], p + 1);
    mbr[p + 4] = 0x0c; // FAT32 LBA
    mbr.set([0xfe, 0xff, 0xff], p + 5);
    w32(mbr, p + 8, partStart);
    w32(mbr, p + 12, total);
    w32(mbr, 440, opts.volumeId ?? 0x50434331);
    mbr[510] = 0x55;
    mbr[511] = 0xaa;
    dev.writeSector(0, mbr);
    for (let i = 1; i < partStart; i++) dev.writeSector(i, zero);
  }

  // Boot sector
  const bs = new Uint8Array(SECTOR);
  bs.set([0xeb, 0x58, 0x90]);
  bs.set(new TextEncoder().encode('MSWIN4.1'), 3);
  w16(bs, 11, SECTOR);
  bs[13] = spc;
  w16(bs, 14, reserved);
  bs[16] = numFats;
  w16(bs, 17, 0);
  w16(bs, 19, 0);
  bs[21] = 0xf8;
  w16(bs, 22, 0);
  w16(bs, 24, 63);
  w16(bs, 26, 255);
  w32(bs, 28, partStart);
  w32(bs, 32, total);
  w32(bs, 36, fatSize);
  w16(bs, 40, 0);
  w16(bs, 42, 0);
  w32(bs, 44, 2); // root cluster
  w16(bs, 48, 1); // FSInfo
  w16(bs, 50, 6); // backup boot sector
  bs[64] = 0x80;
  bs[66] = 0x29;
  w32(bs, 67, opts.volumeId ?? ((Date.now() / 1000) >>> 0));
  const label = (opts.label ?? 'PICOCALC').toUpperCase().slice(0, 11).padEnd(11, ' ');
  bs.set(new TextEncoder().encode(label), 71);
  bs.set(new TextEncoder().encode('FAT32   '), 82);
  bs[510] = 0x55;
  bs[511] = 0xaa;

  const fsinfo = new Uint8Array(SECTOR);
  w32(fsinfo, 0, 0x41615252);
  w32(fsinfo, 484, 0x61417272);
  w32(fsinfo, 488, clusters - 1);
  w32(fsinfo, 492, 3);
  w32(fsinfo, 508, 0xaa550000);

  for (let i = 0; i < reserved; i++) dev.writeSector(partStart + i, zero);
  dev.writeSector(partStart, bs);
  dev.writeSector(partStart + 1, fsinfo);
  dev.writeSector(partStart + 6, bs);
  dev.writeSector(partStart + 7, fsinfo);

  // FATs
  const first = new Uint8Array(SECTOR);
  w32(first, 0, 0x0ffffff8);
  w32(first, 4, 0x0fffffff);
  w32(first, 8, EOC); // root dir
  for (let f = 0; f < numFats; f++) {
    const base = partStart + reserved + f * fatSize;
    dev.writeSector(base, first);
    for (let i = 1; i < fatSize; i++) dev.writeSector(base + i, zero);
  }
  // Root directory cluster, with the volume label entry
  const dataStart = partStart + reserved + numFats * fatSize;
  const root = new Uint8Array(SECTOR);
  root.set(new TextEncoder().encode(label), 0);
  root[11] = ATTR_VOLUME;
  const t = fatTime(Date.now());
  w16(root, 22, t.time);
  w16(root, 24, t.date);
  dev.writeSector(dataStart, root);
  for (let i = 1; i < spc; i++) dev.writeSector(dataStart + i, zero);
  dev.flush?.();
}

// ---- Filesystem ----------------------------------------------------------------------------

export class Fat32 {
  readonly partStart: number;
  readonly spc: number;
  readonly clusterBytes: number;
  readonly fatStart: number;
  readonly fatSize: number;
  readonly numFats: number;
  readonly rootCluster: number;
  readonly dataStart: number;
  readonly clusterCount: number;
  readonly fsInfoSector: number;

  private readonly fat: Uint32Array;
  private readonly dirtyFat = new Set<number>();
  private freeCount: number;
  private nextFree: number;
  private readonly sec = new Uint8Array(SECTOR);

  private constructor(
    readonly dev: BlockDevice,
    partStart: number,
    bs: Uint8Array,
  ) {
    this.partStart = partStart;
    if (u16(bs, 11) !== SECTOR) throw new FatError('EBADFS', 'unsupported sector size');
    this.spc = bs[13];
    this.clusterBytes = this.spc * SECTOR;
    const reserved = u16(bs, 14);
    this.numFats = bs[16];
    this.fatSize = u16(bs, 22) || u32(bs, 36);
    if (u16(bs, 22) !== 0 || u16(bs, 17) !== 0) throw new FatError('EBADFS', 'not a FAT32 volume');
    const totalSectors = u16(bs, 19) || u32(bs, 32);
    this.rootCluster = u32(bs, 44);
    this.fsInfoSector = partStart + u16(bs, 48);
    this.fatStart = partStart + reserved;
    this.dataStart = this.fatStart + this.numFats * this.fatSize;
    this.clusterCount = Math.floor((totalSectors - (this.dataStart - partStart)) / this.spc);
    if (this.clusterCount < 65525) throw new FatError('EBADFS', 'cluster count too low for FAT32');

    const entries = Math.min(this.clusterCount + 2, (this.fatSize * SECTOR) / 4);
    this.fat = new Uint32Array(Math.ceil(entries / 128) * 128);
    const sector = new Uint8Array(SECTOR);
    const view = new DataView(sector.buffer);
    for (let s = 0; s * 128 < entries; s++) {
      dev.readSector(this.fatStart + s, sector);
      for (let i = 0; i < 128; i++) this.fat[s * 128 + i] = view.getUint32(i * 4, true);
    }
    let free = 0;
    for (let c = 2; c < this.clusterCount + 2; c++) if ((this.fat[c] & FAT_MASK) === 0) free++;
    this.freeCount = free;
    this.nextFree = 2;
  }

  /** Mounts the first FAT32 partition (MBR) or a superfloppy volume. */
  static mount(dev: BlockDevice) {
    const s0 = new Uint8Array(SECTOR);
    dev.readSector(0, s0);
    if (s0[510] !== 0x55 || s0[511] !== 0xaa) throw new FatError('EBADFS', 'no boot signature');
    const isVbr = (b: Uint8Array) =>
      (b[0] === 0xeb || b[0] === 0xe9) && u16(b, 11) === SECTOR && b[13] > 0 && u16(b, 22) === 0 && u32(b, 36) > 0;
    if (isVbr(s0)) return new Fat32(dev, 0, s0);
    for (let p = 0; p < 4; p++) {
      const o = 446 + p * 16;
      const type = s0[o + 4];
      if (type === 0x0b || type === 0x0c) {
        const start = u32(s0, o + 8);
        const bs = new Uint8Array(SECTOR);
        dev.readSector(start, bs);
        return new Fat32(dev, start, bs);
      }
    }
    throw new FatError('EBADFS', 'no FAT32 partition found');
  }

  get totalBytes() {
    return this.clusterCount * this.clusterBytes;
  }

  get freeBytes() {
    return this.freeCount * this.clusterBytes;
  }

  // ---- Low level ----------------------------------------------------------------------------

  private clusterLba(c: number) {
    return this.dataStart + (c - 2) * this.spc;
  }

  private getFat(c: number) {
    return this.fat[c] & FAT_MASK;
  }

  private setFat(c: number, v: number) {
    this.fat[c] = (this.fat[c] & 0xf0000000) | (v & FAT_MASK);
    this.dirtyFat.add(c >>> 7);
  }

  private isEoc(v: number) {
    return v >= 0x0ffffff8 || v < 2;
  }

  private chain(start: number) {
    const out: number[] = [];
    let c = start;
    while (c >= 2 && c < this.clusterCount + 2 && !this.isEoc(c)) {
      out.push(c);
      if (out.length > this.clusterCount) throw new FatError('EBADFS', 'cluster chain loop');
      c = this.getFat(c);
    }
    return out;
  }

  private allocCluster(prev: number, zero: boolean) {
    if (this.freeCount <= 0) throw new FatError('ENOSPC', 'card is full');
    const end = this.clusterCount + 2;
    let c = this.nextFree < 2 || this.nextFree >= end ? 2 : this.nextFree;
    for (let n = 0; n < this.clusterCount; n++) {
      if (this.getFat(c) === 0) {
        this.setFat(c, EOC);
        if (prev) this.setFat(prev, c);
        this.freeCount--;
        this.nextFree = c + 1;
        if (zero) {
          const z = new Uint8Array(SECTOR);
          const lba = this.clusterLba(c);
          for (let i = 0; i < this.spc; i++) this.dev.writeSector(lba + i, z);
        }
        return c;
      }
      c = c + 1 >= end ? 2 : c + 1;
    }
    throw new FatError('ENOSPC', 'card is full');
  }

  private freeChain(start: number) {
    for (const c of this.chain(start)) {
      this.setFat(c, 0);
      this.freeCount++;
    }
  }

  private readCluster(c: number, out: Uint8Array, offset = 0) {
    const lba = this.clusterLba(c);
    for (let i = 0; i < this.spc; i++) {
      this.dev.readSector(lba + i, this.sec);
      out.set(this.sec, offset + i * SECTOR);
    }
  }

  // ---- Directories -------------------------------------------------------------------------

  private readDir(cluster: number): DirData {
    const clusters = this.chain(cluster);
    const buf = new Uint8Array(clusters.length * this.clusterBytes);
    clusters.forEach((c, i) => this.readCluster(c, buf, i * this.clusterBytes));
    return { cluster, clusters, buf };
  }

  /** Writes the sectors of `dir.buf` covering [from, to) back to disk. */
  private writeDir(dir: DirData, from: number, to: number) {
    const first = Math.floor(from / SECTOR);
    const last = Math.ceil(to / SECTOR);
    for (let s = first; s < last; s++) {
      const ci = Math.floor((s * SECTOR) / this.clusterBytes);
      const within = s - (ci * this.clusterBytes) / SECTOR;
      this.dev.writeSector(this.clusterLba(dir.clusters[ci]) + within, dir.buf.subarray(s * SECTOR, (s + 1) * SECTOR));
    }
  }

  private parseDir(dir: DirData): DirSlot[] {
    const { buf } = dir;
    const out: DirSlot[] = [];
    let lfnParts: string[] = [];
    let lfnSum = -1;
    let lfnStart = -1;
    for (let o = 0; o < buf.length; o += 32) {
      const first = buf[o];
      if (first === 0x00) break;
      if (first === 0xe5) {
        lfnParts = [];
        continue;
      }
      const attr = buf[o + 11];
      if ((attr & 0x3f) === ATTR_LFN) {
        const ord = first & 0x3f;
        if (first & 0x40) {
          lfnParts = [];
          lfnSum = buf[o + 13];
          lfnStart = o;
        }
        let s = '';
        for (const [from, count] of [
          [1, 5],
          [14, 6],
          [28, 2],
        ]) {
          for (let i = 0; i < count; i++) s += String.fromCharCode(u16(buf, o + from + i * 2));
        }
        const nul = s.indexOf('\u0000');
        lfnParts[ord - 1] = nul >= 0 ? s.slice(0, nul) : s;
        continue;
      }
      const short = buf.slice(o, o + 11);
      if (attr & ATTR_VOLUME) {
        lfnParts = [];
        continue;
      }
      let name: string;
      let firstOffset = o;
      if (lfnParts.length && lfnSum === shortChecksum(short) && !lfnParts.includes(undefined as never)) {
        name = lfnParts.join('');
        firstOffset = lfnStart;
      } else {
        name = shortToString(short, buf[o + 12]);
      }
      lfnParts = [];
      if (name === '.' || name === '..') continue;
      out.push({
        name,
        shortName: short,
        attr,
        dir: (attr & ATTR_DIR) !== 0,
        cluster: (u16(buf, o + 20) << 16) | u16(buf, o + 26),
        size: u32(buf, o + 28),
        mtime: fromFatTime(u16(buf, o + 24), u16(buf, o + 22)),
        offset: o,
        firstOffset,
      });
    }
    return out;
  }

  private find(slots: DirSlot[], name: string) {
    const up = name.toUpperCase();
    return slots.find((s) => s.name.toUpperCase() === up || shortToString(s.shortName, 0) === up);
  }

  /** Resolves a directory path to its first cluster. */
  private dirCluster(parts: string[]) {
    let c = this.rootCluster;
    for (const p of parts) {
      const slot = this.find(this.parseDir(this.readDir(c)), p);
      if (!slot) throw new FatError('ENOENT', parts.join('/'));
      if (!slot.dir) throw new FatError('ENOTDIR', parts.join('/'));
      c = slot.cluster || this.rootCluster;
    }
    return c;
  }

  private lookup(path: string) {
    const parts = splitPath(path);
    if (!parts.length) return { parent: null, dir: null, slot: null, name: '' };
    const name = parts.pop()!;
    const parentCluster = this.dirCluster(parts);
    const dir = this.readDir(parentCluster);
    const slot = this.find(this.parseDir(dir), name) ?? null;
    return { parent: parentCluster, dir, slot, name };
  }

  private makeShortName(name: string, slots: DirSlot[]): { short: Uint8Array; needLfn: boolean; caseFlags: number } {
    const dot = name.lastIndexOf('.');
    const rawBase = dot > 0 ? name.slice(0, dot) : name;
    const rawExt = dot > 0 ? name.slice(dot + 1) : '';
    const clean = (s: string) => {
      let lossy = false;
      let out = '';
      for (const ch of s.toUpperCase()) {
        if (ch === ' ' || ch === '.') {
          lossy = true;
          continue;
        }
        if (SHORT_VALID.test(ch)) out += ch;
        else {
          out += '_';
          lossy = true;
        }
      }
      return { out, lossy };
    };
    const b = clean(rawBase);
    const e = clean(rawExt);
    const fits = !b.lossy && !e.lossy && b.out.length >= 1 && b.out.length <= 8 && e.out.length <= 3;
    const mixed = (s: string) => s !== s.toUpperCase() && s !== s.toLowerCase();
    const enc = (base: string, ext: string) => {
      const short = new Uint8Array(11).fill(0x20);
      for (let i = 0; i < base.length; i++) short[i] = base.charCodeAt(i);
      for (let i = 0; i < ext.length; i++) short[8 + i] = ext.charCodeAt(i);
      if (short[0] === 0xe5) short[0] = 0x05;
      return short;
    };
    const taken = new Set(slots.map((s) => String.fromCharCode(...s.shortName)));
    if (fits && !mixed(rawBase) && !mixed(rawExt)) {
      const short = enc(b.out, e.out);
      let caseFlags = 0;
      if (rawBase && rawBase === rawBase.toLowerCase() && rawBase !== rawBase.toUpperCase()) caseFlags |= 0x08;
      if (rawExt && rawExt === rawExt.toLowerCase() && rawExt !== rawExt.toUpperCase()) caseFlags |= 0x10;
      if (!taken.has(String.fromCharCode(...short))) return { short, needLfn: false, caseFlags };
    }
    const ext = e.out.slice(0, 3);
    for (let n = 1; n < 1000000; n++) {
      const tail = `~${n}`;
      const base = (b.out || '_').slice(0, 8 - tail.length) + tail;
      const short = enc(base, ext);
      if (!taken.has(String.fromCharCode(...short))) return { short, needLfn: true, caseFlags: 0 };
    }
    throw new FatError('EEXIST', 'no free short name');
  }

  /** Finds (or makes, by extending the directory) `count` consecutive free entry slots. */
  private reserveSlots(dir: DirData, count: number) {
    const { buf } = dir;
    let run = 0;
    let start = 0;
    for (let o = 0; o < buf.length; o += 32) {
      const b = buf[o];
      if (b === 0x00 || b === 0xe5) {
        if (run === 0) start = o;
        if (++run === count) return start;
        if (b === 0x00) {
          // everything after the end marker is free
          if (start + count * 32 <= buf.length) return start;
          break;
        }
      } else {
        run = 0;
      }
    }
    // Extend the directory by whole clusters.
    let needBytes = count * 32 - (run ? buf.length - start : 0);
    if (!run) start = buf.length;
    let prev = dir.clusters[dir.clusters.length - 1];
    let grown = buf;
    while (needBytes > 0) {
      const c = this.allocCluster(prev, true);
      dir.clusters.push(c);
      const next = new Uint8Array(grown.length + this.clusterBytes);
      next.set(grown);
      grown = next;
      prev = c;
      needBytes -= this.clusterBytes;
    }
    dir.buf = grown;
    return start;
  }

  private createSlot(dir: DirData, name: string, attr: number, cluster: number, size: number, mtime = Date.now()) {
    if (!name || name.length > 255 || INVALID_LFN.test(name) || /[. ]$/.test(name)) {
      throw new FatError('EINVAL', `invalid file name: ${name}`);
    }
    const slots = this.parseDir(dir);
    const { short, needLfn, caseFlags } = this.makeShortName(name, slots);
    const lfnCount = needLfn ? Math.ceil(name.length / 13) : 0;
    const start = this.reserveSlots(dir, lfnCount + 1);
    const { buf } = dir;
    const sum = shortChecksum(short);
    for (let i = 0; i < lfnCount; i++) {
      const ord = lfnCount - i;
      const o = start + i * 32;
      buf.fill(0, o, o + 32);
      buf[o] = ord | (i === 0 ? 0x40 : 0);
      buf[o + 11] = ATTR_LFN;
      buf[o + 13] = sum;
      const chunk = name.slice((ord - 1) * 13, ord * 13);
      const positions = [1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30];
      positions.forEach((p, k) => {
        const code = k < chunk.length ? chunk.charCodeAt(k) : k === chunk.length ? 0 : 0xffff;
        w16(buf, o + p, code);
      });
    }
    const o = start + lfnCount * 32;
    buf.fill(0, o, o + 32);
    buf.set(short, o);
    buf[o + 11] = attr;
    buf[o + 12] = caseFlags;
    const t = fatTime(mtime);
    w16(buf, o + 14, t.time);
    w16(buf, o + 16, t.date);
    w16(buf, o + 18, t.date);
    w16(buf, o + 20, cluster >>> 16);
    w16(buf, o + 22, t.time);
    w16(buf, o + 24, t.date);
    w16(buf, o + 26, cluster & 0xffff);
    w32(buf, o + 28, size);
    this.writeDir(dir, start, o + 32);
    return o;
  }

  private removeSlot(dir: DirData, slot: DirSlot) {
    for (let o = slot.firstOffset; o <= slot.offset; o += 32) dir.buf[o] = 0xe5;
    this.writeDir(dir, slot.firstOffset, slot.offset + 32);
  }

  private updateSlot(dir: DirData, offset: number, cluster: number, size: number) {
    const { buf } = dir;
    const t = fatTime(Date.now());
    w16(buf, offset + 20, cluster >>> 16);
    w16(buf, offset + 26, cluster & 0xffff);
    w32(buf, offset + 28, size);
    w16(buf, offset + 22, t.time);
    w16(buf, offset + 24, t.date);
    w16(buf, offset + 18, t.date);
    buf[offset + 11] |= ATTR_ARCHIVE;
    this.writeDir(dir, offset, offset + 32);
  }

  // ---- Public API ----------------------------------------------------------------------------

  list(path = '/'): FatEntry[] {
    const c = this.dirCluster(splitPath(path));
    return this.parseDir(this.readDir(c))
      .filter((s) => !(s.attr & (ATTR_HIDDEN | ATTR_SYSTEM)) || s.dir)
      .map(({ name, dir, size, mtime }) => ({ name, dir, size, mtime }));
  }

  stat(path: string): FatEntry | null {
    const parts = splitPath(path);
    if (!parts.length) return { name: '', dir: true, size: 0, mtime: 0 };
    try {
      const { slot } = this.lookup(path);
      return slot ? { name: slot.name, dir: slot.dir, size: slot.size, mtime: slot.mtime } : null;
    } catch (e) {
      if (e instanceof FatError && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return null;
      throw e;
    }
  }

  exists(path: string) {
    return this.stat(path) !== null;
  }

  readFile(path: string): Uint8Array {
    const { slot } = this.lookup(path);
    if (!slot) throw new FatError('ENOENT', path);
    if (slot.dir) throw new FatError('EISDIR', path);
    const out = new Uint8Array(slot.size);
    return this.readChain(slot.cluster, out);
  }

  /** Reads `length` bytes at `position` (for streaming downloads of big files). */
  readRange(path: string, position: number, length: number): Uint8Array {
    const { slot } = this.lookup(path);
    if (!slot) throw new FatError('ENOENT', path);
    if (slot.dir) throw new FatError('EISDIR', path);
    const end = Math.min(slot.size, position + length);
    if (position >= end) return new Uint8Array(0);
    const out = new Uint8Array(end - position);
    const clusters = this.chain(slot.cluster);
    const cbuf = new Uint8Array(this.clusterBytes);
    let pos = position;
    while (pos < end) {
      const ci = Math.floor(pos / this.clusterBytes);
      const within = pos - ci * this.clusterBytes;
      const n = Math.min(this.clusterBytes - within, end - pos);
      this.readCluster(clusters[ci], cbuf);
      out.set(cbuf.subarray(within, within + n), pos - position);
      pos += n;
    }
    return out;
  }

  private readChain(start: number, out: Uint8Array) {
    if (!out.length) return out;
    const cbuf = new Uint8Array(this.clusterBytes);
    let pos = 0;
    for (const c of this.chain(start)) {
      if (pos >= out.length) break;
      const n = Math.min(this.clusterBytes, out.length - pos);
      if (n === this.clusterBytes) {
        this.readCluster(c, out, pos);
      } else {
        this.readCluster(c, cbuf);
        out.set(cbuf.subarray(0, n), pos);
      }
      pos += n;
    }
    return out;
  }

  /** Creates or replaces a file. Parent directories must exist (see mkdirs). */
  writeFile(path: string, data: Uint8Array, mtime = Date.now()) {
    const w = this.createWriter(path, mtime);
    w.write(data);
    w.close();
  }

  /** Streaming writer for large uploads: data is written cluster by cluster as it arrives. */
  createWriter(path: string, mtime = Date.now()) {
    const { dir, slot, name } = this.lookup(path);
    if (!dir) throw new FatError('EISDIR', path);
    let offset: number;
    if (slot) {
      if (slot.dir) throw new FatError('EISDIR', path);
      if (slot.cluster) this.freeChain(slot.cluster);
      this.updateSlot(dir, slot.offset, 0, 0);
      offset = slot.offset;
    } else {
      offset = this.createSlot(dir, name, ATTR_ARCHIVE, 0, 0, mtime);
    }
    let first = 0;
    let last = 0;
    let size = 0;
    const cbuf = new Uint8Array(this.clusterBytes);
    let fill = 0;
    const flushCluster = (final: boolean) => {
      if (!fill && !final) return;
      if (!fill) return;
      const c = this.allocCluster(last, false);
      if (!first) first = c;
      last = c;
      if (fill < this.clusterBytes) cbuf.fill(0, fill);
      const lba = this.clusterLba(c);
      for (let i = 0; i < this.spc; i++) this.dev.writeSector(lba + i, cbuf.subarray(i * SECTOR, (i + 1) * SECTOR));
      fill = 0;
    };
    let closed = false;
    return {
      write: (chunk: Uint8Array) => {
        if (closed) throw new FatError('EINVAL', 'writer closed');
        let p = 0;
        while (p < chunk.length) {
          const n = Math.min(this.clusterBytes - fill, chunk.length - p);
          cbuf.set(chunk.subarray(p, p + n), fill);
          fill += n;
          p += n;
          if (fill === this.clusterBytes) flushCluster(false);
        }
        size += chunk.length;
      },
      close: () => {
        if (closed) return;
        closed = true;
        flushCluster(true);
        this.updateSlot(dir, offset, first, size);
        this.flush();
      },
      get size() {
        return size;
      },
    };
  }

  mkdir(path: string) {
    const { parent, dir, slot, name } = this.lookup(path);
    if (!dir || parent === null) throw new FatError('EEXIST', '/');
    if (slot) throw new FatError('EEXIST', path);
    const c = this.allocCluster(0, true);
    const buf = new Uint8Array(SECTOR);
    const t = fatTime(Date.now());
    const dotEntry = (o: number, nm: string, cluster: number) => {
      buf.fill(0x20, o, o + 11);
      for (let i = 0; i < nm.length; i++) buf[o + i] = nm.charCodeAt(i);
      buf[o + 11] = ATTR_DIR;
      w16(buf, o + 14, t.time);
      w16(buf, o + 16, t.date);
      w16(buf, o + 18, t.date);
      w16(buf, o + 20, cluster >>> 16);
      w16(buf, o + 22, t.time);
      w16(buf, o + 24, t.date);
      w16(buf, o + 26, cluster & 0xffff);
    };
    dotEntry(0, '.', c);
    dotEntry(32, '..', parent === this.rootCluster ? 0 : parent);
    this.dev.writeSector(this.clusterLba(c), buf);
    this.createSlot(dir, name, ATTR_DIR, c, 0);
    this.flush();
  }

  /** mkdir -p */
  mkdirs(path: string) {
    const parts = splitPath(path);
    for (let i = 1; i <= parts.length; i++) {
      const sub = parts.slice(0, i).join('/');
      const st = this.stat(sub);
      if (!st) this.mkdir(sub);
      else if (!st.dir) throw new FatError('ENOTDIR', sub);
    }
  }

  /** Deletes a file, or a directory (recursively when `recursive`). */
  unlink(path: string, recursive = false) {
    const { dir, slot } = this.lookup(path);
    if (!dir || !slot) throw new FatError('ENOENT', path);
    if (slot.dir) {
      const children = this.parseDir(this.readDir(slot.cluster));
      if (children.length && !recursive) throw new FatError('ENOTEMPTY', path);
      const base = splitPath(path).join('/');
      for (const child of children) this.unlink(`${base}/${child.name}`, true);
      // re-read: the parent may have been rewritten by nested calls (it is not, but be safe)
    }
    const fresh = this.lookup(path);
    if (fresh.dir && fresh.slot) {
      this.removeSlot(fresh.dir, fresh.slot);
      if (fresh.slot.cluster) this.freeChain(fresh.slot.cluster);
    }
    this.flush();
  }

  rename(from: string, to: string) {
    const src = this.lookup(from);
    if (!src.dir || !src.slot) throw new FatError('ENOENT', from);
    const dst = this.lookup(to);
    if (!dst.dir || dst.parent === null) throw new FatError('EINVAL', to);
    if (dst.slot) {
      const same = dst.parent === src.parent && dst.slot.offset === src.slot.offset;
      if (!same) throw new FatError('EEXIST', to);
    }
    const { slot } = src;
    if (slot.dir) {
      // refuse moving a directory into itself
      const fromParts = splitPath(from).map((p) => p.toUpperCase());
      const toParts = splitPath(to).map((p) => p.toUpperCase());
      if (toParts.length > fromParts.length && fromParts.every((p, i) => toParts[i] === p)) {
        throw new FatError('EINVAL', 'cannot move a directory into itself');
      }
    }
    // Remove first (so a case-only rename in the same dir can reuse the short name), then create.
    this.removeSlot(src.dir, slot);
    const target = src.parent === dst.parent ? this.readDir(dst.parent!) : dst.dir;
    this.createSlot(target, dst.name, slot.attr, slot.cluster, slot.size, slot.mtime);
    if (slot.dir && src.parent !== dst.parent && slot.cluster) {
      const d = this.readDir(slot.cluster);
      const parentRef = dst.parent === this.rootCluster ? 0 : dst.parent!;
      w16(d.buf, 32 + 20, parentRef >>> 16);
      w16(d.buf, 32 + 26, parentRef & 0xffff);
      this.writeDir(d, 32, 64);
    }
    this.flush();
  }

  /** Writes dirty FAT sectors to all FAT copies and refreshes FSInfo. */
  flush() {
    if (this.dirtyFat.size) {
      const sector = new Uint8Array(SECTOR);
      const view = new DataView(sector.buffer);
      for (const s of [...this.dirtyFat].sort((a, b) => a - b)) {
        for (let i = 0; i < 128; i++) view.setUint32(i * 4, this.fat[s * 128 + i] ?? 0, true);
        for (let f = 0; f < this.numFats; f++) this.dev.writeSector(this.fatStart + f * this.fatSize + s, sector);
      }
      this.dirtyFat.clear();
    }
    const fsinfo = new Uint8Array(SECTOR);
    this.dev.readSector(this.fsInfoSector, fsinfo);
    if (u32(fsinfo, 0) === 0x41615252) {
      w32(fsinfo, 488, this.freeCount);
      w32(fsinfo, 492, this.nextFree);
      this.dev.writeSector(this.fsInfoSector, fsinfo);
    }
    this.dev.flush?.();
  }

  /** Walks the tree (for seeding checks / export listings). */
  *walk(path = '/'): Generator<FatEntry & { path: string }> {
    const base = splitPath(path).join('/');
    for (const e of this.list(path)) {
      const p = base ? `${base}/${e.name}` : e.name;
      yield { ...e, path: p };
      if (e.dir) yield* this.walk(p);
    }
  }
}

export { ATTR_DIR, ATTR_RO };
