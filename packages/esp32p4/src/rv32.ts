/**
 * An ESP32-P4 HP core: RV32IMAFC + Zicsr + Zifencei, machine mode only, with the CLIC
 * (core-local interrupt controller) and Espressif's custom CSRs kept as plain storage.
 * The PIE (esp.*) SIMD and hardware-loop extensions are not implemented: they trap as illegal
 * instructions, which is also what the hardware does while their state CSRs say "off".
 */
import type { Bus } from './bus.js';
import { COMPILED, slotOf, type RvJit } from './jit.js';
import { REGS, REGS_STRIDE, X_RUN, type WasmJit } from './wjit.js';

const MSTATUS_MIE = 1 << 3;
const MSTATUS_MPIE = 1 << 7;
const MSTATUS_MPP = 3 << 11;
const MSTATUS_FS = 3 << 13;
/** ESP custom CSR: why the last illegal-instruction trap fired (bit 0 FPU, 1 HWLP, 2 PIE). */
const EXT_ILL = 0x7f0;
const MSTATUS_SD = 1 << 31;

export const CSR = {
  fflags: 0x001,
  frm: 0x002,
  fcsr: 0x003,
  mstatus: 0x300,
  misa: 0x301,
  mie: 0x304,
  mtvec: 0x305,
  mtvt: 0x307,
  mscratch: 0x340,
  mepc: 0x341,
  mcause: 0x342,
  mtval: 0x343,
  mip: 0x344,
  mintthresh: 0x347,
  mcycle: 0xb00,
  minstret: 0xb02,
  mcycleh: 0xb80,
  minstreth: 0xb82,
  cycle: 0xc00,
  time: 0xc01,
  instret: 0xc02,
  cycleh: 0xc80,
  timeh: 0xc81,
  instreth: 0xc82,
  mvendorid: 0xf11,
  marchid: 0xf12,
  mimpid: 0xf13,
  mhartid: 0xf14,
  mintstatus: 0xfb1,
} as const;

/** Interrupt lines of one core's CLIC: 16 internal + 32 from the interrupt matrix. */
export const CLIC_LINES = 48;

/** The AMO funct5 values implemented (word size): LR, SC, swap, add, xor, and, or, min/max(u). */
export const AMO_OPS = new Uint8Array(32);
for (const op of [0, 1, 2, 3, 4, 8, 12, 16, 20, 24, 28]) AMO_OPS[op] = 1;

/** True if CSR `n` can be accessed by compiled code (see Hart.csrOp): not FP or a counter. */
export const csrCompilable = (n: number) => n > 3 && (n & 0xf00) !== 0xb00 && (n & 0xf00) !== 0xc00;

/** The core-local interrupt controller registers (CLIC_INT_CTRL_REG(i) bytes: IP, IE, ATTR, CTL). */
export class Clic {
  readonly ip = new Uint8Array(CLIC_LINES);
  readonly ie = new Uint8Array(CLIC_LINES);
  readonly attr = new Uint8Array(CLIC_LINES);
  readonly ctl = new Uint8Array(CLIC_LINES).fill(0x1f);
  /** Level-sensitive inputs driven by the interrupt matrix (pending while high). */
  readonly level = new Uint8Array(CLIC_LINES);
  /** The P4 CLIC implements 3 ctl bits, all of them level (priority << 5; the low bits read 1). */
  nlbits = 3;
  /** Bumped on every change, so a core knows to look for a new interrupt. */
  version = 0;
  /** Called after an outside change (line input or register write), if set. */
  onChange: (() => void) | null = null;

  /** Sets the input of line `i` (from the interrupt matrix). */
  setLine(i: number, on: boolean) {
    const v = on ? 1 : 0;
    if (this.level[i] === v) return;
    this.level[i] = v;
    // Edge-triggered lines latch the rising edge; level lines follow the input.
    if (this.attr[i] & 2) {
      if (v) this.ip[i] = 1;
    } else this.ip[i] = v;
    this.version++;
    this.onChange?.();
  }

  /** The highest-level enabled pending line above `thresh`, or -1. */
  best(thresh: number): number {
    let best = -1;
    let bl = thresh;
    const fill = 0xff >> this.nlbits;
    for (let i = 0; i < CLIC_LINES; i++) {
      if (this.ip[i] && this.ie[i]) {
        const lv = this.ctl[i] | fill;
        if (lv > bl) {
          bl = lv;
          best = i;
        }
      }
    }
    return best;
  }

  levelOf(i: number) {
    return this.ctl[i] | (0xff >> this.nlbits);
  }

  read(off: number): number {
    if (off < 0x1000) {
      if (off === 0) return (this.nlbits & 0xf) << 1;
      if (off === 4) return (8 << 21) | CLIC_LINES; // 8 ctl bits, number of interrupts
      return 0;
    }
    const i = (off - 0x1000) >> 2;
    if (i >= CLIC_LINES) return 0;
    return this.ip[i] | (this.ie[i] << 8) | (this.attr[i] << 16) | (this.ctl[i] << 24);
  }

  write(off: number, v: number, size: number) {
    if (off < 0x1000) {
      if (off === 0) this.nlbits = Math.max(3, (v >> 1) & 0xf);
      return;
    }
    const i = (off - 0x1000) >> 2;
    if (i >= CLIC_LINES) return;
    // Byte lanes: IP, IE, ATTR, CTL.
    const lane0 = off & 3;
    for (let k = 0; k < size; k++) {
      const lane = lane0 + k;
      const b = (v >>> (k * 8)) & 0xff;
      if (lane === 0) {
        // Level-triggered lines can't be set or cleared by software while driven.
        this.ip[i] = this.attr[i] & 2 ? b & 1 : this.level[i] || b & 1;
      } else if (lane === 1) this.ie[i] = b & 1;
      else if (lane === 2) this.attr[i] = b & 0xc7;
      else this.ctl[i] = (b & 0xe0) | 0x1f;
    }
    this.version++;
    this.onChange?.();
  }
}

