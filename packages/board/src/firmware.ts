/** UF2 and raw binary firmware handling. */

export const UF2_MAGIC_START0 = 0x0a324655;
export const UF2_MAGIC_START1 = 0x9e5d5157;
export const UF2_MAGIC_END = 0x0ab16f30;
const UF2_FLAG_NOT_MAIN_FLASH = 0x00000001;
const UF2_FLAG_FAMILY_ID = 0x00002000;

export const FAMILY = {
  RP2040: 0xe48bff56,
  ABSOLUTE: 0xe48bff57,
  DATA: 0xe48bff58,
  RP2350_ARM_S: 0xe48bff59,
  RP2350_RISCV: 0xe48bff5a,
  RP2350_ARM_NS: 0xe48bff5b,
} as const;

export interface Uf2Block {
  address: number;
  data: Uint8Array;
  familyId: number | null;
}

export function isUf2(bytes: Uint8Array) {
  if (bytes.length < 512) return false;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return v.getUint32(0, true) === UF2_MAGIC_START0 && v.getUint32(4, true) === UF2_MAGIC_START1;
}

export function parseUf2(bytes: Uint8Array): Uf2Block[] {
  const blocks: Uf2Block[] = [];
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let off = 0; off + 512 <= bytes.length; off += 512) {
    if (
      v.getUint32(off, true) !== UF2_MAGIC_START0 ||
      v.getUint32(off + 4, true) !== UF2_MAGIC_START1 ||
      v.getUint32(off + 508, true) !== UF2_MAGIC_END
    ) {
      continue;
    }
    const flags = v.getUint32(off + 8, true);
    if (flags & UF2_FLAG_NOT_MAIN_FLASH) continue;
    const address = v.getUint32(off + 12, true);
    const size = Math.min(v.getUint32(off + 16, true), 476);
    const familyId = flags & UF2_FLAG_FAMILY_ID ? v.getUint32(off + 28, true) : null;
    blocks.push({ address, data: bytes.subarray(off + 32, off + 32 + size), familyId });
  }
  return blocks;
}

/** Families present in a UF2 (ignoring the RP2350 "absolute" helper block). */
export function uf2Families(bytes: Uint8Array): number[] {
  const set = new Set<number>();
  for (const b of parseUf2(bytes)) {
    if (b.familyId !== null && b.familyId !== FAMILY.ABSOLUTE) set.add(b.familyId);
  }
  return [...set];
}

export type ChipFamily = 'rp2040' | 'rp2350' | 'unknown';

export function uf2Chip(bytes: Uint8Array): ChipFamily {
  const fams = uf2Families(bytes);
  if (fams.includes(FAMILY.RP2040)) return 'rp2040';
  if (fams.some((f) => f === FAMILY.RP2350_ARM_S || f === FAMILY.RP2350_ARM_NS || f === FAMILY.RP2350_RISCV)) {
    return 'rp2350';
  }
  return 'unknown';
}

/**
 * Writes a firmware image (UF2 or raw .bin) into a flash array mapped at `flashBase`.
 * Returns the number of bytes written.
 */
export function writeFirmware(flash: Uint8Array, image: Uint8Array, flashBase = 0x10000000): number {
  if (!isUf2(image)) {
    flash.set(image.subarray(0, flash.length), 0);
    return Math.min(image.length, flash.length);
  }
  let written = 0;
  for (const block of parseUf2(image)) {
    const offset = block.address - flashBase;
    if (offset < 0 || offset + block.data.length > flash.length) continue;
    flash.set(block.data, offset);
    written += block.data.length;
  }
  return written;
}
