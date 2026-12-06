import { readFileSync } from 'node:fs';
import { Esp32P4 } from '../src/index.js';
const S = 'C:/Users/lucia/AppData/Local/Temp/claude/s/174142519476/scratchpad/';
const addrs: number[] = []; const names: string[] = [];
for (const l of readFileSync(S + 'p4.dis', 'latin1').split('\n')) { const m = /^([0-9a-f]{8}) <([^>]+)>:/.exec(l); if (m) { addrs.push(parseInt(m[1], 16)); names.push(m[2]); } }
const ord = addrs.map((a, i) => [a, i]).sort((a, b) => a[0] - b[0]);
const A = ord.map((x) => x[0]); const N = ord.map((x) => names[x[1]]);
const sym = (pc: number) => { let lo = 0, hi = A.length - 1, b = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (A[m] <= pc) { b = m; lo = m + 1; } else hi = m - 1; } return b < 0 ? pc.toString(16) : N[b]; };
const soc = new Esp32P4();
if (process.env.Q) (Esp32P4 as unknown as { quantum: number }).quantum = Number(process.env.Q);
soc.loadRom(new Uint8Array(readFileSync('packages/esp32p4/rom/esp32p4_rev300_rom.bin')));
soc.loadFlash(new Uint8Array(readFileSync('C:/Users/lucia/repos/emu8/.picocalc-p4-build/emu8.ino.merged.bin')));
soc.onUartByte = (b) => process.stdout.write(String.fromCharCode(b));
soc.bootApp(0x10000);
const st = Number(process.argv[2] ?? 200);
const logs: string[][] = [[], []];
let on = false;
for (let i = 0; i < 400e6 / st; i++) {
  soc.run(st);
  if (!on && sym(soc.harts[0].pc) === 'initArduino') on = true;
  if (on) for (let c = 0; c < 2; c++) { const h = soc.harts[c]; const s = h.halted ? 'HALT' : h.waiting ? 'WFI' : sym(h.pc); const L = logs[c]; if (L[L.length - 1] !== s) { L.push(s);  } }
}
for (let c = 0; c < 2; c++) console.log(`\ncore${c}: ` + logs[c].slice(0, 400).join(' > '));
