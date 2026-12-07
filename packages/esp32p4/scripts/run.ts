// Headless bring-up runner for the ESP32-P4 model.
//   npx tsx packages/esp32p4/scripts/run.ts <merged.bin> [ms=1000] [--elf app.elf] [--rom-elf rom.elf]
//     [--sd card.img] [--put local=/remote ...] [--save-sd out.img] [--app 0x20000]
// --sd takes the same card image the Pico runner (packages/board/scripts/run.ts) and the web app use,
// so one card serves every core module; without it the card is a blank 64 MB FAT32 one.
// Prints the console output, unmapped accesses, and where the cores spend their time.
import { readFileSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootAppOffset, CPU_HZ, Esp32P4 } from '../src/index.js';
import { SouthBridge } from '../../board/src/devices/southbridge.js';
import { Fat32, formatFat32 } from '../../storage/src/index.js';
import { MemoryBlockDevice, SdCardSpi } from '../../board/src/devices/sdcard-spi.js';
import { LCD_HEIGHT, LCD_WIDTH, ST7365P } from '../../board/src/devices/st7365p.js';

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const flag = (name: string) => {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
};
const elfs = [opt('--elf'), opt('--rom-elf')].filter((x): x is string => !!x);
const traceN = Number(opt('--trace') ?? 0);
const regsLog = flag('--regs');
const sdArg = opt('--sd');
const appArg = opt('--app');
const saveSd = opt('--save-sd');
const puts: string[] = [];
for (let p = opt('--put'); p; p = opt('--put')) puts.push(p);
const [file, msArg] = args;
const ms = Number(msArg ?? 1000);
const here = dirname(fileURLToPath(import.meta.url));

/** Function symbols from an ELF32 symtab: sorted [addr, name]. */
function symbols(path: string): [number, string][] {
  const b = readFileSync(path);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const shoff = dv.getUint32(0x20, true);
  const shnum = dv.getUint16(0x30, true);
  const out: [number, string][] = [];
  for (let i = 0; i < shnum; i++) {
    const o = shoff + i * 40;
    if (dv.getUint32(o + 4, true) !== 2) continue; // SYMTAB
    const off = dv.getUint32(o + 16, true);
    const size = dv.getUint32(o + 20, true);
    const link = dv.getUint32(o + 24, true);
    const stro = dv.getUint32(shoff + link * 40 + 16, true);
    for (let s = off; s < off + size; s += 16) {
      const name = dv.getUint32(s, true);
      const value = dv.getUint32(s + 4, true);
      const info = b[s + 12];
      if ((info & 0xf) !== 2 && (info & 0xf) !== 0) continue; // FUNC / NOTYPE
      if (!value) continue;
      let e = stro + name;
      while (b[e]) e++;
      const n = b.toString('latin1', stro + name, e);
      if (n && !n.startsWith('$') && !n.startsWith('.L')) out.push([value, n]);
    }
  }
  return out.sort((a, c) => a[0] - c[0]);
}
const syms = elfs.flatMap(symbols).sort((a, c) => a[0] - c[0]);
const sym = (pc: number) => {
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
  const h = '0x' + (pc >>> 0).toString(16);
  return best < 0 ? h : `${h} ${syms[best][1]}+${pc - syms[best][0]}`;
};

const soc = new Esp32P4();
if (process.env.Q) (Esp32P4 as unknown as { quantum: number }).quantum = Number(process.env.Q);
const sb = new SouthBridge();
let i2cLog = 0;
soc.i2c[0].targets.set(0x1f, {
  start: (rd) => { if (i2cLog++ < 20) console.error(`[i2c start ${rd ? 'R' : 'W'}]`); rd ? sb.i2cRequest() : sb.i2cStart(); return true; },
  write: (b) => { sb.i2cWrite(b); return true; },
  read: () => sb.i2cRead(),
  stop: () => sb.i2cStop(),
});
// LCD on SPI2: CS 7, DC 24, RST 25 (plain GPIOs).
const lcd = new ST7365P();
let lcdBytes = 0;
soc.spi[0].device = (b) => {
  if (soc.gpio.out(7)) return 0xff;
  lcdBytes++;
  return lcd.transfer(b, soc.gpio.out(24));
};
// SD card on SPI3: CS 47.
const sdDev =
  sdArg && sdArg !== 'new' ? new MemoryBlockDevice(new Uint8Array(readFileSync(sdArg))) : MemoryBlockDevice.ofSize(64 << 20);
