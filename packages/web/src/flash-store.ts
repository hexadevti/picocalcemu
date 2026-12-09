/// <reference lib="webworker" />
/**
 * Per-module flash images in OPFS (`/flash/<module>.bin` + `.json`), so what was flashed (and,
 * later, what firmware saves to its own flash) survives reloads.
 */
import type { ModuleId } from '@picocalc/board';

interface FlashMeta {
  name: string;
  savedAt: number;
}

async function dir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('flash', { create: true });
}

/**
 * Only one sync handle may be open on a file. Saves in this worker are queued (see saveFlash), but
 * on a reload the previous page's worker can still be saving for a moment: retry briefly.
 */
async function openSync(fh: FileSystemFileHandle): Promise<FileSystemSyncAccessHandle> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fh.createSyncAccessHandle();
    } catch (e) {
      const locked = e instanceof DOMException && e.name === 'NoModificationAllowedError';
      if (!locked || attempt >= 10) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

async function writeFile(name: string, data: Uint8Array) {
  const fh = await (await dir()).getFileHandle(name, { create: true });
  const h = await openSync(fh);
  try {
    h.truncate(0);
    h.write(data, { at: 0 });
    h.flush();
  } finally {
    h.close();
  }
}

async function readFile(name: string): Promise<Uint8Array | null> {
  try {
    const fh = await (await dir()).getFileHandle(name);
    const h = await openSync(fh);
    try {
      const out = new Uint8Array(h.getSize());
      h.read(out, { at: 0 });
      return out;
    } finally {
      h.close();
    }
  } catch {
    return null;
  }
}

export async function loadFlash(module: ModuleId): Promise<{ data: Uint8Array; name: string } | null> {
  const data = await readFile(`${module}.bin`);
  if (!data || !data.length) return null;
  const metaBytes = await readFile(`${module}.json`);
  let name = 'saved flash';
  try {
    if (metaBytes) name = (JSON.parse(new TextDecoder().decode(metaBytes)) as FlashMeta).name || name;
  } catch {
    /* keep the default */
  }
  return { data, name };
}

// Saves run one after another: two at once (a save of what the firmware wrote and a save after
// flashing a new image) would fight over the files' handles and one would fail.
let saving: Promise<unknown> = Promise.resolve();

export function saveFlash(module: ModuleId, data: Uint8Array, name: string): Promise<boolean> {
  const snapshot = data.slice(); // the board keeps running while the save waits its turn
  const run = saving.then(async () => {
    try {
      await writeFile(`${module}.bin`, snapshot);
      const meta: FlashMeta = { name, savedAt: Date.now() };
      await writeFile(`${module}.json`, new TextEncoder().encode(JSON.stringify(meta)));
      return true;
    } catch {
      return false;
    }
  });
  saving = run;
  return run;
}

/** Forgets the module's saved flash, after any save still queued (so it cannot bring it back). */
export function clearFlash(module: ModuleId): Promise<void> {
  const run = saving.then(async () => {
    try {
      const d = await dir();
      await d.removeEntry(`${module}.bin`);
      await d.removeEntry(`${module}.json`);
    } catch {
      /* nothing saved */
    }
  });
  saving = run;
  return run;
}
