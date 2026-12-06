import { SECTOR, type BlockDevice } from './fat32.js';

/**
 * An in-memory block device that only stores sectors that were written: a 1 GB card that holds
 * 10 MB of files costs about 10 MB. Unwritten sectors read as zeros.
 */
export class SparseBlockDevice implements BlockDevice {
  private readonly sectors = new Map<number, Uint8Array>();

  constructor(readonly sectorCount: number) {}

  static ofSize(bytes: number) {
    return new SparseBlockDevice(Math.floor(bytes / SECTOR));
  }

  get storedBytes() {
    return this.sectors.size * SECTOR;
  }

  readSector(lba: number, out: Uint8Array) {
    const s = this.sectors.get(lba);
    if (s) out.set(s);
    else out.fill(0, 0, SECTOR);
  }

  writeSector(lba: number, data: Uint8Array) {
    let s = this.sectors.get(lba);
    if (!s) {
      // All-zero sectors that were never written stay unstored.
      if (isZero(data)) return;
      s = new Uint8Array(SECTOR);
      this.sectors.set(lba, s);
    }
    s.set(data.subarray(0, SECTOR));
  }
}

function isZero(d: Uint8Array) {
  for (let i = 0; i < SECTOR; i++) if (d[i]) return false;
  return true;
}
