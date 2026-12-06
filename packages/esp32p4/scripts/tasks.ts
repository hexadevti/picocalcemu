import { readFileSync } from 'node:fs';
import { Esp32P4 } from '../src/index.js';
const soc = new Esp32P4();
if (process.env.Q) (Esp32P4 as unknown as { quantum: number }).quantum = Number(process.env.Q);
soc.loadRom(new Uint8Array(readFileSync('packages/esp32p4/rom/esp32p4_rev300_rom.bin')));
soc.loadFlash(new Uint8Array(readFileSync('C:/Users/lucia/repos/emu8/.picocalc-p4-build/emu8.ino.merged.bin')));
soc.onUartByte = (b) => process.stdout.write(String.fromCharCode(b));
soc.bootApp(0x10000);
const ms = Number(process.argv[2] ?? 1500);
for (let i = 0; i < ms * 400; i++) soc.run(1000);
const r = (a: number) => soc.bus.read32(a) >>> 0;
const name = (t: number) => { let s = ''; for (let i = 0; i < 16; i++) { const c = soc.bus.read8(t + 52 + i); if (!c) break; s += String.fromCharCode(c); } return s; };
const list = (l: number, label: string) => {
  const n = r(l); const out: string[] = [];
  let it = r(l + 4); // xListEnd is at l+8; pxIndex at l+4
  for (let k = 0; k < n + 2 && out.length < n; k++) { if (it === l + 8) { it = r(it + 4); continue; } const owner = r(it + 12); out.push(`${name(owner)}(${r(it).toString(16)} pri${r(owner + 44)} core${r(owner + 68).toString(16)})`); it = r(it + 4); }
  if (n) console.log(label, n, out.join(' '));
};
console.log('\ntick', r(0x4ff7ab58), 'cur', name(r(0x4ff7ab6c)), name(r(0x4ff7ab70)), 'suspended', r(0x4ff7ab28), r(0x4ff7ab2c), 'yieldPend', r(0x4ff7ab44), r(0x4ff7ab48), 'topReady', r(0x4ff7ab54));
for (let p = 0; p < 25; p++) list(0x4ff77e5c + p * 20, 'ready' + p);
list(0x4ff77e48, 'delayed1'); list(0x4ff77e34, 'delayed2'); list(0x4ff77e0c, 'pendingReady'); list(0x4ff77de4, 'suspended'); list(0x4ff77df8, 'waitTerm');
