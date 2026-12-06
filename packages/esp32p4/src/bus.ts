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
  constructor(readonly size: number) {
    const buf = new ArrayBuffer(size);
    this.u8 = new Uint8Array(buf);
    this.u16 = new Uint16Array(buf);
    this.i32 = new Int32Array(buf);
    this.code = new Uint8Array((size >>> 8) + 1);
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
  watch = false;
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
    }
    this.onRemap?.();
  }

  unmap(addr: number, size = 0x10000) {
    for (let i = 0; i < size; i += 0x10000) {
      this.pages[((addr + i) >>> 16) & 0xffff] = null;
      this.wpages[((addr + i) >>> 16) & 0xffff] = null;
    }
    this.onRemap?.();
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
