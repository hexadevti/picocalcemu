// Mimics the web worker's loop for the ESP32-P4 board (10 ms slices, SD card) and reports speed.
//   npx tsx packages/esp32p4/scripts/worker-repro.ts [seconds=5]
// Env:
//   ROMS=dir      copy every file in dir to /roms on the card (emu8's Apple II ROMs)
//   FILES=a,b     copy these files to the card root
//   SCALE=1       tune timeScale as the worker does (default: off, so speed = emulated/wall time)
//   WARM=s        skip the first s emulated seconds in the speed summary (default 2)
//   SPIN=n        Esp32P4.spinPasses (identical time reads before a core parks)
//   PARK=min,max  Esp32P4.parkMin/parkMax (cycles a core waiting on the clock sleeps)
//   MHZ=addr      hex address of a float32 to print with each report (emu8's appleMeasuredMhz:
//                 the 6502 speed the guest itself measures; 4ff7a108 in the 2026-12-05 build)
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { PicoCalcP4 } from '../../board/src/picocalc-p4.js';
import { Fat32, formatFat32 } from '../../storage/src/index.js';
import { MemoryBlockDevice, SdCardSpi } from '../../board/src/devices/sdcard-spi.js';
// Guest instructions run after warm-up: deterministic, so guest-side savings show through host noise.
let guestInsns = 0;
let counting = false;

const here = new URL('.', import.meta.url);
const rom = new Uint8Array(readFileSync(new URL('../rom/esp32p4_rev300_rom.bin', here)));
const fwPath = process.env.FW ?? 'C:/Users/lucia/repos/emu8/.picocalc-p4-build/emu8.ino.merged.bin';
const fw = new Uint8Array(readFileSync(fwPath));
const secs = Number(process.argv[2] ?? 5);
const warm = Number(process.env.WARM ?? 2) * 1000;

const b = new PicoCalcP4({ module: 'esp32p4', rom });
let uart = '';
b.onUartByte = (c) => {
  uart += String.fromCharCode(c);
  if (process.env.UART) process.stdout.write(String.fromCharCode(c));
};
b.loadFirmware(fw);
// Patch through the live instance: the board imports '@picocalc/esp32p4', which may load as a
// separate copy of the module from a relative import here.
{
  const soc = (b as unknown as { soc: { constructor: { spinPasses: number; parkMin: number; parkMax: number }; harts: object[] } }).soc;
  if (process.env.SPIN) soc.constructor.spinPasses = Number(process.env.SPIN);
  if (process.env.PARK) [soc.constructor.parkMin, soc.constructor.parkMax] = process.env.PARK.split(',').map(Number);
  const hp = Object.getPrototypeOf(soc.harts[0]) as { run: (budget: number) => number };
  const run = hp.run;
  hp.run = function (budget) {
    const n = run.call(this, budget);
    if (counting) guestInsns += n;
    return n;
  };
}
const dev = MemoryBlockDevice.ofSize(256 << 20);
formatFat32(dev, { label: 'PICOCALC' });
{
  const fs = Fat32.mount(dev);
  if (process.env.ROMS) {
    fs.mkdirs('/roms');
    for (const f of readdirSync(process.env.ROMS)) fs.writeFile(`/roms/${f}`, new Uint8Array(readFileSync(join(process.env.ROMS, f))));
  }
  for (const f of (process.env.FILES ?? '').split(',').filter(Boolean)) fs.writeFile(`/${basename(f)}`, new Uint8Array(readFileSync(f)));
  fs.flush();
}
b.sdCard = new SdCardSpi(dev);