/** Expands a 16-bit instruction to its 32-bit form, or 0 if illegal. */
export function expandCompressed(h: number): number {
  const op = h & 3;
  const f3 = (h >> 13) & 7;
  const rdp = ((h >> 2) & 7) + 8;
  const rs1p = ((h >> 7) & 7) + 8;
  const rd = (h >> 7) & 31;
  const rs2 = (h >> 2) & 31;
  const I = (imm: number, rs1: number, f: number, r: number, o: number) =>
    ((imm & 0xfff) << 20) | (rs1 << 15) | (f << 12) | (r << 7) | o;
  const S = (imm: number, rs2_: number, rs1: number, f: number, o: number) =>
    (((imm >> 5) & 0x7f) << 25) | (rs2_ << 20) | (rs1 << 15) | (f << 12) | ((imm & 0x1f) << 7) | o;
  const R = (f7: number, rs2_: number, rs1: number, f: number, r: number, o: number) =>
    (f7 << 25) | (rs2_ << 20) | (rs1 << 15) | (f << 12) | (r << 7) | o;
  const B = (imm: number, rs2_: number, rs1: number, f: number) =>
    (((imm >> 12) & 1) << 31) |
    (((imm >> 5) & 0x3f) << 25) |
    (rs2_ << 20) |
    (rs1 << 15) |
    (f << 12) |
    (((imm >> 1) & 0xf) << 8) |
    (((imm >> 11) & 1) << 7) |
    0x63;
  const J = (imm: number, r: number) =>
    (((imm >> 20) & 1) << 31) |
    (((imm >> 1) & 0x3ff) << 21) |
    (((imm >> 11) & 1) << 20) |
    (((imm >> 12) & 0xff) << 12) |
    (r << 7) |
    0x6f;
  const sext6 = ((h >> 2) & 31) | (h & 0x1000 ? -32 : 0);
  if (op === 0) {
    const lwImm = (((h >> 10) & 7) << 3) | (((h >> 6) & 1) << 2) | (((h >> 5) & 1) << 6);
    switch (f3) {
      case 0: {
        const imm =
          (((h >> 11) & 3) << 4) | (((h >> 7) & 0xf) << 6) | (((h >> 6) & 1) << 2) | (((h >> 5) & 1) << 3);
        return imm ? I(imm, 2, 0, rdp, 0x13) : 0;
      }
      case 2:
        return I(lwImm, rs1p, 2, rdp, 0x03);
      case 3:
        return I(lwImm, rs1p, 2, rdp, 0x07);
      case 6:
        return S(lwImm, rdp, rs1p, 2, 0x23);
      case 7:
        return S(lwImm, rdp, rs1p, 2, 0x27);
    }
    return 0;
  }
  if (op === 1) {
    switch (f3) {
      case 0:
        return I(sext6, rd, 0, rd, 0x13);
      case 1:
      case 5: {
        let imm =
          (((h >> 12) & 1) << 11) |
          (((h >> 11) & 1) << 4) |
          (((h >> 9) & 3) << 8) |
          (((h >> 8) & 1) << 10) |
          (((h >> 7) & 1) << 6) |
          (((h >> 6) & 1) << 7) |
          (((h >> 3) & 7) << 1) |
          (((h >> 2) & 1) << 5);
        if (imm & 0x800) imm |= ~0xfff;
        return J(imm, f3 === 1 ? 1 : 0);
      }
      case 2:
        return I(sext6, 0, 0, rd, 0x13);
      case 3:
        if (rd === 2) {
          let imm =
            (((h >> 12) & 1) << 9) |
            (((h >> 6) & 1) << 4) |
            (((h >> 5) & 1) << 6) |
            (((h >> 3) & 3) << 7) |
            (((h >> 2) & 1) << 5);
          if (imm & 0x200) imm |= ~0x3ff;
          return imm ? I(imm, 2, 0, 2, 0x13) : 0;
        }
        if (!sext6) return 0;
        return ((sext6 << 12) & 0xfffff000) | (rd << 7) | 0x37;
      case 4: {
        const f2 = (h >> 10) & 3;
        const sh = (h >> 2) & 31;
        if (f2 === 0) return h & 0x1000 ? 0 : R(0, sh, rs1p, 5, rs1p, 0x13);
        if (f2 === 1) return h & 0x1000 ? 0 : R(0x20, sh, rs1p, 5, rs1p, 0x13);
        if (f2 === 2) return I(sext6, rs1p, 7, rs1p, 0x13);
        if (h & 0x1000) return 0;
        const r2 = rdp;
        switch ((h >> 5) & 3) {
          case 0:
            return R(0x20, r2, rs1p, 0, rs1p, 0x33);
          case 1:
            return R(0, r2, rs1p, 4, rs1p, 0x33);
          case 2:
            return R(0, r2, rs1p, 6, rs1p, 0x33);
          default:
            return R(0, r2, rs1p, 7, rs1p, 0x33);
        }
      }
      case 6:
      case 7: {
        let imm =
          (((h >> 12) & 1) << 8) |
          (((h >> 10) & 3) << 3) |
          (((h >> 5) & 3) << 6) |
          (((h >> 3) & 3) << 1) |
          (((h >> 2) & 1) << 5);
        if (imm & 0x100) imm |= ~0x1ff;
        return B(imm, 0, rs1p, f3 === 6 ? 0 : 1);
      }
    }
    return 0;
  }
  if (op === 2) {
    switch (f3) {
      case 0:
        return h & 0x1000 ? 0 : R(0, (h >> 2) & 31, rd, 1, rd, 0x13);
      case 2:
      case 3: {
        if (f3 === 2 && !rd) return 0;
        const imm = (((h >> 12) & 1) << 5) | (((h >> 4) & 7) << 2) | (((h >> 2) & 3) << 6);
        return I(imm, 2, 2, rd, f3 === 2 ? 0x03 : 0x07);
      }
      case 4:
        if (!(h & 0x1000)) {
          if (!rs2) return rd ? I(0, rd, 0, 0, 0x67) : 0;
          return R(0, rs2, 0, 0, rd, 0x33);
        }
        if (!rd && !rs2) return 0x00100073; // ebreak
        if (!rs2) return I(0, rd, 0, 1, 0x67);
        return R(0, rs2, rd, 0, rd, 0x33);
      case 6:
      case 7: {
        const imm = (((h >> 9) & 0xf) << 2) | (((h >> 7) & 3) << 6);
        return S(imm, rs2, 2, 2, f3 === 6 ? 0x23 : 0x27);
      }
    }
  }
  return 0;
}