if (!sdArg || sdArg === 'new') formatFat32(sdDev, { label: 'PICOCALC' });
if (puts.length) {
  const fs = Fat32.mount(sdDev);
  for (const p of puts) {
    const [local, remote] = p.split('=');
    const dir = remote.slice(0, remote.lastIndexOf('/'));
    if (dir) fs.mkdirs(dir);
    fs.writeFile(remote, new Uint8Array(readFileSync(local)));
  }
  fs.flush();
}
if (saveSd) process.on('exit', () => writeFileSync(saveSd, sdDev.data));
const sd = new SdCardSpi(sdDev);
let sdBytes = 0;
soc.spi[1].device = (b) => {
  sdBytes++;
  const r = soc.gpio.out(47) ? 0xff : sd.transfer(b);
  if (process.env.SDTRACE && sdBytes < 400) process.stderr.write(`${soc.gpio.out(47) ? 'H' : 'L'}${b.toString(16)}>${r.toString(16)} `);
  return r;
};
let audioFrames = 0;
let audioPeak = 0;
soc.i2s0.onSamples = (pcm) => {
  audioFrames += pcm.length >> 1;
  for (const v of pcm) audioPeak = Math.max(audioPeak, Math.abs(v));
};
soc.gpio.onChange = (pin, lvl) => {
  if (pin === 47) sd.select(!lvl);
  if (pin === 7 && lvl) lcd.deselect();
  if (pin === 25 && !lvl) lcd.reset();
};
soc.loadRom(new Uint8Array(readFileSync(join(here, '../rom/esp32p4_rev300_rom.bin'))));
soc.loadFlash(new Uint8Array(readFileSync(file)));
let out = '';
soc.onUartByte = (b) => {
  out += String.fromCharCode(b);
  process.stdout.write(String.fromCharCode(b));
};
soc.onUsbSerialByte = (b) => usb.push(b);
const usb: number[] = [];
const unmapped = new Map<string, number>();
soc.onUnmapped = (a, w, v, pc) => {
  const k = `${w ? 'W' : 'R'} ${(a >>> 0).toString(16)} @ ${sym(pc)}${w ? ' = ' + (v >>> 0).toString(16) : ''}`;
  unmapped.set(k, (unmapped.get(k) ?? 0) + 1);
};
if (regsLog) for (const r of (soc as unknown as { blocks: Map<number, { touched: Set<number> | null }> }).blocks.values()) r.touched = new Set();
// Last MMIO read per core (the register a stuck poll loop waits on).
const lastRd: [number, number, number][] = [[0, 0, 0], [0, 0, 0]];
for (const r of (soc as unknown as { blocks: Map<number, { base: number; read: (o: number, s: number) => number }> }).blocks.values()) {
  const rd = r.read.bind(r);
  r.read = (o, s) => {
    const v = rd(o, s);
    lastRd[soc.cur] = [r.base + o, v, soc.harts[soc.cur].pc];
    return v;
  };
}
// The app the bootloader would pick: otadata slot, factory, or first OTA slot (see partitions.ts).
const appOffset = bootAppOffset(soc.flash.u8);
const entry = soc.bootApp(appArg !== undefined ? Number(appArg) : appOffset);
console.error(`entry ${sym(entry)}`);

