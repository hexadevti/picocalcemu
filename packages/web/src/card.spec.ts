import type { PicoCalc, SdCardSpi } from '@picocalc/board';
import { Fat32 } from '@picocalc/storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Card } from './card';
import { cleanName, routeUpload } from './routing';

/** Just enough of a board for the card: the SPI slot. */
const fakeBoard = () => ({ sdCard: null as SdCardSpi | null }) as unknown as PicoCalc;

describe('Card (memory backend)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('formats and seeds a new card', async () => {
    const card = await Card.open(async (fs) => fs.writeFile('main.lua', new TextEncoder().encode('print(1)')));
    expect(card.backend).toBe('memory');
    expect(card.warning).toMatch(/memory only/);
    const names = card.list('/').map((e) => e.name);
    expect(names).toEqual(expect.arrayContaining(['pico1-apps', 'pico2-apps', 'esp32p4-apps', 'main.lua']));
    expect(card.info().freeBytes).toBeGreaterThan(200 * 1024 * 1024);
  });

  it('ejects the card while changing it and re-inserts a fresh card after', async () => {
    const card = await Card.open(async () => {});
    const board = fakeBoard();
    vi.runAllTimers();
    card.attach(board);
    const first = board.sdCard;
    expect(first).not.toBeNull();

    const h = card.openWrite('pico1-apps/app.uf2', 3000);
    expect(board.sdCard).toBeNull();
    card.write(h, new Uint8Array(3000).fill(9));
    vi.runAllTimers();
    expect(board.sdCard).toBeNull(); // still held by the open writer
    card.close(h);
    vi.runAllTimers();
    expect(board.sdCard).not.toBeNull();
    expect(board.sdCard).not.toBe(first);
    expect(card.readAll('pico1-apps/app.uf2')).toEqual(new Uint8Array(3000).fill(9));
  });

  it('re-reads the volume after the guest wrote to the card', async () => {
    const card = await Card.open(async () => {});
    const board = fakeBoard();
    vi.runAllTimers();
    card.attach(board);
    expect(card.list('/').some((e) => e.name === 'SAVED.BAS')).toBe(false);
    // The guest writes a file through its own FAT driver...
    Fat32.mount(card.dev).writeFile('SAVED.BAS', new TextEncoder().encode('10 PRINT'));
    (board.sdCard as SdCardSpi).onActivity!(true, 0);
    // ...and the file manager sees it.
    expect(card.list('/').some((e) => e.name === 'SAVED.BAS')).toBe(true);
  });

  it('refuses uploads that do not fit and drops aborted ones', async () => {
    const card = await Card.open(async () => {});
    expect(() => card.openWrite('big.img', 2 * 1024 * 1024 * 1024)).toThrow(/ENOSPC/);
    const h = card.openWrite('part.bin', 10);
    card.write(h, new Uint8Array(5));
    card.close(h, true);
    expect(card.stat('part.bin')).toBeNull();
  });

  it('round-trips a raw image', async () => {
    const a = await Card.open(async (fs) => fs.writeFile('x.txt', new Uint8Array([1, 2, 3])));
    const size = a.info().imageBytes;
    const b = await Card.open(async () => {});
    b.importBegin(size);
    const piece = 4 * 1024 * 1024;
    for (let pos = 0; pos < 64 * 1024 * 1024; pos += piece) b.importWrite(pos, a.readImage(pos, piece));
    b.importEnd();
    expect(b.readAll('x.txt')).toEqual(new Uint8Array([1, 2, 3]));
  });
});

describe('upload routing', () => {
  const uf2Head = (family: number) => {
    const b = new Uint8Array(512);
    const v = new DataView(b.buffer);
    v.setUint32(0, 0x0a324655, true);
    v.setUint32(4, 0x9e5d5157, true);
    v.setUint32(8, 0x2000, true);
    v.setUint32(28, family, true);
    v.setUint32(508, 0x0ab16f30, true);
    return b;
  };

  it('routes by extension and UF2 family', () => {
    expect(routeUpload('PicoMite.uf2', uf2Head(0xe48bff56))).toBe('pico1-apps');
    expect(routeUpload('PicoMite2.UF2', uf2Head(0xe48bff59))).toBe('pico2-apps');
    const app = new Uint8Array(64);
    app[0] = 0xe9;
    expect(routeUpload('app.bin', app)).toBe('esp32p4-apps');
    const merged = new Uint8Array(0x2010);
    merged[0x2000] = 0xe9;
    expect(routeUpload('merged.bin', merged)).toBe('esp32p4-apps');
    expect(routeUpload('data.bin', new Uint8Array(0x2010))).toBe('');
    expect(routeUpload('song.mp3')).toBe('music');
    expect(routeUpload('game.nes')).toBe('nes');
    expect(routeUpload('prog.bas')).toBe('');
    expect(routeUpload('notes.txt')).toBe('');
  });

  it('cleans names', () => {
    expect(cleanName('../a/b:c?.txt')).toBe('_a_b_c_.txt');
    expect(cleanName('  .hidden. ')).toBe('hidden');
  });
});
