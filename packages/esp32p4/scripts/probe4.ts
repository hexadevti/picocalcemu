import { readFileSync } from 'node:fs';
import { Esp32P4 } from '../src/index.js';
const E = Esp32P4 as unknown as { quantum: number };
E.quantum = 1000;
const soc = new Esp32P4();
soc.loadRom(new Uint8Array(readFileSync('packages/esp32p4/rom/esp32p4_rev300_rom.bin')));
soc.loadFlash(new Uint8Array(readFileSync('C:/Users/lucia/repos/emu8/.picocalc-p4-build/emu8.ino.merged.bin')));
soc.onUartByte = (b) => process.stdout.write(String.fromCharCode(b));
soc.bootApp(0x10000);
const r = (a: number) => soc.bus.read32(a) >>> 0;
const name = (t: number) => { let s = ''; for (let i = 0; i < 16; i++) { const c = soc.bus.read8(t + 52 + i); if (!c) break; s += String.fromCharCode(c); } return s; };
for (let i = 0; i < 1400 * 400; i++) soc.run(1000);
console.log('\nat 1400ms cur', name(r(0x4ff7ab6c)), name(r(0x4ff7ab70)), 'yp', r(0x4ff7ab48));
E.quantum = Number(process.env.Q2 ?? 1);
const h1 = soc.harts[1];
let calls = 0;
for (let i = 0; i < 400 * 3000; i++) {
  soc.run(1);
  if (h1.pc === 0x4ff4cb6a && calls++ < 5) console.log('core1 vTaskSwitchContext, mstatus', h1.csr[0x300].toString(16), 'mcause', (h1.csr[0x342]>>>0).toString(16));
}
const pcs=new Map<number,number>();for(let i=0;i<200000;i++){soc.run(1);pcs.set(h1.pc,(pcs.get(h1.pc)??0)+1)}console.log([...pcs].sort((a,b)=>b[1]-a[1]).slice(0,12).map(([p,n])=>p.toString(16)+':'+n).join(' '), 'waiting', h1.waiting, 'mstatus', h1.csr[0x300].toString(16));
console.log('after: cur', name(r(0x4ff7ab6c)), name(r(0x4ff7ab70)), 'yp', r(0x4ff7ab48), 'calls', calls);
