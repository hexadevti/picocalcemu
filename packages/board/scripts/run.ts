// Headless runner for bring-up: boots a firmware image on the board model, then reports what it did.
//   npx tsx packages/board/scripts/run.ts <firmware.uf2|bin> [ms=3000] [--png out.png]
// Prints UART output, the hottest PCs over the last part of the run (where it is stuck) and
// writes the LCD contents as a PNG.
import { appendFileSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { Fat32, formatFat32 } from '../../storage/src/index.js';
import { MemoryBlockDevice, SdCardSpi } from '../src/devices/sdcard-spi.js';
import { ALL_KEY_IDS, keysForChar, LCD_HEIGHT, LCD_WIDTH, PicoCalc } from '../src/index.js';
import { uf2Chip } from '../src/firmware.js';
import type { ModuleId } from '../src/modules.js';
import { M33Jit } from '../../rp-core/src/index.js';
// M33TREE=insns,branches,sideHot: trace-tree budgets (experiments).
if (process.env.M33TREE) {
  const [i, b, h] = process.env.M33TREE.split(/[,x]/).map(Number);
  if (i) M33Jit.treeInsns = i;
  if (!Number.isNaN(b)) M33Jit.treeBranches = b;
  if (h) M33Jit.sideHot = h;
}

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const png = opt('--png') ?? 'lcd.png';
// --sd <image.img> uses an existing card image; --sd new makes a blank 64 MB FAT32 card.
// --put local=/remote (repeatable) copies files onto the card first.
const sdArg = opt('--sd');
// --sd-dir <folder> builds a FAT32 card holding the folder's tree; --save-sd <out.img> writes it out.
const sdDir = opt('--sd-dir');
const saveSd = opt('--save-sd');
// --type "text" types on the keyboard (a literal \n = Enter) starting at --type-at ms (default 1000).
// {key} presses a key by id ({down}, {enter}, {f1}), {ctrl+f1} a combination; {wait:ms} pauses before typing the rest.
const typeText = opt('--type')?.replace(/\\n/g, '\n');
let typeAt = Number(opt('--type-at') ?? 1000);
let typePos = 0;
const sdAt = Number(opt('--sd-at') ?? 0); // insert the card this many ms after power-on
const puts: string[] = [];
for (let p = opt('--put'); p; p = opt('--put')) puts.push(p);
const moduleArg = opt('--module');
const [file, msArg] = args;
if (!file) {
  console.error('usage: run.ts <firmware> [ms] [--png out.png]');
  process.exit(2);
}
const totalMs = Number(msArg ?? 3000);

const image = new Uint8Array(readFileSync(file));
// --module pico|pico2|picolipo2; by default picked from the UF2 family (RP2350 images -> pico2).
const moduleId = (moduleArg ?? (uf2Chip(image) === 'rp2350' ? 'pico2' : 'pico')) as ModuleId;
const board = new PicoCalc({ module: moduleId });
// --time-scale n: simulated time per CPU cycle (as the web worker sets when the host is slow).
const timeScaleArg = opt('--time-scale');
if (timeScaleArg) board.timeScale = Number(timeScaleArg);
let uart = '';
board.onUartByte = (b) => {
  uart += String.fromCharCode(b);
};
board.loadFirmware(image);
// JITSTAT=1: compiles and SRAM invalidations per simulated second, and the most recompiled blocks.
const jitStat = process.env.JITSTAT && board.jit ? { compiles: 0, drops: 0, starts: new Map<number, number>(), dropPcs: new Map<string, number>() } : null;
const coreMs = [0, 0];
const coreCycles = [0, 0];
const wallByPc = new Map<number, number>();
const srcLens: number[] = [];
let srcDumped = false;
const tierStat = process.env.TIERSTAT ? { tf: 0, mg: 0, sp: 0, ig: 0, other: 0, none: 0 } : null;
const tierStatus = tierStat ? (new Function('f', 'return %GetOptimizationStatus(f)') as (f: unknown) => number) : () => 0;
let runCalls = 0;
let fineCalls = 0;
if (jitStat) {
  const j = board.jit as unknown as { compile(s: number): unknown; written(o: number, l: number): void; pageBlocks: Map<number, unknown[]> };
  const compile = j.compile.bind(j);
  j.compile = (s: number) => {
    jitStat.compiles++;
    jitStat.starts.set(s, (jitStat.starts.get(s) ?? 0) + 1);
    return compile(s);
  };
  const b = board as unknown as { runCore(c: unknown, n: number, t: boolean): number };
  const runCore = b.runCore.bind(board);
  b.runCore = (c, n, t) => {
    const t0 = performance.now();
    const pc0 = (c as { PC: number }).PC;
    runCalls++;
    if ((board as unknown as { pioFine: boolean }).pioFine) fineCalls++;
    const r = runCore(c, n, t);
    const dt = performance.now() - t0;
    coreMs[c === board.mcu.core1 ? 1 : 0] += dt;
    if (c === board.mcu.core0) wallByPc.set(pc0 & ~0x3f, (wallByPc.get(pc0 & ~0x3f) ?? 0) + dt);
    coreCycles[c === board.mcu.core1 ? 1 : 0] += r;
    return r;
  };
  (j as unknown as { onCompile?: (s: number, src: string) => void }).onCompile = (_s, src) => {
    srcLens.push(src.length);
    if (process.env.DUMPBLK && src.length > 38000 && src.length < 44000 && !srcDumped) { srcDumped = true; writeFileSync(process.env.DUMPBLK, src); }
  };
  const written = j.written.bind(j);
  j.written = (o: number, l: number) => {
    const before = j.pageBlocks.get(o >>> 8)?.length ?? 0;
    written(o, l);
    const after = j.pageBlocks.get(o >>> 8)?.length ?? 0;
    if (after < before) {
      jitStat.drops += before - after;
      const k = `w=0x${(0x20000000 + o).toString(16)} pc=0x${board.mcu.core.PC.toString(16)}`;
      jitStat.dropPcs.set(k, (jitStat.dropPcs.get(k) ?? 0) + 1);
    }
  };
}
let sdCard: SdCardSpi | null = null;
if (sdArg) {
  const dev =
    sdArg === 'new' ? MemoryBlockDevice.ofSize(64 << 20) : new MemoryBlockDevice(new Uint8Array(readFileSync(sdArg)));
  if (sdArg === 'new') formatFat32(dev, { label: 'PICOCALC' });
  if (puts.length) {
    const fs = Fat32.mount(dev);
    for (const p of puts) {
      const [local, remote] = p.split('=');
      const dir = remote.slice(0, remote.lastIndexOf('/'));
      if (dir) fs.mkdirs(dir);
      fs.writeFile(remote, new Uint8Array(readFileSync(local)));
    }
    fs.flush();
  }
  sdCard = new SdCardSpi(dev);
  if (!sdAt) board.sdCard = sdCard;
} else if (sdDir) {
  const files: [string, string][] = [];
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir)) {
      const local = join(dir, name);
      const remote = rel ? `${rel}/${name}` : name;
      if (statSync(local).isDirectory()) walk(local, remote);
      else files.push([local, remote]);
    }
  };
  walk(sdDir, '');
  const total = files.reduce((n, [local]) => n + statSync(local).size, 0);
  // Room for the files plus FAT and slack, rounded up to a power of two (at least 64 MB).
  let size = 64 << 20;
  while (size < total * 1.1 + (16 << 20)) size *= 2;
  const dev = MemoryBlockDevice.ofSize(size);
  formatFat32(dev, { label: 'PICOCALC' });
  const fs = Fat32.mount(dev);
  for (const [local, remote] of files) {
    const dir = remote.slice(0, remote.lastIndexOf('/'));
    if (dir) fs.mkdirs(dir);
    fs.writeFile(remote, new Uint8Array(readFileSync(local)));
  }
  fs.flush();
  console.log(`--- SD: ${files.length} files, ${(total / 1e6).toFixed(0)} MB on a ${size >> 20} MB card`);
  if (saveSd) writeFileSync(saveSd, dev.data);
  sdCard = new SdCardSpi(dev);
  if (!sdAt) board.sdCard = sdCard;
}

