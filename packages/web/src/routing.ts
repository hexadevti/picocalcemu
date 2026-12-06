import { isEspImage, uf2Chip } from '@picocalc/board';
import { MAX_UPLOAD, FOLDERS } from './folders';

export { MAX_UPLOAD, FOLDERS };

/** Where an upload lands on the card when no folder is chosen, by extension ('' = card root). */
export const EXT_FOLDER: Record<string, string> = {
  bas: '',
  py: '',
  lua: '',
  nes: 'nes',
  mp3: 'music',
  wav: 'music',
  fnt: 'fonts',
};

export function extOf(name: string) {
  return (name.match(/\.([^./]+)$/)?.[1] ?? '').toLowerCase();
}

/** Extensions whose folder depends on the file's first bytes (see routeUpload). */
export const SNIFFED = new Set(['uf2', 'bin']);
/** Bytes routeUpload needs: a merged ESP32-P4 image has its bootloader at 0x2000. */
export const HEAD_BYTES = 0x2000 + 16;

/**
 * Picks the folder for a file. A .uf2 goes to pico1-apps/ or pico2-apps/ by the family ID of its
 * first block(s); a .bin that is an ESP32 image goes to esp32p4-apps/. `head` should hold the
 * file's first HEAD_BYTES.
 */
export function routeUpload(name: string, head?: Uint8Array): string {
  const ext = extOf(name);
  if (ext === 'uf2') {
    return head && uf2Chip(head) === 'rp2350' ? 'pico2-apps' : 'pico1-apps';
  }
  if (ext === 'bin') return head && isEspImage(head) ? 'esp32p4-apps' : '';
  return EXT_FOLDER[ext] ?? '';
}

/** Makes a received name safe for FAT: no path separators, reserved characters or leading dots. */
export function cleanName(name: string) {
  return String(name)
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '')
    .slice(0, 200);
}

export function joinPath(folder: string, name: string) {
  return folder ? `${folder}/${name}` : name;
}