export const cexp = new Int32Array(65536);
for (let h = 0; h < 65536; h++) cexp[h] = (h & 3) === 3 ? 0 : expandCompressed(h);

export function mulhu(a: number, b: number): number {
  a >>>= 0;
  b >>>= 0;
  const al = a & 0xffff;
  const ah = a >>> 16;
  const bl = b & 0xffff;
  const bh = b >>> 16;
  const ll = al * bl;
  const lh = al * bh;
  const hl = ah * bl;
  const hh = ah * bh;
  const mid = (ll >>> 16) + (lh & 0xffff) + (hl & 0xffff);
  return (hh + (lh >>> 16) + (hl >>> 16) + Math.floor(mid / 65536)) | 0;
}

const f32 = new Float32Array(1);
const i32 = new Int32Array(f32.buffer);
const bitsOf = (v: number) => {
  f32[0] = v;
  return i32[0];
};
const CANON_NAN = 0x7fc00000;

/** Rounds `v` to an integer with RISC-V rounding mode `rm` (0 RNE, 1 RTZ, 2 RDN, 3 RUP, 4 RMM). */
function roundRm(v: number, rm: number): number {
  switch (rm) {
    case 1:
      return Math.trunc(v);
    case 2:
      return Math.floor(v);
    case 3:
      return Math.ceil(v);
    case 4:
      return v < 0 ? -Math.round(-v) : Math.round(v);
    default: {
      const r = Math.round(v);
      // Math.round rounds halves up; RNE rounds them to even.
      return r - v === 0.5 && r % 2 !== 0 ? r - 1 : r;
    }
  }
}

export interface HartHost {
  /** The bus as this core sees it (core-local blocks mapped for `hart`). */
  bus: Bus;
  /** Called for ebreak, illegal instructions etc., before trapping; return true to skip the trap. */
  onTrap?(hart: Hart, cause: number, tval: number): boolean | void;
  /** Block compiler shared by the cores; without one every instruction is interpreted. */
  jit?: RvJit;
  /** The WebAssembly block compiler (takes precedence over `jit`); x must then be `regs(hartId)`. */
  wjit?: WasmJit;
  /** Where the hart keeps its registers (NREGS words; see wjit.ts). */
  regs?: (hartId: number) => Int32Array;
  /**
   * A delay loop on mcycle (see Hart.cycleWait) has been fast-forwarded by `cycles` cycles: the
   * core should now sit out that much simulated time.
   */
  onCycleWait?(hart: Hart, cycles: number): void;
}

/** Shortest mcycle delay worth fast-forwarding (cycles left); shorter ones just spin. */
const CYCLE_WAIT_MIN = 64;

export class Hart {
  /**
   * x0-x31; x[32] is scratch: a compiled block leaves the count of instructions it ran there;
   * x[33]: instructions the wasm dispatcher ran (see wjit.ts).
   */
  readonly x: Int32Array;
  readonly f = new Float32Array(32);
  readonly fi = new Int32Array(this.f.buffer);
  pc = 0;
  readonly csr = new Int32Array(4096);
  readonly clic = new Clic();
  /** Instructions retired (the cycle counter: one cycle each). */
  cycles = 0;
  private cycleBase = 0;
  /** Sleeping in WFI until an interrupt is pending. */
  waiting = false;
  /** Held in reset / stalled: does not run. */
  halted = false;
  /** LR reservation address, or -1. */
  resv = -1;
  /** Instructions this run() has executed so far, as of the last block boundary. */
  icount = 0;
  /** Ends the current run() at the next instruction boundary (see requestYield). */
  private yieldNow = false;
  /** The CLIC version the hart last checked for interrupts (-1/-2: check now). */
  clicSeen = -1;
  private bus: Bus;

  constructor(
    readonly hartId: number,
    private readonly host: HartHost,
  ) {
    this.bus = host.bus;
    this.x = host.regs?.(hartId) ?? new Int32Array(35);
    this.csr[CSR.mhartid] = hartId;
    this.csr[CSR.misa] = (1 << 30) | 0b1000100101101; // RV32 IMAFC + X
    this.csr[CSR.mstatus] = MSTATUS_MPP;
    this.csr[CSR.mvendorid] = 0x612;
  }

