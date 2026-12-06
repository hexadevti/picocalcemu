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

async function writeFile(name: string, data: Uint8Array) {
  const fh = await (await dir()).getFileHandle(name, { create: true });
  const h = await fh.createSyncAccessHandle();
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
    const h = await fh.createSyncAccessHandle();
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

export async function saveFlash(module: ModuleId, data: Uint8Array, name: string) {
  try {
    await writeFile(`${module}.bin`, data);
    const meta: FlashMeta = { name, savedAt: Date.now() };
    await writeFile(`${module}.json`, new TextEncoder().encode(JSON.stringify(meta)));
    return true;
  } catch {
    return false;
  }
}

export async function clearFlash(module: ModuleId) {
  try {
    const d = await dir();
    await d.removeEntry(`${module}.bin`);
    await d.removeEntry(`${module}.json`);
  } catch {
    /* nothing saved */
  }
}
