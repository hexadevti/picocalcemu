// Packs the loadable sections of an ESP32-P4 ROM ELF (from espressif/esp-rom-elfs) into the blob
// format Esp32P4.loadRom() takes: repeated [u32 addr, u32 length, bytes...], little-endian.
//   npx tsx packages/esp32p4/scripts/mkrom.ts esp32p4_rev300_rom.elf packages/esp32p4/rom/esp32p4_rev300_rom.bin
import { readFileSync, writeFileSync } from 'node:fs';

const [src, dst] = process.argv.slice(2);
const elf = readFileSync(src);
const dv = new DataView(elf.buffer, elf.byteOffset, elf.byteLength);
const shoff = dv.getUint32(0x20, true);
const shentsize = dv.getUint16(0x2e, true);
const shnum = dv.getUint16(0x30, true);
const parts: Buffer[] = [];
let total = 0;
for (let i = 0; i < shnum; i++) {
  const o = shoff + i * shentsize;
  const type = dv.getUint32(o + 4, true);
  const flags = dv.getUint32(o + 8, true);
  const addr = dv.getUint32(o + 12, true);
  const off = dv.getUint32(o + 16, true);
  const size = dv.getUint32(o + 20, true);
  // PROGBITS with contents in ROM or internal RAM (some of the ROM's .data and .rodata.interface
  // lack SHF_ALLOC; .eh_frame is linked at 0x40000000 but isn't in the mask ROM). NOBITS (bss) is zero RAM already.
  const inChip = (addr >= 0x4fc00000 && addr < 0x4fc20000) || (addr >= 0x4ff00000 && addr < 0x4ffc0000);
  if (type !== 1 || !inChip || !size) continue;
  void flags;
  const hdr = Buffer.alloc(8);
  hdr.writeUInt32LE(addr, 0);
  hdr.writeUInt32LE(size, 4);
  parts.push(hdr, elf.subarray(off, off + size));
  total += size;
  console.log(addr.toString(16), size.toString(16));
}
writeFileSync(dst, Buffer.concat(parts));
console.log(`${total} bytes -> ${dst}`);