// --wav path: the audio, as sampled in simulated time, to a 16-bit stereo WAV file.
const wavPath = opt('--wav');
const wavChunks: Float32Array[] | null = wavPath ? [] : null;
let audioPeak = 0;
let audioLoud = 0;
let audioSq = 0;
let audioN = 0;
const t0 = performance.now();
const sliceMs = 10;
const hot = new Map<number, number>();
const hot1 = new Map<string, number>();
const sampleFrom = totalMs * 0.8;
for (let t = 0; t < totalMs; t += sliceMs) {
  if (process.env.TRACE) appendFileSync(process.env.TRACE, `t=${t} pc=0x${board.mcu.core.PC.toString(16)} waiting=${board.mcu.core.waiting}
`);
  if (sdCard && sdAt && t === sdAt) board.sdCard = sdCard;
  if (typeText && t >= typeAt && typePos < typeText.length) {
    while (typePos < typeText.length) {
      const token = /^\{([^}]+)\}/.exec(typeText.slice(typePos));
      let keys: string[] | undefined;
      if (token) {
        typePos += token[0].length;
        const wait = /^wait:(\d+)$/.exec(token[1]);
        if (wait) {
          typeAt = t + sliceMs + Number(wait[1]);
          break;
        }
        // {ctrl+f1}: hold the keys in order, release in reverse.
        keys = token[1].split('+');
        for (const k of keys) if (!ALL_KEY_IDS.includes(k)) throw new Error(`unknown key {${k}}`);
      } else {
        const ch = typeText[typePos++];
        keys = keysForChar(ch);
        if (!keys) throw new Error(`cannot type ${JSON.stringify(ch)}`);
      }
      keys.forEach((k) => board.keyDown(k));
      [...keys].reverse().forEach((k) => board.keyUp(k));
    }
  }
  if (tierStat) {
    // TIERSTAT=1 (with --allow-natives-syntax): V8 tier of the block at core 0's PC, sampled.
    const steps = Math.round((sliceMs * 1e6) / 3.333 / 200);
    for (let i = 0; i < 200; i++) {
      board.run(steps);
      const b = (board.jit as unknown as { peek(pc: number): { fn: unknown } | null }).peek(board.mcu.core0.PC);
      if (!b) { tierStat.none++; continue; }
      const st = tierStatus(b.fn) as number;
      if (st & 32) tierStat.tf++; else if (st & 16) tierStat.mg++; else if (st & 16384) tierStat.sp++; else if (st & 64) tierStat.ig++; else tierStat.other++;
    }
  } else board.runFor(sliceMs);
  if (tierStat && (t + sliceMs) % 1000 === 0) {
    const s = tierStat;
    console.log(`tier t=${t + sliceMs}: turbofan ${s.tf} maglev ${s.mg} sparkplug ${s.sp} ignition ${s.ig} other ${s.other} no-block ${s.none}`);
    s.tf = s.mg = s.sp = s.ig = s.other = s.none = 0;
  }
  if (jitStat && (t + sliceMs) % 1000 === 0) {
    console.log(`jit t=${t + sliceMs}: +${jitStat.compiles} compiles, +${jitStat.drops} dropped by stores`);
    console.log(`    core0 ${coreMs[0].toFixed(0)} ms, core1 ${coreMs[1].toFixed(0)} ms wall (${coreCycles[0]} / ${coreCycles[1]} cycles), ${runCalls} runCore calls, heap ${(process.memoryUsage().heapUsed / 1e6).toFixed(0)} MB, blocks ${(board.jit as unknown as { compiled: number }).compiled}`);
    runCalls = fineCalls = 0;
    jitStat.compiles = jitStat.drops = 0;
    coreMs[0] = coreMs[1] = coreCycles[0] = coreCycles[1] = 0;
  }
  const drained = board.audio.drain();
  if (wavChunks) wavChunks.push(drained);
  for (const v of drained) {
    const a = Math.abs(v);
    if (a > audioPeak) audioPeak = a;
    if (a > 0.01) audioLoud++;
    audioSq += v * v;
    audioN++;
  }
  if (t >= sampleFrom) {
    // Sample the PC: many short runs, so a tight loop shows up as a single hot address.
    for (let i = 0; i < 50; i++) {
      board.run(997);
      const pc = board.mcu.core0.PC;
      hot.set(pc, (hot.get(pc) ?? 0) + 1);
      if (!board.mcu.core1Off) {
        const k = `c1:0x${board.mcu.core1.PC.toString(16)}`;
        hot1.set(k, (hot1.get(k) ?? 0) + 1);
      }
    }
  }
}
const wall = performance.now() - t0;
if (jitStat) {
  const top = (m: Map<string | number, number>) => [...m].sort((a, b) => b[1] - a[1]).slice(0, 12);
  srcLens.sort((a, b) => a - b);
  const q = (f: number) => srcLens[Math.floor(f * (srcLens.length - 1))];
  console.log(`--- block source: ${srcLens.length} blocks, median ${q(0.5)} B, p90 ${q(0.9)}, p99 ${q(0.99)}, max ${q(1)}, total ${(srcLens.reduce((a, b) => a + b, 0) / 1e6).toFixed(1)} MB`);
  console.log('--- most compiled block starts:');
  for (const [s, n] of top(jitStat.starts)) console.log(`  0x${(s as number).toString(16)}  ${n}`);
  console.log('--- core0 wall ms by 64-byte PC region at slice start:');
  for (const [pc, ms] of [...wallByPc].sort((a, b) => b[1] - a[1]).slice(0, 15)) console.log(`  0x${pc.toString(16)}  ${ms.toFixed(0)}`);
  console.log('--- stores that dropped blocks:');
  for (const [k, n] of top(jitStat.dropPcs)) console.log(`  ${k}  ${n}`);
}