  reset(pc: number) {
    this.x.fill(0);
    this.pc = pc;
    this.waiting = false;
    this.halted = false;
    this.csr[CSR.mstatus] = MSTATUS_MPP;
    this.csr[CSR.mintthresh] = 0;
    this.csr[CSR.mintstatus] = 0;
  }

  /**
   * A CSR instruction (csrrw/s/c, f3 1-3 or 5-7) with source `src` (rs1's value or the immediate);
   * returns the old value. For compiled code: `n` must satisfy csrCompilable.
   */
  csrOp(ins: number, src: number): number {
    const n = ins >>> 20;
    const old = this.csrRead(n);
    const f3 = (ins >> 12) & 3;
    if (f3 === 1) this.csrWrite(n, src);
    else if ((ins >> 15) & 31) this.csrWrite(n, f3 === 2 ? old | src : old & ~src);
    return old;
  }

  /** A word AMO (funct5 in AMO_OPS) at `a` with operand `b`; returns the value for rd. */
  amo(ins: number, a: number, b: number): number {
    const bus = this.bus;
    const op = ins >>> 27;
    if (op === 2) {
      // LR
      const v = bus.read32(a);
      this.resv = a;
      bus.watch = true; // other cores' stores must now break the reservation
      return v;
    }
    if (op === 3) {
      // SC
      const ok = this.resv === a;
      this.resv = -1;
      if (!ok) return 1;
      bus.write32(a, b);
      return 0;
    }
    const old = bus.read32(a);
    let v: number;
    switch (op) {
      case 1:
        v = b;
        break;
      case 0:
        v = old + b;
        break;
      case 4:
        v = old ^ b;
        break;
      case 12:
        v = old & b;
        break;
      case 8:
        v = old | b;
        break;
      case 16:
        v = old < b ? old : b;
        break;
      case 20:
        v = old > b ? old : b;
        break;
      case 24:
        v = old >>> 0 < b >>> 0 ? old : b;
        break;
      default:
        v = old >>> 0 > b >>> 0 ? old : b;
    }
    bus.write32(a, v | 0);
    return old;
  }

  private csrRead(n: number): number {
    switch (n) {
      case CSR.mcycle:
      case CSR.cycle:
      case CSR.minstret:
      case CSR.instret:
        return (this.cycles - this.cycleBase) | 0;
      case CSR.mcycleh:
      case CSR.cycleh:
      case CSR.minstreth:
      case CSR.instreth:
        return Math.floor((this.cycles - this.cycleBase) / 4294967296) | 0;
      case CSR.fflags:
        return this.csr[CSR.fcsr] & 0x1f;
      case CSR.frm:
        return (this.csr[CSR.fcsr] >> 5) & 7;
      case CSR.mip: {
        // Machine software/timer/external aren't used with the CLIC; report the CLIC's view.
        return 0;
      }
    }
    return this.csr[n];
  }

  private csrWrite(n: number, v: number) {
    switch (n) {
      case CSR.mhartid:
      case CSR.misa:
      case CSR.mvendorid:
      case CSR.mintstatus:
        return;
      case CSR.mcycle:
      case CSR.minstret:
        this.cycleBase = this.cycles - (v >>> 0);
        return;
      case CSR.mcycleh:
      case CSR.minstreth:
        return;
      case CSR.fflags:
        this.csr[CSR.fcsr] = (this.csr[CSR.fcsr] & ~0x1f) | (v & 0x1f);
        this.fsDirty();
        return;
      case CSR.frm:
        this.csr[CSR.fcsr] = (this.csr[CSR.fcsr] & 0x1f) | ((v & 7) << 5);
        this.fsDirty();
        return;
      case CSR.fcsr:
        this.csr[n] = v & 0xff;
        this.fsDirty();
        return;
      case CSR.mstatus: {
        let s = (v & (MSTATUS_MIE | MSTATUS_MPIE | MSTATUS_FS)) | MSTATUS_MPP;
        if ((s & MSTATUS_FS) === MSTATUS_FS) s |= MSTATUS_SD;
        this.csr[n] = s;
        // mcause.mpie mirrors mstatus.mpie in CLIC mode.
        this.csr[CSR.mcause] = (this.csr[CSR.mcause] & ~(1 << 27)) | (s & MSTATUS_MPIE ? 1 << 27 : 0);
        this.clicSeen = -1;
        return;
      }
      case CSR.mcause: {
        this.csr[n] = v;
        const s = this.csr[CSR.mstatus];
        this.csr[CSR.mstatus] = (s & ~MSTATUS_MPIE) | (v & (1 << 27) ? MSTATUS_MPIE : 0);
        return;
      }
      case CSR.mintthresh:
        this.csr[n] = v & 0xff;
        this.clicSeen = -1;
        return;
    }
    this.csr[n] = v;
  }

  private fsDirty() {
    this.csr[CSR.mstatus] |= MSTATUS_FS | MSTATUS_SD;
  }

  /** Takes a synchronous exception; returns the handler address. */
  trap(cause: number, tval: number, pc: number): number {
    if (this.host.onTrap?.(this, cause, tval)) return pc;
    const c = this.csr;
    const s = c[CSR.mstatus];
    const mil = (c[CSR.mintstatus] >>> 24) & 0xff;
    c[CSR.mepc] = pc;
    c[CSR.mtval] = tval;
    c[CSR.mcause] = (cause & 0x7ff) | (3 << 28) | (s & MSTATUS_MIE ? 1 << 27 : 0) | (mil << 16);
    c[CSR.mstatus] = (s & ~(MSTATUS_MIE | MSTATUS_MPIE)) | (s & MSTATUS_MIE ? MSTATUS_MPIE : 0);
    this.clicSeen = -1;
    const tv = c[CSR.mtvec];
    return (tv & 3) === 3 ? tv & ~0x3f : tv & ~3;
  }

