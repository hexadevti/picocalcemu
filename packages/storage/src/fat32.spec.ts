import { describe, expect, it } from 'vitest';
import { Fat32, FatError, formatFat32, SECTOR, type BlockDevice } from './fat32.js';

class Mem implements BlockDevice {
  readonly data: Uint8Array;
  readonly sectorCount: number;
  constructor(bytes: number) {
    this.data = new Uint8Array(bytes);
    this.sectorCount = bytes / SECTOR;
  }
  readSector(lba: number, out: Uint8Array) {
    out.set(this.data.subarray(lba * SECTOR, (lba + 1) * SECTOR));
  }
  writeSector(lba: number, d: Uint8Array) {
    this.data.set(d.subarray(0, SECTOR), lba * SECTOR);
  }
}

function fresh(mb = 64) {
  const dev = new Mem(mb * 1024 * 1024);
  formatFat32(dev, { label: 'PICOCALC' });
  return { dev, fs: Fat32.mount(dev) };
}

const bytes = (n: number, seed = 1) => new Uint8Array(n).map((_, i) => (i * 31 + seed) & 0xff);

describe('Fat32', () => {
  it('formats an MBR-partitioned FAT32 volume and mounts it', () => {
    const { dev, fs } = fresh();
    expect(dev.data[446 + 4]).toBe(0x0c);
    expect(fs.partStart).toBe(2048);
    expect(fs.clusterCount).toBeGreaterThanOrEqual(65525);
    expect(fs.list('/')).toEqual([]);
    expect(fs.freeBytes).toBe((fs.clusterCount - 1) * fs.clusterBytes);
  });

  it('writes, lists and reads files with short and long names', () => {
    const { dev, fs } = fresh();
    fs.mkdirs('pico1-apps');
    fs.writeFile('pico1-apps/PicoMite.uf2', bytes(70000));
    fs.writeFile('README.TXT', new TextEncoder().encode('hello'));
    fs.writeFile('main.py', new TextEncoder().encode('print(1)'));
    fs.writeFile('A very long file name with spaces.bas', bytes(10));
    fs.writeFile('empty', new Uint8Array(0));

    const names = fs.list('/').map((e) => e.name).sort();
    expect(names).toEqual(['A very long file name with spaces.bas', 'README.TXT', 'empty', 'main.py', 'pico1-apps']);
    expect(fs.list('pico1-apps')).toMatchObject([{ name: 'PicoMite.uf2', size: 70000, dir: false }]);
    expect(fs.readFile('/pico1-apps/picomite.UF2')).toEqual(bytes(70000));
    expect(new TextDecoder().decode(fs.readFile('MAIN.PY'))).toBe('print(1)');
    expect(fs.readFile('empty').length).toBe(0);
    expect(fs.readRange('pico1-apps/PicoMite.uf2', 69990, 100)).toEqual(bytes(70000).subarray(69990));

    // survives a remount
    const again = Fat32.mount(dev);
    expect(again.readFile('A very long file name with spaces.bas')).toEqual(bytes(10));
    expect(again.freeBytes).toBe(fs.freeBytes);
  });

  it('generates unique ~N short names', () => {
    const { fs } = fresh();
    for (let i = 0; i < 12; i++) fs.writeFile(`longfilename-${i}.mp3`, bytes(i + 1, i));
    for (let i = 0; i < 12; i++) expect(fs.readFile(`longfilename-${i}.mp3`)).toEqual(bytes(i + 1, i));
  });

  it('overwrites, renames, moves and deletes', () => {
    const { fs } = fresh();
    const free0 = fs.freeBytes;
    fs.mkdirs('a/b');
    fs.writeFile('a/b/x.bin', bytes(100000));
    fs.writeFile('a/b/x.bin', bytes(10, 9)); // overwrite frees the old chain
    expect(fs.stat('a/b/x.bin')?.size).toBe(10);
    fs.rename('a/b/x.bin', 'a/y.bin');
    expect(fs.exists('a/b/x.bin')).toBe(false);
    expect(fs.readFile('a/y.bin')).toEqual(bytes(10, 9));
    fs.rename('a/b', 'c');
    expect(fs.list('c')).toEqual([]);
    fs.writeFile('c/z', bytes(5));
    expect(() => fs.unlink('c')).toThrow(FatError);
    fs.unlink('c', true);
    fs.unlink('a', true);
    expect(fs.list('/')).toEqual([]);
    expect(fs.freeBytes).toBe(free0);
  });

  it('grows directories past one cluster', () => {
    const { fs } = fresh();
    fs.mkdir('many');
    for (let i = 0; i < 300; i++) fs.writeFile(`many/file number ${i}.txt`, new Uint8Array([i & 0xff]));
    const list = fs.list('many');
    expect(list.length).toBe(300);
    expect(fs.readFile('many/file number 299.txt')[0]).toBe(299 & 0xff);
  });

  it('streams large files in chunks', () => {
    const { fs } = fresh(128);
    const w = fs.createWriter('big.img');
    const chunk = bytes(1024 * 1024 + 7);
    for (let i = 0; i < 5; i++) w.write(chunk);
    w.close();
    expect(fs.stat('big.img')?.size).toBe(5 * chunk.length);
    expect(fs.readRange('big.img', 3 * chunk.length, 16)).toEqual(chunk.subarray(0, 16));
  });

  it('refuses invalid names and full disks', () => {
    const { fs } = fresh();
    expect(() => fs.writeFile('bad:name', bytes(1))).toThrow(/invalid/);
    expect(() => fs.writeFile('nodir/file', bytes(1))).toThrow(/ENOENT/);
    expect(() => fs.writeFile('huge', new Uint8Array(fs.freeBytes + 1))).toThrow(/ENOSPC/);
  });
});
