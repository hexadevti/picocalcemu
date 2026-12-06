import { readFileSync } from 'node:fs';
import { Esp32P4 } from '../src/index.js';
const S = 'C:/Users/lucia/AppData/Local/Temp/claude/s/174142519476/scratchpad/';
const syms = new Map<number, string>();
for (const l of readFileSync(S + 'p4.dis', 'latin1').split('\n')) { const m = /^([0-9a-f]{8}) <([^>]+)>:/.exec(l); if (m) syms.set(parseInt(m[1], 16), m[2]); }
const soc = new Esp32P4();
soc.loadRom(new Uint8Array(readFileSync('packages/esp32p4/rom/esp32p4_rev300_rom.bin')));
soc.loadFlash(new Uint8Array(readFileSync('C:/Users/lucia/repos/emu8/.picocalc-p4-build/emu8.ino.merged.bin')));
soc.onUartByte = (b) => process.stdout.write(String.fromCharCode(b));
soc.bootApp(0x10000);
const start = Number(process.argv[2] ?? 0x400a76c2);
const stop = 0x4ff45710;
const h = soc.harts[0];
let on = false; const log: string[] = []; let last = -1;
for (let i = 0; i < 400_000_000; i++) {
  soc.run(1);
  if (!on && h.pc === start) on = true;
  if (!on) continue;
  const s = syms.get(h.pc);
  if (s && h.pc !== last) { log.push(s); last = h.pc; if (log.length > 400) log.shift(); }
  if (h.pc === stop) break;
}
console.log('\n' + log.join(' > '));
