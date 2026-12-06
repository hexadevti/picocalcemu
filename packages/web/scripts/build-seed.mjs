// Copies the stock PicoCalc SD card layout (clockworkpi/PicoCalc Bin/PicoCalc SD) into
// public/seed/, with an index.json manifest the emulator uses to fill a freshly formatted card.
//   node scripts/build-seed.mjs [source-dir]
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = resolve(process.argv[2] ?? join(here, '../../../third_party/PicoCalc/Bin/PicoCalc SD'));
const out = join(here, '../public/seed');

if (!existsSync(src)) {
  console.error(`seed source not found: ${src}\n(git -C third_party/PicoCalc sparse-checkout add "Bin/PicoCalc SD")`);
  process.exit(1);
}

const files = [];
(function walk(dir) {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p);
    else if (name !== 'README.md') files.push({ path: relative(src, p).split(sep).join('/'), size: st.size });
  }
})(src);

// Extra firmware for the RP2350 core modules (the stock card only has pico1-apps/).
const extras = [];
const pico2Dir = join(here, '../../../firmware/pico2');
if (existsSync(pico2Dir)) {
  for (const name of readdirSync(pico2Dir).sort()) {
    if (!name.toLowerCase().endsWith('.uf2')) continue;
    const p = join(pico2Dir, name);
    extras.push({ from: p, path: `pico2-apps/${name}`, size: statSync(p).size });
  }
}

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'files'), { recursive: true });
for (const f of files) {
  const dest = join(out, 'files', f.path);
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(join(src, f.path), dest);
}
for (const { from, path, size } of extras) {
  const dest = join(out, 'files', path);
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(from, dest);
  files.push({ path, size });
}
writeFileSync(join(out, 'index.json'), JSON.stringify({ source: 'clockworkpi/PicoCalc Bin/PicoCalc SD', files }, null, 1));
const total = files.reduce((n, f) => n + f.size, 0);
console.log(`seed: ${files.length} files, ${(total / 1048576).toFixed(1)} MB -> ${relative(process.cwd(), out)}`);