  /**
   * True if checkIrq would take an interrupt now (or a yield is due). If it would not, marks the
   * CLIC as seen, as checkIrq does, so the run loop needn't look again.
   */
  irqDue(): boolean {
    if (this.yieldNow) return true;
    const clic = this.clic;
    if (clic.version === this.clicSeen) return false;
    const c = this.csr;
    if (c[CSR.mstatus] & MSTATUS_MIE) {
      const mil = (c[CSR.mintstatus] >>> 24) & 0xff;
      if (clic.best(Math.max(mil, c[CSR.mintthresh] & 0xff)) >= 0) return true;
    }
    this.clicSeen = clic.version;
    return false;
  }

  /** Takes the best pending interrupt if it may preempt. Returns true if it did. */
  private checkIrq(): boolean {
    const c = this.csr;
    const clic = this.clic;
    if (clic.version === this.clicSeen) return false;
    const s = c[CSR.mstatus];
    if (!(s & MSTATUS_MIE)) {
      // Enabling MIE resets clicSeen, so there's no need to look again until then.
      this.clicSeen = clic.version;
      return false;
    }
    const mil = (c[CSR.mintstatus] >>> 24) & 0xff;
    const th = Math.max(mil, c[CSR.mintthresh] & 0xff);
    const id = clic.best(th);
    this.clicSeen = clic.version;
    if (id < 0) return false;
    this.waiting = false;
    const lvl = clic.levelOf(id);
    c[CSR.mepc] = this.pc;
    c[CSR.mcause] = (1 << 31) | (3 << 28) | (1 << 27) | (mil << 16) | id;
    c[CSR.mstatus] = (s & ~MSTATUS_MIE) | MSTATUS_MPIE;
    c[CSR.mintstatus] = (lvl << 24) | (c[CSR.mintstatus] & 0xffffff);
    if (clic.attr[id] & 2) {
      clic.ip[id] = 0;
      clic.version++;
    }
    this.clicSeen = -1;
    const tv = c[CSR.mtvec];
    if (clic.attr[id] & 1) {
      // Selective hardware vectoring: jump through the mtvt table.
      c[CSR.mcause] |= 1 << 30;
      this.pc = this.bus.read32((c[CSR.mtvt] & ~0x3f) + id * 4) & ~1;
      c[CSR.mcause] &= ~(1 << 30);
    } else this.pc = (tv & 3) === 3 ? tv & ~0x3f : tv & ~3;
    return true;
  }

  /**
   * Gives up the rest of the current run() slice after the instruction in flight, as if the core
   * had stalled: used to fast-forward loops that only wait for time to pass.
   */
  /**
   * `csrr X, mcycle` at `pc` that just read `now` into X. If it heads a delay loop
   *   pc: csrr X, mcycle; sub X, X, A (or c.sub); bltu X, B, pc
   * that has more than CYCLE_WAIT_MIN cycles to go, the counter jumps to the loop's end and the
   * host parks the core for that long: the loop exits on its next pass, as it would have after
   * spinning, without the host emulating every pass (ESP-ROM's ets_delay_us is one).
   */
  private cycleWait(pc: number, rd: number, now: number) {
    // Matched afresh each time (a few reads, next to an interpreted CSR access): code in RAM may change.
    const regs = this.matchDelayLoop(pc, rd);
    if (regs === 0) return;
    const x = this.x;
    const left = (x[regs & 0xff] >>> 0) - (((now - x[regs >>> 8]) | 0) >>> 0);
    if (left <= CYCLE_WAIT_MIN) return;
    this.cycles += left;
    this.host.onCycleWait!(this, left);
  }

  /** (A << 8) | B if `pc` heads a delay loop on X = `rd` (see cycleWait), else 0. */
  private matchDelayLoop(pc: number, rd: number): number {
    const bus = this.bus;
    let at = pc + 4;
    let a: number;
    const h = bus.read16(at) & 0xffff;
    if ((h & 0xfc63) === 0x8c01) {
      // c.sub rd', rs2'
      if (((h >>> 7) & 7) + 8 !== rd) return 0;
      a = ((h >>> 2) & 7) + 8;
      at += 2;
    } else {
      const w = bus.read32(at);
      if ((w & 0xfe00707f) !== 0x40000033 || ((w >>> 7) & 31) !== rd || ((w >>> 15) & 31) !== rd) return 0;
      a = (w >>> 20) & 31;
      at += 4;
    }
    const w = bus.read32(at);
    if ((w & 0x707f) !== 0x6063 || ((w >>> 15) & 31) !== rd) return 0; // bltu X, B
    const off =
      (((w >> 31) << 12) | (((w >>> 7) & 1) << 11) | (((w >>> 25) & 0x3f) << 5) | (((w >>> 8) & 0xf) << 1)) | 0;
    if (at + off !== pc) return 0;
    const b = (w >>> 20) & 31;
    if (!a || !b || a === rd || b === rd) return 0;
    return (a << 8) | b;
  }

  requestYield() {
    this.yieldNow = true;
    this.clicSeen = -2; // forces the per-instruction interrupt check, which sees yieldNow
  }

  /** True if an interrupt would wake the core from WFI (enabled and above threshold, MIE ignored). */
  irqPending(): boolean {
    const mil = (this.csr[CSR.mintstatus] >>> 24) & 0xff;
    return this.clic.best(Math.max(mil, this.csr[CSR.mintthresh] & 0xff)) >= 0;
  }