type Soc = { harts: { pc: number; halted: boolean; waiting: boolean }[]; jit: { compiled: number; blocks: Map<number, unknown> } };
const soc = () => (b as unknown as { soc: Soc }).soc;
// PROF=1: sample both cores' pc every 2000 cycles after warm-up (ELF=app.elf names them).
const mhzAt = process.env.MHZ ? parseInt(process.env.MHZ, 16) : 0;
const f32 = new Float32Array(1);
const mhz = () => {
  if (!mhzAt) return '';
  new Uint32Array(f32.buffer)[0] = (b as unknown as { soc: { bus: { read32(a: number): number } } }).soc.bus.read32(mhzAt);
  return ` guest ${f32[0].toFixed(3)} MHz`;
};
let samples: Map<number, number>[] | null = null;
if (process.env.PROF) {
  samples = [new Map(), new Map()];
  const sample = () => {
    const s = (b as unknown as { soc: Soc & { now: number; schedule(at: number, fn: () => void): void } }).soc;
    if (b.uptimeMs >= warm)
      s.harts.forEach((h, c) => {
        const pc = h.halted || h.waiting ? -1 : h.pc >>> 0;
        samples![c].set(pc, (samples![c].get(pc) ?? 0) + 1);
      });
    s.schedule(s.now + 2000, sample);
  };
  sample();
}
await new Promise((r) => setTimeout(r, 100));
const t0 = performance.now();
let hostRate = 0;
let lastReport = t0;
let lastUp = 0;
let warmWall = 0;
while (b.uptimeMs < secs * 1000) {
  const s0 = performance.now();
  const cyc = b.runFor(10);
  const real = performance.now() - s0;
  if (process.env.SCALE && real > 2) {
    hostRate = hostRate ? hostRate * 0.8 + (cyc / real) * 0.2 : cyc / real;
    const target = Math.max(1, b.cpuHz / 1000 / (hostRate * 0.8));
    b.timeScale = b.timeScale * 0.7 + target * 0.3;
  }
  if (!warmWall && b.uptimeMs >= warm) {
    warmWall = performance.now();
    counting = true;
  }
  const now = performance.now();
  if (now - lastReport > 1000) {
    const s = soc();
    console.log(
      `wall ${((now - t0) / 1000).toFixed(1)}s uptime ${b.uptimeMs.toFixed(0)}ms speed ${(((b.uptimeMs - lastUp) / (now - lastReport)) * 100).toFixed(0)}% scale ${b.timeScale.toFixed(2)} pcs ${s.harts.map((h) => h.pc.toString(16) + (h.halted ? 'H' : h.waiting ? 'W' : '')).join(',')} blocks ${s.jit.blocks.size}${mhz()} gi ${(guestInsns / 1e6).toFixed(0)}M`,
    );
    lastReport = now;
    lastUp = b.uptimeMs;
  }
}
const end = performance.now();
console.log(`final:${mhz()}`);
if (samples) {
  const syms = process.env.ELF ? elfSymbols(process.env.ELF) : [];
  for (let c = 0; c < 2; c++) {
    const byFn = new Map<string, number>();
    let total = 0;
    for (const [pc, n] of samples[c]) {
      const k = pc < 0 ? 'wfi/halted' : symName(syms, pc);
      byFn.set(k, (byFn.get(k) ?? 0) + n);
      total += n;
    }
    console.log(`core${c} hot functions:`);
    for (const [k, n] of [...byFn].sort((a, z) => z[1] - a[1]).slice(0, 18)) console.log(`  ${((n / total) * 100).toFixed(1).padStart(5)}% ${k}`);
  }
}
if (warmWall)
  console.log(
    `SPEED after warm-up: ${(((secs * 1000 - warm) / (end - warmWall)) * 100).toFixed(1)}% real time; ` +
      `guest ${(guestInsns / (secs - warm / 1000) / 1e6).toFixed(1)}M insns per emulated s; host ${(guestInsns / (end - warmWall) / 1e3).toFixed(1)}M insns/s`,
  );
console.log(`spinYields ${(b as unknown as { soc: { spinYields: number } }).soc.spinYields}`);
console.log('uart tail:', JSON.stringify(uart.slice(-600)));

/** FUNC symbols from an ELF32 symtab, sorted by address, plus the ROM's (from ESP_ROM_LD). */
function elfSymbols(path: string): [number, number, string][] {
  const buf = readFileSync(path);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const shoff = dv.getUint32(0x20, true);
  const shnum = dv.getUint16(0x30, true);
  const out: [number, number, string][] = [];
  for (let i = 0; i < shnum; i++) {
    const o = shoff + i * 40;
    if (dv.getUint32(o + 4, true) !== 2) continue;
    const off = dv.getUint32(o + 16, true);
    const size = dv.getUint32(o + 20, true);
    const stro = dv.getUint32(shoff + dv.getUint32(o + 24, true) * 40 + 16, true);
    for (let s = off; s < off + size; s += 16) {
      if ((buf[s + 12] & 0xf) !== 2) continue;
      const value = dv.getUint32(s + 4, true);
      let e = stro + dv.getUint32(s, true);
      const st = e;
      while (buf[e]) e++;
      out.push([value, dv.getUint32(s + 8, true), buf.toString('latin1', st, e)]);
    }
  }
  return out.sort((a, z) => a[0] - z[0]);
}

function symName(syms: [number, number, string][], pc: number) {
  let lo = 0;
  let hi = syms.length - 1;
  let best = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (syms[m][0] <= pc) {
      best = m;
      lo = m + 1;
    } else hi = m - 1;
  }
  if (best >= 0 && pc < syms[best][0] + Math.max(syms[best][1], 1)) return syms[best][2];
  return pc >= 0x4fc00000 && pc < 0x4fc20000 ? `rom:${(pc >>> 4).toString(16)}0` : `0x${pc.toString(16)}`;
}
