import { resolve } from 'node:path';
import { defineConfig } from 'vite';

// COOP/COEP make the page cross-origin isolated (SharedArrayBuffer, precise timers, OPFS sync handles).
const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

// In development the relay runs under `wrangler dev` (port 8787); /api is proxied to it.
const relay = process.env.RELAY_URL ?? 'http://127.0.0.1:8787';

export default defineConfig({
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
