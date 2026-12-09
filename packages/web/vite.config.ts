import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

// COOP/COEP make the page cross-origin isolated (SharedArrayBuffer, precise timers, OPFS sync handles).
const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

// In development the relay runs under `wrangler dev` (port 8787); /api is proxied to it.
const relay = process.env.RELAY_URL ?? 'http://127.0.0.1:8787';

// Writes dist/sw.js from sw.js after a build: fills in the list of files to cache for offline use
// and a version derived from their contents, so a changed build replaces the old cache.
// The SD card seed files (19 MB) are left out: the service worker caches them as they are fetched.
function serviceWorker(): Plugin {
  let outDir = '';
  return {
    name: 'picocalc-service-worker',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      const skip = (path: string) => path === '_headers' || path === 'sw.js' || path.startsWith('seed/') || path.endsWith('.map');
      const files = (readdirSync(outDir, { recursive: true, withFileTypes: true }) as import('node:fs').Dirent[])
        .filter((e) => e.isFile())
        .map((e) => join(e.parentPath, e.name).slice(outDir.length + 1).replaceAll('\\', '/'))
        .filter((path) => !skip(path))
        .sort();
      const hash = createHash('sha256');
      for (const path of files) hash.update(path).update(readFileSync(join(outDir, path)));
      const urls = files.map((path) => (path === 'index.html' ? '/' : '/' + path.split('/').map(encodeURIComponent).join('/')));
      const source = readFileSync(resolve(__dirname, 'sw.js'), 'utf8')
        .replace('__SW_VERSION__', hash.digest('hex').slice(0, 12))
        .replace('self.__SW_PRECACHE__', JSON.stringify(urls));
      writeFileSync(join(outDir, 'sw.js'), source);
    },
  };
}

export default defineConfig({
  plugins: [serviceWorker()],
  server: { headers: isolation, proxy: { '/api': { target: relay, ws: true } } },
  preview: { headers: isolation, proxy: { '/api': { target: relay, ws: true } } },
  worker: { format: 'es' },
  esbuild: { target: 'es2022' },
  build: {
    target: 'es2022',
    rollupOptions: {
      input: { main: resolve(__dirname, 'index.html'), send: resolve(__dirname, 'send.html') },
    },
  },
});
