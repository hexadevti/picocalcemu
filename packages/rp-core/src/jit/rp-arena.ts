/**
 * picocalcemu: the RP2350's memory as one WebAssembly.Memory, so blocks compiled to wasm
 * (m33-wasm.ts) reach SRAM, flash and the cores' registers directly.
 *
 * Layout (byte offsets):
 *   0x000000  per-core state, CTX_SIZE each: R0-R15, then the mirrored core fields below
 *   0x010000  BSTART: start address of the block at each table index
 *   0x050000  BVALID: 1 while the block at each table index is valid
 *   0x060000  link slots of compiled exits (table index of the block they call)
 *   0x160000  side exit counters
 *   0x1a0000  dispatch cache for indirect exits: tags, then table indexes
 *   0x1b0000  code pages (M0Jit.codePages)
 *   0x200000  SRAM (520 KB)
 *   0x300000  flash (16 MB)
 */

export const CTX_SIZE = 0x100;
/** Offsets in a core's state. Flags and the other booleans are i32 0/1. */
export const C_N = 0x40;
export const C_Z = 0x44;
export const C_C = 0x48;
export const C_V = 0x4c;
export const C_SPINIO = 0x50;
export const C_EXCL = 0x54;
export const C_WAIT = 0x58;
export const C_IRQ = 0x5c;
/** core.cycles (f64). */
export const C_CYC = 0x60;
/** The link slot of the exit a block left through without a linked block (0: none). */
export const C_LNK = 0x68;
/** Spin detection of compiled loops (see CortexM0Core.spinCheck): mark, target, count, valid, then R0-R14 and the flags. */
export const C_SMARK = 0x70;
export const C_STARGET = 0x74;
export const C_SCOUNT = 0x78;
export const C_SVALID = 0x7c;
export const C_SREGS = 0x80;

/** XIP direct-read window for inline flash loads (QMI directLimit minus 3/1/0, directShift). */
export const G_DLIM4 = 0x1000;
export const G_DLIM2 = 0x1004;
export const G_DLIM1 = 0x1008;
export const G_DSHIFT = 0x100c;

export const BSTART = 0x10000;
export const BVALID = 0x50000;
export const MAX_BLOCKS = 0x10000;
export const LINKS = 0x60000;
export const LINKS_END = 0x160000;
export const SIDES = 0x160000;
export const SIDES_END = 0x1a0000;
export const CACHE_TAGS = 0x1a0000;
export const CACHE_VALS = 0x1a4000;
export const CACHE_BITS = 12;
export const CODE_PAGES = 0x1b0000;
export const SRAM_AT = 0x200000;
export const SRAM_SIZE = 520 * 1024;
export const FLASH_AT = 0x300000;
export const FLASH_SIZE = 16 * 1024 * 1024;
const TOTAL = FLASH_AT + FLASH_SIZE;

export class RpArena {
  readonly memory = new WebAssembly.Memory({ initial: TOTAL >>> 16, maximum: TOTAL >>> 16 });
  readonly buffer = this.memory.buffer;
  readonly u8 = new Uint8Array(this.buffer);
  readonly i32 = new Int32Array(this.buffer);
  readonly f64 = new Float64Array(this.buffer);
  readonly sram = new Uint8Array(this.buffer, SRAM_AT, SRAM_SIZE);
  readonly flash = new Uint8Array(this.buffer, FLASH_AT, FLASH_SIZE);
  readonly codePages = new Uint8Array(this.buffer, CODE_PAGES, SRAM_SIZE >>> 8);

  /** Core `index`'s registers, as CortexM0Core.registers. */
  registers(index: number) {
    return new Uint32Array(this.buffer, index * CTX_SIZE, 16);
  }
}