const hot = [new Map<number, number>(), new Map<number, number>()];
const total = Math.round((ms / 1000) * CPU_HZ);
const step = 100_000;
const t0 = performance.now();
const trace: string[] = [];
for (let done = 0; done < total; done += step) {
  soc.run(step);
  for (let c = 0; c < 2; c++) {
    const h = soc.harts[c];
    if (h.halted) continue;
    hot[c].set(h.pc, (hot[c].get(h.pc) ?? 0) + 1);
  }
  if (traceN && done >= total - traceN * step) trace.push(sym(soc.harts[0].pc));
}
const dt = performance.now() - t0;
console.error(`\n--- ran ${ms} ms emulated in ${dt.toFixed(0)} ms (${((total / dt) * 1e-3).toFixed(1)} MIPS)`);
for (let c = 0; c < 2; c++) {
  const h = soc.harts[c];
  console.error(
    `core${c}: ${h.halted ? 'halted' : h.waiting ? 'wfi' : 'running'} pc=${sym(h.pc)} ra=${sym(h.x[1])} sp=${(h.x[2] >>> 0).toString(16)} mcause=${(h.csr[0x342] >>> 0).toString(16)} mepc=${sym(h.csr[0x341])} mtval=${(h.csr[0x343] >>> 0).toString(16)}`,
  );
  console.error(`   last io read: ${(lastRd[c][0] >>> 0).toString(16)} -> ${(lastRd[c][1] >>> 0).toString(16)} @ ${sym(lastRd[c][2])}`);
  const top = [...hot[c].entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
  for (const [pc, n] of top) console.error(`   ${n}x ${sym(pc)}`);
}
if (trace.length) console.error('trace:', trace.join(' | '));
const um = [...unmapped.entries()].slice(0, 40);
if (um.length) console.error('unmapped:\n  ' + um.map(([k, n]) => `${n}x ${k}`).join('\n  '));
if (regsLog) {
  for (const r of (soc as unknown as { blocks: Map<number, { name: string; touched: Set<number> | null }> }).blocks.values())
    if (r.touched?.size) console.error(`regs ${r.name}: ${[...r.touched].sort((a, b) => a - b).map((x) => x.toString(16)).join(' ')}`);
}
if (usb.length) console.error('usb-serial:', JSON.stringify(String.fromCharCode(...usb.slice(-2000))));
void out;
{
  const px = new Uint32Array(LCD_WIDTH * LCD_HEIGHT);
  lcd.render(px);
  const raw = Buffer.alloc((LCD_WIDTH * 3 + 1) * LCD_HEIGHT);
  let lit = 0;
  for (let y = 0; y < LCD_HEIGHT; y++)
    for (let x = 0; x < LCD_WIDTH; x++) {
      const v = px[y * LCD_WIDTH + x];
      const o = y * (LCD_WIDTH * 3 + 1) + 1 + x * 3;
      raw[o] = v & 0xff;
      raw[o + 1] = (v >>> 8) & 0xff;
      raw[o + 2] = (v >>> 16) & 0xff;
      if (v & 0xffffff) lit++;
    }
  const crcT = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c;
  });
  const chunk = (type: string, data: Buffer) => {
    const o = Buffer.alloc(12 + data.length);
    o.writeUInt32BE(data.length, 0);
    o.write(type, 4, 'ascii');
    data.copy(o, 8);
    let c = ~0;
    for (const b of o.subarray(4, 8 + data.length)) c = crcT[(c ^ b) & 0xff] ^ (c >>> 8);
    o.writeUInt32BE(~c >>> 0, 8 + data.length);
    return o;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(LCD_WIDTH, 0);
  ihdr.writeUInt32BE(LCD_HEIGHT, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const png = process.env.PNG ?? 'p4lcd.png';
  writeFileSync(png, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
  console.error(`SD: ${sdBytes} bytes`);
  console.error(`audio: ${audioFrames} frames, peak ${audioPeak}`);
  console.error(`LCD: ${lcdBytes} bytes in, ${lit} lit pixels -> ${png}`);
}
