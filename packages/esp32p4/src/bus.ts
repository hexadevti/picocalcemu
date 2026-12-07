/**
 * The ESP32-P4 address space as seen by the HP cores: RAM, ROM and MMU-mapped flash/PSRAM in
 * 64 KB pages (the MMU page size), peripherals in 4 KB blocks.
 */

/** A memory-mapped register block. Offsets are from the block base; accesses are 1, 2 or 4 bytes. */
export interface Io {
  read(off: number, size: number): number;
  write(off: number, value: number, size: number): void;
}

/** A RAM or ROM backing buffer with typed views over the same bytes. */
export class Mem {
  readonly u8: Uint8Array;
  readonly u16: Uint16Array;
  readonly i32: Int32Array;
  /** Per 256 bytes: 1 if compiled code was built from them (see RvJit). */
  readonly code: Uint8Array;
  /** Byte address in the wasm arena (see wjit.ts), or -1 for a Mem of its own. */
  readonly host: number;
  /** `at`: place it in a shared buffer at byte `host`, with its code map at byte `code`. */
  constructor(
    readonly size: number,
    at?: { buf: ArrayBuffer; host: number; code: number },
  ) {
    const buf = at?.buf ?? new ArrayBuffer(size);
    const off = at?.host ?? 0;
    this.u8 = new Uint8Array(buf, off, size);
    this.u16 = new Uint16Array(buf, off, size >>> 1);
    this.i32 = new Int32Array(buf, off, size >>> 2);
    this.code = at ? new Uint8Array(buf, at.code, (size >>> 8) + 1) : new Uint8Array((size >>> 8) + 1);
    this.host = at ? at.host : -1;
  }
}

export interface Page {
  m: Mem;
  /** Byte offset of the page start in m. */
  base: number;
  ro: boolean;
  /** m's views and code map, copied here to save compiled code a load per access. */
  u8: Uint8Array;
  u16: Uint16Array;
  i32: Int32Array;
  code: Uint8Array;
}

export class Bus {
  /** Per 64 KB: the RAM/ROM page there, or null. */
  readonly pages: (Page | null)[] = new Array(65536).fill(null);
  /** The same for stores: null for ROM too. */
  readonly wpages: (Page | null)[] = new Array(65536).fill(null);
  /** IO blocks by 4 KB page, two levels (1 MB, then 4 KB): a Map lookup per access was measurable. */
  private readonly ios: ((Io | null)[] | null)[] = new Array(4096).fill(null);
  /** Called for accesses that hit nothing. */
  onUnmapped: (addr: number, write: boolean, value: number) => void = () => {};
  /** Stores by any agent: harts use it to break LR reservations. */
  onStore: ((addr: number) => void) | null = null;
  /**
   * Call onStore on stores: set while some core holds an LR reservation (and until the next store
   * after it lets go), so compiled code can store directly the rest of the time.
   */
  get watch() {
    return this._watch;
  }
  set watch(v: boolean) {
    this._watch = v;
    if (this.flags) this.flags[this.watchAt] = v ? 1 : 0;
  }
  private _watch = false;
  /**
   * Mirrors for compiled wasm code (see wjit.ts), all in the arena: per 64 KB page `host - page
   * base` or 1 (unmapped; read-only too in wpt), and the word the watch flag is kept in.
   */
  private pt: Int32Array | null = null;
  private wpt: Int32Array | null = null;
  private flags: Int32Array | null = null;
  private watchAt = 0;
  /** A store hit bytes marked as compiled code. */
  onCodeWrite: ((m: Mem, off: number) => void) | null = null;
  /** The address map changed (code compiled from the old mapping is stale). */
  onRemap: (() => void) | null = null;

  /** Maps `size` bytes (64 KB multiple) of `m` from `offset` at `addr`. */
  map(addr: number, size: number, m: Mem, offset = 0, ro = false) {
    for (let i = 0; i < size; i += 0x10000) {
      const pg: Page = { m, base: offset + i, ro, u8: m.u8, u16: m.u16, i32: m.i32, code: m.code };
      this.pages[((addr + i) >>> 16) & 0xffff] = pg;
      this.wpages[((addr + i) >>> 16) & 0xffff] = ro ? null : pg;
      this.mirror(((addr + i) >>> 16) & 0xffff);
    }
    this.onRemap?.();
  }

  unmap(addr: number, size = 0x10000) {
    for (let i = 0; i < size; i += 0x10000) {
      this.pages[((addr + i) >>> 16) & 0xffff] = null;
      this.wpages[((addr + i) >>> 16) & 0xffff] = null;
      this.mirror(((addr + i) >>> 16) & 0xffff);
    }
    this.onRemap?.();
  }

