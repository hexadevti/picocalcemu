import type { Mem } from './bus.js';
import type { Regs } from './regs.js';

/** Byte i of an SPI-mem controller's W0..W15 data buffer. */
export function wbuf(r: Regs, i: number) {
  return (r.get(0x58 + (i & ~3)) >>> ((i & 3) * 8)) & 0xff;
}

export function setWbuf(r: Regs, data: ArrayLike<number>) {
  for (let w = 0; w < 16; w++) {
    let v = 0;
    for (let k = 0; k < 4; k++) v |= (data[w * 4 + k] ?? 0) << (k * 8);
    r.set(0x58 + w * 4, v);
  }
}

/**
 * Runs the user-defined transaction set up in an SPI-mem controller (SPI1 for flash, MSPI1 for
 * PSRAM): command from USER2, address from ADDR, MOSI data from W0..W15, and MISO data back there.
 */
export function userTransaction(r: Regs, dev: (op: number, addr: number, mosiN: number, misoN: number) => number[]) {
  const user = r.get(0x18);
  const op = r.get(0x20) & 0xffff;
  const addrBits = ((r.get(0x1c) >>> 26) & 0x3f) + 1;
  const addrReg = r.get(0x4) >>> 0;
  const addr = user & (1 << 30) ? (addrBits >= 32 ? addrReg : addrReg & ((1 << addrBits) - 1)) >>> 0 : 0;
  const mosiN = user & (1 << 27) ? ((r.get(0x24) & 0x3ff) + 1) >> 3 : 0;
  const misoN = user & (1 << 28) ? ((r.get(0x28) & 0x3ff) + 1 + 7) >> 3 : 0;
  const out = dev(op, addr, mosiN, misoN);
  if (misoN) setWbuf(r, out);
}

/**
 * An AP Memory hex (x16) PSRAM (APS256XXN-like) behind the PSRAM MSPI1 controller: mode
 * register read/write and synchronous read/write, which the driver uses to identify and test it.
 */
export class HexPsram {
  /** MR0..MR8. MR1 vendor 0x0d (AP), MR2 density 7 (256 Mbit) + good-die bit. */
  readonly mr = new Uint8Array([0x09, 0x0d, 0x87, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40]);

  constructor(
    readonly mem: Mem,
    readonly r: Regs,
  ) {
    r.onWrite(0x0, (v) => {
      if (v & (1 << 18)) userTransaction(r, (op, addr, mosiN, misoN) => this.command(op, addr, mosiN, misoN));
      r.set(0x0, v & ~(1 << 18));
    });
  }

  command(op: number, addr: number, mosiN: number, misoN: number): number[] {
    const out: number[] = [];
    switch (op) {
      case 0x4040: // mode register read
        for (let i = 0; i < misoN; i++) out.push(this.mr[(addr + i) % this.mr.length]);
        break;
      case 0xc0c0: // mode register write
        for (let i = 0; i < mosiN; i++) if (addr + i < this.mr.length && addr + i !== 1 && addr + i !== 2) this.mr[addr + i] = wbuf(this.r, i);
        break;
      case 0x8080: // sync write
      case 0xa0a0: // linear burst write
        for (let i = 0; i < mosiN; i++) this.mem.u8[(addr + i) % this.mem.size] = wbuf(this.r, i);
        break;
      case 0x0000: // sync read
      case 0x2020: // linear burst read
        for (let i = 0; i < misoN; i++) out.push(this.mem.u8[(addr + i) % this.mem.size]);
        break;
    }
    return out;
  }
}

/**
 * A NOR flash chip (Winbond W25Q128-like JEDEC ID, sized to the image) behind the SPI1 memory
 * controller, which firmware uses for raw flash commands: ID, status, read, program, erase.
 * Reads through the cache (SPI0/MMU) see the same Mem, so programming is visible at once.
 */
export class SpiFlash {
  /** Status register 1..3. */
  sr = [0, 0, 0];
  /** JEDEC ID bytes: manufacturer, type, capacity (log2 bytes). */
  id: [number, number, number];
  /** Called after an erase or program changed the flash. */
  onWrite: () => void = () => {};

  constructor(
    readonly mem: Mem,
    readonly r: Regs,
  ) {
    this.id = [0xef, 0x40, Math.round(Math.log2(mem.size))];
    // CMD: setting any of bits 17..31 runs the operation; the bit clears when it's done.
    r.onWrite(0x0, (v) => {
      if (v & 0xfffe0000) this.exec(v >>> 0);
      r.set(0x0, v & 0x1ffff);
    });
  }

  private get wel() {
    return (this.sr[0] & 2) !== 0;
  }

  private wbuf(i: number) {
    return wbuf(this.r, i);
  }