console.log(`--- ran ${totalMs} ms simulated in ${(wall / 1000).toFixed(1)} s (${((totalMs / wall) * 100).toFixed(0)}% speed)`);
console.log(
  `--- audio: ${audioN / 2} frames, peak ${audioPeak.toFixed(3)}, rms ${Math.sqrt(audioSq / Math.max(1, audioN)).toFixed(3)}, ${audioLoud} samples above 1%`,
);
if (wavPath && wavChunks) {
  const n = wavChunks.reduce((m, c) => m + c.length, 0);
  const out = Buffer.alloc(44 + n * 2);
  const rate = board.audio.sampleRate;
  out.write('RIFF', 0); out.writeUInt32LE(36 + n * 2, 4); out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(2, 22);
  out.writeUInt32LE(rate, 24); out.writeUInt32LE(rate * 4, 28); out.writeUInt16LE(4, 32); out.writeUInt16LE(16, 34);
  out.write('data', 36); out.writeUInt32LE(n * 2, 40);
  let o = 44;
  for (const c of wavChunks) for (const v of c) { out.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), o); o += 2; }
  writeFileSync(wavPath, out);
  console.log(`--- wav: ${n / 2} frames at ${rate} Hz to ${wavPath}`);
}
console.log('--- UART:');
console.log(uart.replace(/\r/g, '') || '(nothing)');
console.log('--- hot PCs (last 20%):');
const top = [...hot].sort((a, b) => b[1] - a[1]).slice(0, 8);
for (const [pc, n] of top) console.log(`  0x${pc.toString(16).padStart(8, '0')}  ${n}`);
for (const [k, n] of [...hot1].sort((a, b) => b[1] - a[1]).slice(0, 5)) console.log(`  ${k}  ${n}`);
const core = board.mcu.core0;
console.log(
  `--- core: PC=0x${core.PC.toString(16)} LR=0x${core.LR.toString(16)} SP=0x${core.SP.toString(16)} waiting=${core.waiting} core1: PC=0x${board.mcu.core1.PC.toString(16)} off=${board.mcu.core1Off} waiting=${board.mcu.core1.waiting} poweredOn=${board.poweredOn}`,
);