  /**
   * Runs up to `budget` instructions; stops early on WFI. Returns the instructions run.
   */
  run(budget: number): number {
    if (this.halted) return 0;
    if (this.waiting) {
      if (!this.irqPending()) return 0;
      this.waiting = false;
    }
    const x = this.x;
    const f = this.f;
    const fi = this.fi;
    const bus = this.bus;
    const csr = this.csr;
    const wjit = this.host.wjit ?? null;
    const jit = wjit === null ? (this.host.jit ?? null) : null;
    const tags = jit?.tags;
    const vals = jit?.vals;
    const wtags = wjit?.tags;
    const wvals = wjit?.vals;
    const r = REGS + this.hartId * REGS_STRIDE;
    let pc = this.pc;
    let n = 0;
    this.checkIrq();
    pc = this.pc;
    let entry = true;
    for (; n < budget; n++) {
      this.icount = n;
      if (this.clic.version !== this.clicSeen) {
        if (this.yieldNow) {
          this.yieldNow = false;
          this.clicSeen = -1;
          break;
        }
        this.pc = pc;
        if (this.checkIrq()) {
          pc = this.pc;
          entry = true;
        }
      }
      if (wjit !== null) {
        const i = slotOf(pc);
        let k = wtags![i] === pc ? wvals![i] : wjit.fill(i, pc);
        if (k === 0 && entry) k = wjit.visit(i, pc, bus);
        if (k !== 0) {
          pc = wjit.exec(this, r, pc, budget - n, n);
          n += x[X_RUN] - 1;
          continue;
        }
      } else if (jit !== null) {
        const i = slotOf(pc);
        let blk = tags![i] === pc ? vals![i] : jit.fill(i, pc);
        if (blk === null && entry) blk = jit.visit(i, pc, bus);
        if (blk !== null) {
          pc = blk.fn(x, bus);
          n += x[32] - 1;
          continue;
        }
      }
      // Fetch.
      let ins: number;
      let len = 4;
      const pg = bus.page(pc);
      if (pg && (pc & 0xffff) <= 0xfffc && !(pc & 1)) {
        const o = pg.base + (pc & 0xffff);
        const lo = pg.m.u16[o >>> 1];
        if ((lo & 3) !== 3) {
          ins = cexp[lo];
          len = 2;
        } else ins = lo | (pg.m.u16[(o >>> 1) + 1] << 16);
      } else {
        const lo = bus.read16(pc);
        if ((lo & 3) !== 3) {
          ins = cexp[lo];
          len = 2;
        } else ins = lo | (bus.read16(pc + 2) << 16);
      }
      const rd = (ins >> 7) & 31;
      const rs1 = (ins >> 15) & 31;
      const rs2 = (ins >> 20) & 31;
      const f3 = (ins >> 12) & 7;
      let next = pc + len;
      switch (ins & 0x7f) {
        case 0x37: // LUI
          if (rd) x[rd] = ins & 0xfffff000;
          break;
        case 0x17: // AUIPC
          if (rd) x[rd] = pc + (ins & 0xfffff000);
          break;
        case 0x6f: {
          // JAL
          const imm =
            ((ins >> 11) & 0xfff00000) | (ins & 0xff000) | ((ins >> 9) & 0x800) | ((ins >> 20) & 0x7fe);
          if (rd) x[rd] = next;
          next = pc + imm;
          break;
        }
        case 0x67: {
          // JALR
          const t = (x[rs1] + (ins >> 20)) & ~1;
          if (rd) x[rd] = next;
          next = t;
          break;
        }
        case 0x63: {
          const a = x[rs1];
          const b = x[rs2];
          let take: boolean;
          switch (f3) {
            case 0:
              take = a === b;
              break;
            case 1:
              take = a !== b;
              break;
            case 4:
              take = a < b;
              break;
            case 5:
              take = a >= b;
              break;
            case 6:
              take = a >>> 0 < b >>> 0;
              break;
            case 7:
              take = a >>> 0 >= b >>> 0;
              break;
            default:
              next = this.trap(2, ins, pc);
              take = false;
          }
          if (take)
            next =
              pc +
              (((ins >> 19) & 0xfffff000) | ((ins << 4) & 0x800) | ((ins >> 20) & 0x7e0) | ((ins >> 7) & 0x1e));
          break;
        }
        case 0x03: {
          const a = (x[rs1] + (ins >> 20)) | 0;
          let v: number;
          switch (f3) {
            case 0:
              v = (bus.read8(a) << 24) >> 24;
              break;
            case 1:
              v = (bus.read16(a) << 16) >> 16;
              break;
            case 2:
              v = bus.read32(a);
              break;
            case 4:
              v = bus.read8(a);
              break;
            case 5:
              v = bus.read16(a);
              break;
            default:
              next = this.trap(2, ins, pc);
              v = 0;
          }
          if (rd) x[rd] = v;
          break;
        }
        case 0x23: {
          const a = (x[rs1] + (((ins >> 20) & ~31) | ((ins >> 7) & 31))) | 0;
          const v = x[rs2];
          if (f3 === 0) bus.write8(a, v & 0xff);
          else if (f3 === 1) bus.write16(a, v & 0xffff);
          else if (f3 === 2) bus.write32(a, v);
          else next = this.trap(2, ins, pc);
          break;
        }
        case 0x13: {
          const imm = ins >> 20;
          const a = x[rs1];
          let v: number;
          switch (f3) {
            case 0:
              v = a + imm;
              break;
            case 1:
              v = a << (imm & 31);
              break;
            case 2:
              v = a < imm ? 1 : 0;
              break;
            case 3:
              v = a >>> 0 < imm >>> 0 ? 1 : 0;
              break;
            case 4:
              v = a ^ imm;
              break;
            case 5:
              v = imm & 0x400 ? a >> (imm & 31) : a >>> (imm & 31);
              break;
            case 6:
              v = a | imm;
              break;
            default:
              v = a & imm;
          }
          if (rd) x[rd] = v;
          break;
        }
        case 0x33: {
          const a = x[rs1];
          const b = x[rs2];
          const f7 = ins >>> 25;
          let v: number;
          if (f7 === 1) {
            switch (f3) {
              case 0:
                v = Math.imul(a, b);
                break;
              case 1:
                v = mulhu(a, b) - (a < 0 ? b : 0) - (b < 0 ? a : 0);
                break;
              case 2:
                v = mulhu(a, b) - (a < 0 ? b : 0);
                break;
              case 3:
                v = mulhu(a, b);
                break;
              case 4:
                v = b === 0 ? -1 : a === -0x80000000 && b === -1 ? a : (a / b) | 0;
                break;
              case 5:
                v = b === 0 ? -1 : ((a >>> 0) / (b >>> 0)) | 0;
                break;
              case 6:
                v = b === 0 ? a : a === -0x80000000 && b === -1 ? 0 : a % b;
                break;
              default:
                v = b === 0 ? a : (a >>> 0) % (b >>> 0);
            }
          } else {
            switch (f3) {
              case 0:
                v = f7 ? a - b : a + b;
                break;
              case 1:
                v = a << (b & 31);
                break;
              case 2:
                v = a < b ? 1 : 0;
                break;
              case 3:
                v = a >>> 0 < b >>> 0 ? 1 : 0;
                break;
              case 4:
                v = a ^ b;
                break;
              case 5:
                v = f7 ? a >> (b & 31) : a >>> (b & 31);
                break;
              case 6:
                v = a | b;
                break;
              default:
                v = a & b;
            }
          }
          if (rd) x[rd] = v;
          break;
        }
        case 0x0f: // FENCE / FENCE.I
          break;
        case 0x73: {
          if (f3 === 0) {
            if (ins === 0x30200073) {
              // MRET
              const s = csr[CSR.mstatus];
              const mc = csr[CSR.mcause];
              csr[CSR.mstatus] = (s & ~MSTATUS_MIE) | (s & MSTATUS_MPIE ? MSTATUS_MIE : 0) | MSTATUS_MPIE;
              csr[CSR.mintstatus] = (((mc >>> 16) & 0xff) << 24) | (csr[CSR.mintstatus] & 0xffffff);
              next = csr[CSR.mepc];
              this.clicSeen = -1;
            } else if (ins === 0x10500073) {
              // WFI
              this.pc = next;
              if (!this.irqPending()) {
                this.waiting = true;
                this.cycles += n + 1;
                return n + 1;
              }
            } else if (ins === 0x00100073) next = this.trap(3, pc, pc);
            else if (ins === 0x00000073) next = this.trap(11, 0, pc);
            else next = this.trap(2, ins, pc);
            break;
          }
          const n_ = ins >>> 20;
          const src = f3 & 4 ? rs1 : x[rs1];
          let old: number;
          if (n_ >= 0x001 && n_ <= 0x003 && !(csr[CSR.mstatus] & MSTATUS_FS)) {
            csr[EXT_ILL] |= 1;
            next = this.trap(2, ins, pc);
            break;
          }
          this.cycles += n; // mcycle counts this batch's instructions too
          old = this.csrRead(n_);
          switch (f3 & 3) {
            case 1:
              this.csrWrite(n_, src);
              break;
            case 2:
              if (rs1) this.csrWrite(n_, old | src);
              break;
            case 3:
              if (rs1) this.csrWrite(n_, old & ~src);
              break;
            default:
              next = this.trap(2, ins, pc);
              old = x[rd];
          }
          this.cycles -= n;
          if (rd) x[rd] = old;
          if (n_ === CSR.mcycle && rd && f3 === 2 && !rs1 && this.host.onCycleWait) this.cycleWait(pc, rd, old);
          break;
        }
        case 0x2f: {
          // AMO (word only)
          if (f3 !== 2 || !AMO_OPS[ins >>> 27]) {
            next = this.trap(2, ins, pc);
            break;
          }
          const v = this.amo(ins, x[rs1], x[rs2]);
          if (rd) x[rd] = v;
          break;
        }
        case 0x07: // FLW
        case 0x27: // FSW
        case 0x43: // FMADD
        case 0x47: // FMSUB
        case 0x4b: // FNMSUB
        case 0x4f: // FNMADD
        case 0x53: {
          if (!(csr[CSR.mstatus] & MSTATUS_FS)) {
            csr[EXT_ILL] |= 1; // ESP EXT_ILL: the fault came from an FPU instruction (lazy FPU switch)
            next = this.trap(2, ins, pc);
            break;
          }
          const r = this.fp(ins, pc);
          if (r === -1) next = this.trap(2, ins, pc);
          break;
        }
        default:
          if (ins === 0 && len === 2) next = this.trap(2, 0, pc);
          else next = this.trap(2, len === 2 ? bus.read16(pc) : ins, pc);
      }
      x[0] = 0;
      entry = next !== pc + len || COMPILED[ins & 0x7f] === 0;
      pc = next | 0;
    }
    this.pc = pc;
    this.cycles += n;
    return n;
  }