  private setWbuf(data: ArrayLike<number>) {
    setWbuf(this.r, data);
  }

  private erase(addr: number, size: number) {
    if (!this.wel) return;
    const a = (addr & ~(size - 1)) % this.mem.size;
    this.mem.u8.fill(0xff, a, a + size);
    this.sr[0] &= ~2;
    this.onWrite();
  }

  private program(addr: number, n: number) {
    if (!this.wel) return;
    const u8 = this.mem.u8;
    const page = addr & ~0xff;
    for (let i = 0; i < n; i++) {
      const a = (page + ((addr + i) & 0xff)) % this.mem.size; // wraps inside the 256-byte page
      u8[a] &= this.wbuf(i);
    }
    this.sr[0] &= ~2;
    this.onWrite();
  }

  private read(addr: number, n: number): number[] {
    const out: number[] = [];
    for (let i = 0; i < n; i++) out.push(this.mem.u8[(addr + i) % this.mem.size]);
    return out;
  }

  /** Runs one flash command (opcode, address, MOSI byte count) and returns the MISO bytes. */
  command(op: number, addr: number, mosiN: number, misoN: number): number[] {
    switch (op) {
      case 0x9f: // RDID
        return [...this.id];
      case 0x05:
        return [this.sr[0], this.sr[0]];
      case 0x35:
        return [this.sr[1]];
      case 0x15:
        return [this.sr[2]];
      case 0x01: // WRSR (SR1[, SR2])
        if (mosiN >= 1) this.sr[0] = (this.sr[0] & 3) | (this.wbuf(0) & 0xfc);
        if (mosiN >= 2) this.sr[1] = this.wbuf(1);
        this.sr[0] &= ~2;
        return [];
      case 0x31:
        this.sr[1] = this.wbuf(0);
        return [];
      case 0x11:
        this.sr[2] = this.wbuf(0);
        return [];
      case 0x06:
        this.sr[0] |= 2;
        return [];
      case 0x04:
        this.sr[0] &= ~2;
        return [];
      case 0x50: // volatile SR write enable
        return [];
      case 0x03:
      case 0x0b:
      case 0x3b:
      case 0x6b:
      case 0xbb:
      case 0xeb:
      case 0x13:
      case 0x0c:
        return this.read(addr, misoN);
      case 0x02:
      case 0x12:
      case 0x32:
        this.program(addr, mosiN);
        return [];
      case 0x20:
      case 0x21:
        this.erase(addr, 0x1000);
        return [];
      case 0x52:
        this.erase(addr, 0x8000);
        return [];
      case 0xd8:
      case 0xdc:
        this.erase(addr, 0x10000);
        return [];
      case 0x60:
      case 0xc7:
        if (this.wel) this.mem.u8.fill(0xff);
        this.sr[0] &= ~2;
        return [];
      case 0x4b: // unique ID (after 4 dummy bytes)
        return [0x50, 0x34, 0x45, 0x4d, 0x55, 0x00, 0x00, 0x01];
      case 0x5a: // SFDP: none
        return new Array(misoN).fill(0xff);
      case 0xab: // release power-down / device ID
        return [this.id[2] - 1, this.id[2] - 1];
      default:
        return [];
    }
  }

  private exec(cmd: number) {
    const r = this.r;
    const addrReg = r.get(0x4) >>> 0;
    if (cmd & (1 << 18)) {
      userTransaction(r, (op, addr, mosiN, misoN) => this.command(op & 0xff, addr, mosiN, misoN));
      return;
    }
    // Legacy one-bit operations: ADDR holds the address in 23:0 and a byte count in 31:24.
    const a = addrReg & 0xffffff;
    const n = addrReg >>> 24;
    if (cmd & (1 << 31)) this.setWbuf(this.read(a, n || 64));
    if (cmd & (1 << 30)) this.sr[0] |= 2;
    if (cmd & (1 << 29)) this.sr[0] &= ~2;
    if (cmd & (1 << 28)) this.setWbuf(this.id);
    if (cmd & (1 << 27)) r.set(0x2c, this.sr[0] | (this.sr[1] << 8));
    if (cmd & (1 << 26)) {
      const v = r.get(0x2c);
      this.sr[0] = (this.sr[0] & 3) | (v & 0xfc);
      this.sr[1] = (v >>> 8) & 0xff;
    }
    if (cmd & (1 << 25)) this.program(a, n || 0);
    if (cmd & (1 << 24)) this.erase(a, 0x1000);
    if (cmd & (1 << 23)) this.erase(a, 0x10000);
    if (cmd & (1 << 22)) {
      if (this.wel) this.mem.u8.fill(0xff);
      this.sr[0] &= ~2;
    }
  }
}
