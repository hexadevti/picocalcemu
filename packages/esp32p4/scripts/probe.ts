import { readFileSync } from 'node:fs';
import { Esp32P4 } from '../src/index.js';
const soc = new Esp32P4();
soc.loadRom(new Uint8Array(readFileSync('packages/esp32p4/rom/esp32p4_rev300_rom.bin')));
soc.loadFlash(new Uint8Array(readFileSync('C:/Users/lucia/repos/emu8/.picocalc-p4-build/emu8.ino.merged.bin')));
soc.onUartByte = (b) => process.stdout.write(String.fromCharCode(b));


soc.bootApp(0x10000);
const target = Number(process.argv[2] ?? 0x4ff4b872);
const h = soc.harts[0];
for (let i = 0; i < 200_000_000; i += 1) { soc.run(1); if (h.pc === target) break; }
const c = h.csr; const cl = h.clic;
console.log('\npc', h.pc.toString(16), 'mstatus', c[0x300].toString(16), 'mtvec', c[0x305].toString(16), 'mtvt', c[0x307].toString(16), 'thresh', c[0x347], 'mintstatus', (c[0xfb1]>>>0).toString(16), 'nlbits', cl.nlbits);
for (let i = 0; i < cl.ip.length; i++) if (cl.ip[i] || cl.ie[i] || cl.level[i]) console.log('line', i, 'ip', cl.ip[i], 'ie', cl.ie[i], 'attr', cl.attr[i], 'ctl', cl.ctl[i], 'lvl', cl.level[i]);
const im = (soc as any).block(0x500d6000);
console.log('FROM_CPU0 map', im.get(79*4), 'srcLevel', (soc as any).srcLevel[79]);
{ const h1 = soc.harts[1]; const c1 = h1.csr; const cl1 = h1.clic;
console.log('core1 pc', h1.pc.toString(16), 'mstatus', c1[0x300].toString(16), 'thresh', c1[0x347], 'mintstatus', (c1[0xfb1]>>>0).toString(16), 'waiting', h1.waiting);
for (let i = 0; i < cl1.ip.length; i++) if (cl1.ip[i] || cl1.ie[i] || cl1.level[i]) console.log('c1 line', i, 'ip', cl1.ip[i], 'ie', cl1.ie[i], 'attr', cl1.attr[i], 'ctl', cl1.ctl[i], 'lvl', cl1.level[i]);
for (let s = 0; s < 136; s++) { const a = im.get((s < 128 ? s*4 : 0x214 + (s-133)*4) + 0x800); if (a) console.log('c1 map src', s, '->', a, 'lvl', (soc as any).srcLevel[s]); }
const hs = (soc as any).block(0x500e5000); console.log('from_cpu regs', hs.get(0x10), hs.get(0x14), hs.get(0x18), hs.get(0x1c)); }
