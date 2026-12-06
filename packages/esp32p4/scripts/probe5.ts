import { readFileSync } from 'node:fs';
import { Esp32P4 } from '../src/index.js';
const soc = new Esp32P4();
soc.loadRom(new Uint8Array(readFileSync('packages/esp32p4/rom/esp32p4_rev300_rom.bin')));
soc.loadFlash(new Uint8Array(readFileSync('C:/Users/lucia/repos/emu8/.picocalc-p4-build/emu8.ino.merged.bin')));
soc.onUartByte = () => {};
soc.bootApp(0x10000);
for (let i = 0; i < 1400 * 400; i++) soc.run(1000);
for (const c of [0, 1]) {
  const h = soc.harts[c] as any;
  const cl = h.clic;
  const lines: string[] = [];
  for (let i = 0; i < cl.ip.length; i++) if (cl.ip[i] || cl.ie[i]) lines.push(`${i}:ip${cl.ip[i]}ie${cl.ie[i]}ctl${cl.ctl[i]}attr${cl.attr[i]}`);
  console.log(`core${c} pc=${h.pc.toString(16)} waiting=${h.waiting} mstatus=${h.csr[0x300].toString(16)} mintstatus=${(h.csr[0xfb1]>>>0).toString(16)} thresh=${h.csr[0x347]} ver=${cl.version} seen=${h.clicSeen} pend=${h.irqPending()}`);
  console.log('  ', lines.join(' '));
}
const s = soc as any;
for (const c of [0, 1]) {
  const m: string[] = [];
  for (let src = 0; src < 133; src++) { const l = s.mapOf(c, src); if (l >= 0) m.push(`src${src}->${l}${s.srcLevel[src] ? '*' : ''}`); }
  console.log('core', c, m.join(' '));
}
console.log('timers', s.timers.map((t: any) => t.at - s.now).join(','));
const h1 = soc.harts[1] as any;
let last = '';
for (let i = 0; i < 1000; i++) {
  soc.run(1000);
  const st = `src53=${s.srcLevel[53]} src54=${s.srcLevel[54]} src80=${s.srcLevel[80]} ip17=${h1.clic.ip[17]} w1=${h1.waiting} pc1=${h1.pc.toString(16)} seen=${h1.clicSeen}`;
  if (st !== last) { console.log(i * 1000, st); last = st; }
}
const st = s.block(0x500e2000);
console.log('conf0', st.get(0).toString(16), 'ena', st.get(0x64).toString(16), 'raw', st.get(0x68).toString(16), 'tconf', [0,1,2].map(k=>st.get(0x34+k*4).toString(16)), 'tgt', [0,1,2].map(k=>st.get(0x74+k*8)), 'unit0', s.systimerValue(0), 'tt', s.systimerTimers.map((t:any)=>t&&t.at-s.now));
const wr = st.write.bind(st);
st.write = (o: number, v: number, sz: number) => { if (o === 0x6c || o === 0x68 || o===0x64) console.log('core', s.cur, 'w', o.toString(16), v.toString(16), 'pc', soc.harts[s.cur].pc.toString(16), 'raw', st.get(0x68)); wr(o, v, sz); };
const sch = s.schedule.bind(s);
for (let i = 0; i < 1000; i++) { soc.run(1000); if (st.get(0x68)) console.log(i, 'raw', st.get(0x68), 'w1', h1.waiting, 'pend1', h1.irqPending(), 'ip17', h1.clic.ip[17], 'src54', s.srcLevel[54]); }