  /** Executes an F-extension instruction. Returns -1 if illegal. */
  private fp(ins: number, _pc: number): number {
    const x = this.x;
    const f = this.f;
    const fi = this.fi;
    const op = ins & 0x7f;
    const rd = (ins >> 7) & 31;
    const rs1 = (ins >> 15) & 31;
    const rs2 = (ins >> 20) & 31;
    const f3 = (ins >> 12) & 7;
    const csr = this.csr;
    if (op === 0x07) {
      if (f3 !== 2) return -1;
      fi[rd] = this.bus.read32((x[rs1] + (ins >> 20)) | 0);
      this.fsDirty();
      return 0;
    }
    if (op === 0x27) {
      if (f3 !== 2) return -1;
      this.bus.write32((x[rs1] + (((ins >> 20) & ~31) | ((ins >> 7) & 31))) | 0, fi[rs2]);
      return 0;
    }
    this.fsDirty();
    if (op !== 0x53) {
      if (((ins >> 25) & 3) !== 0) return -1;
      const rs3 = ins >>> 27;
      const a = f[rs1];
      const b = f[rs2];
      const c = f[rs3];
      let v: number;
      switch (op) {
        case 0x43:
          v = a * b + c;
          break;
        case 0x47:
          v = a * b - c;
          break;
        case 0x4b:
          v = -(a * b) + c;
          break;
        default:
          v = -(a * b) - c;
      }
      this.setF(rd, v);
      return 0;
    }
    const f7 = ins >>> 25;
    const a = f[rs1];
    const b = f[rs2];
    const rm = f3 === 7 ? (csr[CSR.fcsr] >> 5) & 7 : f3;
    switch (f7) {
      case 0x00:
        this.setF(rd, a + b);
        return 0;
      case 0x04:
        this.setF(rd, a - b);
        return 0;
      case 0x08:
        this.setF(rd, a * b);
        return 0;
      case 0x0c:
        if (b === 0 && a === a && a !== 0) csr[CSR.fcsr] |= 8; // DZ
        this.setF(rd, a / b);
        return 0;
      case 0x2c:
        this.setF(rd, Math.sqrt(a));
        return 0;
      case 0x10: {
        // FSGNJ / FSGNJN / FSGNJX
        const ia = fi[rs1];
        const ib = fi[rs2];
        let s: number;
        if (f3 === 0) s = ib & 0x80000000;
        else if (f3 === 1) s = ~ib & 0x80000000;
        else if (f3 === 2) s = (ia ^ ib) & 0x80000000;
        else return -1;
        fi[rd] = (ia & 0x7fffffff) | s;
        return 0;
      }
      case 0x14: {
        // FMIN / FMAX
        if (f3 > 1) return -1;
        let v: number;
        if (a !== a && b !== b) {
          fi[rd] = CANON_NAN;
          return 0;
        }
        if (a !== a) v = b;
        else if (b !== b) v = a;
        else if (a === 0 && b === 0) {
          const na = fi[rs1] < 0;
          const nb = fi[rs2] < 0;
          v = f3 === 0 ? (na || nb ? -0 : 0) : na && nb ? -0 : 0;
        } else v = f3 === 0 ? (a < b ? a : b) : a > b ? a : b;
        f[rd] = v;
        return 0;
      }
      case 0x60: {
        // FCVT.W[U].S
        let v: number;
        if (a !== a) v = rs2 === 0 ? 0x7fffffff : -1;
        else {
          const r = roundRm(a, rm);
          if (r !== a) csr[CSR.fcsr] |= 1;
          if (rs2 === 0) v = r > 2147483647 ? 0x7fffffff : r < -2147483648 ? -0x80000000 : r;
          else if (rs2 === 1) v = r > 4294967295 ? -1 : r < 0 ? 0 : r | 0;
          else return -1;
          if (rs2 === 0 ? r > 2147483647 || r < -2147483648 : r > 4294967295 || r < 0) csr[CSR.fcsr] |= 16;
        }
        if (rd) x[rd] = v | 0;
        return 0;
      }
      case 0x68:
        // FCVT.S.W[U]
        this.setF(rd, rs2 === 0 ? x[rs1] : x[rs1] >>> 0);
        return 0;
      case 0x70:
        if (rs2 !== 0) return -1;
        if (f3 === 0) {
          if (rd) x[rd] = fi[rs1];
        } else if (f3 === 1) {
          if (rd) x[rd] = this.fclass(rs1);
        } else return -1;
        return 0;
      case 0x78:
        if (f3 !== 0 || rs2 !== 0) return -1;
        fi[rd] = x[rs1];
        return 0;
      case 0x50: {
        let v: boolean;
        if (f3 === 2) v = a === b;
        else if (f3 === 1) v = a < b;
        else if (f3 === 0) v = a <= b;
        else return -1;
        if ((a !== a || b !== b) && f3 !== 2) csr[CSR.fcsr] |= 16;
        if (rd) x[rd] = v ? 1 : 0;
        return 0;
      }
    }
    return -1;
  }

  private setF(rd: number, v: number) {
    this.f[rd] = v;
    if (v !== v) this.fi[rd] = CANON_NAN;
  }

  private fclass(r: number): number {
    const b = this.fi[r];
    const neg = b < 0;
    const exp = (b >>> 23) & 0xff;
    const man = b & 0x7fffff;
    if (exp === 0xff) {
      if (man === 0) return neg ? 1 << 0 : 1 << 7;
      return man & 0x400000 ? 1 << 9 : 1 << 8;
    }
    if (exp === 0) {
      if (man === 0) return neg ? 1 << 3 : 1 << 4;
      return neg ? 1 << 2 : 1 << 5;
    }
    return neg ? 1 << 1 : 1 << 6;
  }
}

export { bitsOf };
