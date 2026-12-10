import type { ModuleId } from '@picocalc/board';
import type { FatEntry } from '@picocalc/storage';

export interface CardInfo {
  backend: 'opfs' | 'memory';
  warning: string;
  imageBytes: number;
  totalBytes: number;
  freeBytes: number;
  inserted: boolean;
  /** Set when the image holds no readable FAT32 volume. */
  error: string;
}

/** File-manager operations, run by the worker on the card image. */
export type FsOp =
  | { op: 'info' }
  | { op: 'list'; path: string }
  | { op: 'stat'; path: string }
  | { op: 'read'; path: string; pos: number; len: number }
  | { op: 'mkdirs'; path: string }
  | { op: 'unlink'; path: string; recursive?: boolean }
  | { op: 'rename'; from: string; to: string }
  | { op: 'openWrite'; path: string; size: number }
  | { op: 'write'; handle: number; data: ArrayBuffer }
  | { op: 'close'; handle: number; abort?: boolean }
  | { op: 'format'; seed: boolean }
  | { op: 'imageRead'; pos: number; len: number }
  | { op: 'importBegin'; size: number }
  | { op: 'importWrite'; pos: number; data: ArrayBuffer }
  | { op: 'importEnd' }
  /** Writes a .uf2/.bin from the card into the module's flash, persists it and resets. */
  | { op: 'flash'; path: string };

export type FsResult = FatEntry[] | FatEntry | null | CardInfo | ArrayBuffer | number | string | undefined;

/** Messages from the UI thread to the emulator worker. */
export type ToWorker =
  /** The page has finished drawing: the worker may start downloading a new card's stock files. */
  | { t: 'uiReady' }
  /** `firmware` is used when the module has no saved flash (or `fresh` is set). */
  | { t: 'boot'; module: ModuleId; firmware: ArrayBuffer; name: string; fresh?: boolean }
  /** Flashes an image picked on the PC, persists it and resets. */
  | { t: 'flash'; image: ArrayBuffer; name: string }
  | { t: 'key'; id: string; down: boolean }
  | { t: 'releaseAll' }
  | { t: 'reset' }
  /** Power-on reset with Up held, as holding Up while switching on enters the loader's menu. */
  | { t: 'bootLoader' }
  | { t: 'pause'; paused: boolean }
  | { t: 'uart'; bytes: number[] }
  | { t: 'battery'; percent: number; charging: boolean }
  /** port: a channel straight to the audio worklet (sent once), so samples skip the UI thread. */
  | { t: 'audio'; enabled: boolean; port?: MessagePort }
  | { t: 'speed'; factor: number }
  /** On: stretch simulated cycles so time keeps wall-clock pace on a slow host (default on). */
  | { t: 'realtimeClock'; on: boolean }
  | { t: 'fs'; id: number; op: FsOp };

/** Messages from the emulator worker to the UI thread. */
export type FromWorker =
  | { t: 'ready' }
  | { t: 'booted'; module: ModuleId; firmware: string; fromFlash: boolean }
  | { t: 'frame'; pixels: ArrayBuffer }
  | { t: 'uart'; bytes: number[] }
  | { t: 'led'; on: boolean }
  | { t: 'backlight'; lcd: number; keyboard: number }
  | { t: 'audio'; samples: Float32Array }
  /** clockMhz: the CPU clock the host sustains in real time (cpuHz / timeScale). */
  | { t: 'stats'; mhz: number; realtime: number; uptimeMs: number; clockMhz: number }
  | { t: 'power'; on: boolean }
  | { t: 'battery-flash'; percent: number }
  | { t: 'card'; info: CardInfo }
  /** Downloading the stock files onto a new or reformatted card (bytes; failed counts files). */
  | { t: 'seed'; state: 'progress' | 'done'; done: number; total: number; files: number; failed: number }
  | { t: 'sd-activity'; write: boolean }
  | { t: 'fs-done'; id: number; ok: true; result: FsResult }
  | { t: 'fs-done'; id: number; ok: false; error: string; code: string }
  | { t: 'error'; message: string };