  /**
   * Keeps page tables in `i32` (an arena) at byte addresses `pt`/`wpt` in step with the map, and
   * the watch flag at byte `watchAt`.
   */
  attach(i32: Int32Array, pt: number, wpt: number, watchAt: number) {
    this.pt = i32.subarray(pt >> 2, (pt >> 2) + 65536);
    this.wpt = i32.subarray(wpt >> 2, (wpt >> 2) + 65536);
    this.flags = i32;
    this.watchAt = watchAt >> 2;
    for (let v = 0; v < 65536; v++) this.mirror(v);
    this.watch = this._watch;
  }

  private mirror(vpn: number) {
    if (!this.pt) return;
    const p = this.pages[vpn];
    let d = 1;
    if (p && p.m.host >= 0 && ((p.m.host + p.base) & 0xffff) === 0) d = (p.m.host + p.base - (vpn << 16)) | 0;
    this.pt[vpn] = d;
    this.wpt![vpn] = p && !p.ro ? d : 1;
  }

  /** Maps a register block over `size` bytes (4 KB multiple). */
  mapIo(addr: number, size: number, io: Io) {
    for (let i = 0; i < size; i += 0x1000) {
      const a = (addr + i) >>> 0;
      (this.ios[a >>> 20] ??= new Array(256).fill(null))[(a >>> 12) & 255] = io;
    }
  }

  /** The RAM/ROM page holding addr (for fast instruction fetch), or null. */
  page(addr: number): Page | null {
    return this.pages[addr >>> 16];
  }

  read8(a: number): number {
    const p = this.pages[a >>> 16];
    if (p) return p.m.u8[p.base + (a & 0xffff)];
    return this.io(a, 1) & 0xff;
  }

  read16(a: number): number {
    const p = this.pages[a >>> 16];
    if (p) {
      const o = p.base + (a & 0xffff);
      if (!(o & 1)) return p.m.u16[o >>> 1];
      return p.m.u8[o] | (this.read8(a + 1) << 8);
    }
    return this.io(a, 2) & 0xffff;
  }

  read32(a: number): number {
    const p = this.pages[a >>> 16];
    if (p) {
      const o = p.base + (a & 0xffff);
      if (!(o & 3)) return p.m.i32[o >>> 2];
      if ((a & 0xffff) <= 0xfffc) {
        const u = p.m.u8;
        return u[o] | (u[o + 1] << 8) | (u[o + 2] << 16) | (u[o + 3] << 24);
      }
      return this.read16(a) | (this.read16(a + 2) << 16);
    }
    return this.io(a, 4) | 0;
  }

  write8(a: number, v: number) {
    const p = this.pages[a >>> 16];
    if (this.watch) this.onStore?.(a);
    if (p) {
      if (p.ro) return;
      const o = p.base + (a & 0xffff);
      p.m.u8[o] = v;
      if (p.code[o >>> 8] !== 0) this.onCodeWrite?.(p.m, o);
      return;
    }
    this.ioW(a, v & 0xff, 1);
  }

  write16(a: number, v: number) {
    const p = this.pages[a >>> 16];
    if (this.watch) this.onStore?.(a);
    if (p) {
      if (p.ro) return;
      const o = p.base + (a & 0xffff);
      if (!(o & 1)) {
        p.m.u16[o >>> 1] = v;
        if (p.code[o >>> 8] !== 0) this.onCodeWrite?.(p.m, o);
      } else {
        this.write8(a, v);
        this.write8(a + 1, v >>> 8);
      }
      return;
    }
    this.ioW(a, v & 0xffff, 2);
  }

  write32(a: number, v: number) {
    const p = this.pages[a >>> 16];
    if (this.watch) this.onStore?.(a);
    if (p) {
      if (p.ro) return;
      const o = p.base + (a & 0xffff);
      if (!(o & 3)) {
        p.m.i32[o >>> 2] = v;
        if (p.code[o >>> 8] !== 0) this.onCodeWrite?.(p.m, o);
      } else {
        this.write16(a, v);
        this.write16(a + 2, v >>> 16);
      }
      return;
    }
    this.ioW(a, v, 4);
  }

  private io(a: number, size: number): number {
    const io = this.ios[a >>> 20]?.[(a >>> 12) & 255];
    if (io) {
      const off = a & 0xfff;
      if (size === 4 || !(off & 3)) return io.read(off, size);
      // A narrow access to the middle of a register: read the word, take the lane.
      return io.read(off & ~3, 4) >>> ((off & 3) * 8);
    }
    this.onUnmapped(a >>> 0, false, 0);
    return 0;
  }

  private ioW(a: number, v: number, size: number) {
    const io = this.ios[a >>> 20]?.[(a >>> 12) & 255];
    if (io) {
      io.write(a & 0xfff, v, size);
      return;
    }
    this.onUnmapped(a >>> 0, true, v);
  }
}