console.log(`--- core0 IPSR=${core.IPSR} PRIMASK=${core.PM} VTOR=0x${core.VTOR.toString(16)}`);
const stack: string[] = [];
for (let a = core.SP; a < Math.min(core.SP + 0x200, 0x20042000); a += 4) {
  const v = board.mcu.readUint32(a);
  if ((v & 0xff000001) === 0x10000001) stack.push(`0x${v.toString(16)}`);
}
console.log(`--- stack code ptrs: ${stack.join(' ')}`);
// LCD -> PNG
const pixels = new Uint32Array(LCD_WIDTH * LCD_HEIGHT);
board.renderLcd(pixels);
let lit = 0;
const raw = Buffer.alloc((LCD_WIDTH * 3 + 1) * LCD_HEIGHT);
for (let y = 0; y < LCD_HEIGHT; y++) {
  raw[y * (LCD_WIDTH * 3 + 1)] = 0;
  for (let x = 0; x < LCD_WIDTH; x++) {
    const p = pixels[y * LCD_WIDTH + x]; // ABGR (little-endian RGBA bytes)
    const o = y * (LCD_WIDTH * 3 + 1) + 1 + x * 3;
    raw[o] = p & 0xff;
    raw[o + 1] = (p >> 8) & 0xff;
    raw[o + 2] = (p >> 16) & 0xff;
    if (p & 0xffffff) lit++;
  }
}
const crcTable = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
const crc = (buf: Buffer) => {
  let c = ~0;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
};
const chunk = (type: string, data: Buffer) => {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
};
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(LCD_WIDTH, 0);
ihdr.writeUInt32BE(LCD_HEIGHT, 4);
ihdr[8] = 8;
ihdr[9] = 2;
writeFileSync(
  png,
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]),
);
console.log(`--- LCD: ${lit} lit pixels -> ${png}`);
