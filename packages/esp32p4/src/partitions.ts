const TABLE = 0x8000;
const TABLE_SIZE = 0xc00;
const DEFAULT_APP = 0x10000;

export interface Partition {
  label: string;
  type: number;
  subtype: number;
  offset: number;
  size: number;
}

const u32 = (f: Uint8Array, o: number) => (f[o] | (f[o + 1] << 8) | (f[o + 2] << 16) | (f[o + 3] << 24)) >>> 0;

/** The partition table at flash 0x8000 (empty when there is none). */
export function readPartitions(flash: Uint8Array): Partition[] {
  const out: Partition[] = [];
  for (let o = TABLE; o < TABLE + TABLE_SIZE && flash[o] === 0xaa && flash[o + 1] === 0x50; o += 32) {
    let label = '';
    for (let k = 12; k < 28 && flash[o + k]; k++) label += String.fromCharCode(flash[o + k]);
    out.push({ label, type: flash[o + 2], subtype: flash[o + 3], offset: u32(flash, o + 4), size: u32(flash, o + 8) });
  }
  return out;
}

/** esp_rom_crc32_le(UINT32_MAX, ...) over the 4-byte OTA sequence number. */
function seqCrc(f: Uint8Array, o: number) {
  let c = 0;
  for (let i = 0; i < 4; i++) {
    c ^= f[o + i];
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c >>> 0;
}

/**
 * The flash offset of the app the second-stage bootloader would start: the OTA slot the newer
 * valid otadata entry selects, else the factory app, else the first OTA slot. A choice without an
 * image falls back to any app partition that has one. Without a partition table: 0x10000.
 */
export function bootAppOffset(flash: Uint8Array): number {
  const parts = readPartitions(flash);
  const apps = parts.filter((p) => p.type === 0);
  if (!apps.length) return DEFAULT_APP;
  const factory = apps.find((p) => p.subtype === 0);
  const ota = apps.filter((p) => p.subtype >= 0x10 && p.subtype < 0x20).sort((a, b) => a.subtype - b.subtype);
  const otadata = parts.find((p) => p.type === 1 && p.subtype === 0);
  const hasImage = (p: Partition | undefined) => !!p && flash[p.offset] === 0xe9;

  let chosen: Partition | undefined;
  if (otadata && ota.length) {
    let best = 0;
    for (const o of [otadata.offset, otadata.offset + 0x1000]) {
      const seq = u32(flash, o);
      const state = u32(flash, o + 24);
      // ESP_OTA_IMG_INVALID (3) and ESP_OTA_IMG_ABORTED (4) entries are skipped.
      if (seq === 0xffffffff || seq === 0 || state === 3 || state === 4 || u32(flash, o + 28) !== seqCrc(flash, o)) continue;
      if (seq > best) best = seq;
    }
    if (best) chosen = ota[(best - 1) % ota.length];
  }
  if (!hasImage(chosen)) chosen = factory ?? ota[0];
  if (!hasImage(chosen)) chosen = apps.find(hasImage) ?? chosen;
  return (chosen ?? apps[0]).offset;
}
