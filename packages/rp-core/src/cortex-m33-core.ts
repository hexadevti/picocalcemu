/**
 * ARMv8-M Mainline core, as the Cortex-M33 in the RP2350: the full Thumb-2 instruction set with the
 * DSP extension, the single-precision FPU (FPv5-SP, see m33-fpu.ts), coprocessor hooks (the RP2350's
 * GPIO and double-precision coprocessors) and the v8-M exception model with an NVIC of 64 lines and
 * 4 priority bits.
 *
 * The Security Extension is modelled as "always Secure": the RP2350 SDK runs everything in the
 * Secure state, so the SAU, Non-secure banking and the secure-gateway machinery are not emulated.
 *
 * It extends CortexM0Core only so that it can stand in for it wherever the RP2040 peripherals,
 * SIO and board code expect a core; everything that executes is overridden here.
 */
import { CortexM0Core } from './cortex-m0-core.js';
import { executeFP, FPSCR_DN } from './m33-fpu.js';
import type { RP2040 } from './rp2040.js';

export const EXC_NMI = 2;
export const EXC_HARDFAULT = 3;
export const EXC_MEMMANAGE = 4;
export const EXC_BUSFAULT = 5;
export const EXC_USAGEFAULT = 6;
export const EXC_SECUREFAULT = 7;
export const EXC_SVCALL = 11;
export const EXC_DEBUGMON = 12;
export const EXC_PENDSV = 14;
export const EXC_SYSTICK = 15;

/** UFSR bits (CFSR[31:16]). */
export const UFSR_UNDEFINSTR = 1 << 16;
export const UFSR_INVSTATE = 1 << 17;
export const UFSR_INVPC = 1 << 18;
export const UFSR_NOCP = 1 << 19;
export const UFSR_UNALIGNED = 1 << 24;
export const UFSR_DIVBYZERO = 1 << 25;

const LOG_NAME = 'CortexM33';

const NVIC_LINES = 64;

/** A coprocessor reached through MCR/MRC/MCRR/MRRC/CDP (and their "2" forms) on one CP number. */
export interface Coprocessor {
  mcr(core: CortexM33Core, op1: number, crn: number, crm: number, op2: number, value: number, two: boolean): void;
  mrc(core: CortexM33Core, op1: number, crn: number, crm: number, op2: number, two: boolean): number;
  mcrr(core: CortexM33Core, op1: number, crm: number, lo: number, hi: number, two: boolean): void;
  /** Returns [Rt, Rt2]. */
  mrrc(core: CortexM33Core, op1: number, crm: number, two: boolean): [number, number];
  cdp(core: CortexM33Core, op1: number, crd: number, crn: number, crm: number, op2: number, two: boolean): void;
}

function sext8(v: number) {
  return (v << 24) >> 24;
}
function sext16(v: number) {
  return (v << 16) >> 16;
}
function ror(v: number, n: number) {
  n &= 31;
  return n ? ((v >>> n) | (v << (32 - n))) >>> 0 : v >>> 0;
}

/** 32x32 -> 64 unsigned multiply; the high word goes to `mulHi`. */
let mulHi = 0;
function umul64(a: number, b: number) {
  const aL = a & 0xffff;
  const aH = a >>> 16;
  const bL = b & 0xffff;
  const bH = b >>> 16;
  const ll = aL * bL;
  const lh = aL * bH;
  const hl = aH * bL;
  const mid = (ll >>> 16) + (lh & 0xffff) + (hl & 0xffff);
  mulHi = (aH * bH + (lh >>> 16) + (hl >>> 16) + Math.floor(mid / 0x10000)) >>> 0;
  return (((mid & 0xffff) << 16) | (ll & 0xffff)) >>> 0;
}
function smul64(a: number, b: number) {
  const lo = umul64(a >>> 0, b >>> 0);
  let hi = mulHi;
  if (a & 0x80000000) hi -= b >>> 0;
  if (b & 0x80000000) hi -= a >>> 0;
  mulHi = hi >>> 0;
  return lo;
}

function signedSat(x: number, bits: number): [number, boolean] {
  const max = 2 ** (bits - 1) - 1;
  const min = -(2 ** (bits - 1));
  if (x > max) return [max, true];
  if (x < min) return [min, true];
  return [x, false];
}
function unsignedSat(x: number, bits: number): [number, boolean] {
  const max = 2 ** bits - 1;
  if (x > max) return [max, true];
  if (x < 0) return [0, true];
  return [x, false];
}

export class CortexM33Core extends CortexM0Core {
  /** Next instruction address; branches set it while an instruction executes. */
  private next = 0;
  /** Cycles taken by the current instruction. */
  private cyc = 1;
  /** Exception entry/return happened inside the current instruction: leave ITSTATE alone. */
  private itOverride = false;

  // ---- Architectural state beyond the M0 ----
  itstate = 0;
  Q = false;
  GE = 0;
  handlerMode = false;
  BASEPRI = 0;
  FAULTMASK = false;
  FPCA = false;
  MSPLIM = 0;
  PSPLIM = 0;
  /** TIMER0, whose TIMERAWH/TIMERAWL (0x400b0024/28) jitRead32 reads without the bus dispatch (set by RP2350). */
  rawTimer: { readRawHigh(): number; readRawLow(): number } | null = null;
  /** Local exclusive monitor (LDREX/STREX). */
  private exclusive = false;

  // ---- FPU ----
  readonly s = new Uint32Array(32);
  readonly sf = new Float32Array(this.s.buffer);
  FPSCR = 0;
  FPDSCR = 0;
  FPCCR = 0xc0000000; // ASPEN | LSPEN
  FPCAR = 0;

  // ---- System control block ----
  PRIGROUP = 0;
  SCR = 0;
  CCR = 0x201;
  SHCSR = 0;
  CFSR = 0;
  HFSR = 0;
  MMFAR = 0;
  BFAR = 0;
  CPACR = 0;
  /** Core is locked up (fault while handling a HardFault); it stops executing. */
  lockedUp = false;

  // ---- NVIC ----
  readonly nvicEnabled = new Uint32Array(NVIC_LINES / 32);
  readonly nvicPending = new Uint32Array(NVIC_LINES / 32);
  readonly nvicLevel = new Uint32Array(NVIC_LINES / 32);
  readonly nvicActive = new Uint32Array(NVIC_LINES / 32);
  readonly nvicPriority = new Uint8Array(NVIC_LINES);
  /** System handler priorities, indexed by exception number (4..15). */
  readonly shpr = new Uint8Array(16);
  readonly activeStack: number[] = [];

  /** Coprocessors by number (0..15); 10 and 11 are the FPU. */
  readonly coprocessors: (Coprocessor | undefined)[] = new Array(16).fill(undefined);
  /** Called for BKPT; returning true means the breakpoint was handled (high-level ROM calls). */
  onBreakpoint: ((core: CortexM33Core, imm: number) => boolean) | null = null;
  /** Called when a fault is raised (exception number, faulting PC), for diagnostics. */
  onFault: ((core: CortexM33Core, exc: number, pc: number, cfsr: number) => void) | null = null;

  constructor(rp2040: RP2040, index = 0) {
    super(rp2040, index);
  }

  // Direct views of SRAM and XIP flash for the hot paths (instruction fetch, aligned loads and
  // stores), bypassing the bus dispatch. Set up on first use: the chip's memories are class fields
  // that may not exist yet while this core is constructed.
  private sram16: Uint16Array | null = null;
  private sram32: Uint32Array = new Uint32Array(0);
  private sramBytes = 0;
  private flash16: Uint16Array = new Uint16Array(0);
  private flash32: Uint32Array = new Uint32Array(0);
  private flashBytes = 0;
  /** XIP address translation: offsets below directLimit read flash at offset + directShift. */
  private qmi: { directShift: number; directLimit: number } = { directShift: 0, directLimit: 0 };

  private initFastMemory() {
    // A bus without these memories (test harnesses) keeps every access on the slow path.
    const sram = this.rp2040.sram ?? new Uint8Array(0);
    const flash = this.rp2040.flash ?? new Uint8Array(0);
    this.sram16 = new Uint16Array(sram.buffer, sram.byteOffset, sram.length >>> 1);
    this.sram32 = new Uint32Array(sram.buffer, sram.byteOffset, sram.length >>> 2);
    this.sramBytes = sram.length;
    // XIP covers 16 MB of flash per chip select.
    const flashBytes = Math.min(flash.length, 0x1000000);
    this.flash16 = new Uint16Array(flash.buffer, flash.byteOffset, flashBytes >>> 1);
    this.flash32 = new Uint32Array(flash.buffer, flash.byteOffset, flashBytes >>> 2);
    this.flashBytes = flashBytes;
    const qmi = (this.rp2040 as unknown as { qmi?: { directShift: number; directLimit: number } }).qmi;
    // Without a QMI (an RP2040 hosting this core in tests) XIP always reads flash directly.
    this.qmi = qmi ?? { directShift: 0, directLimit: flashBytes };
  }

  /** Halfword instruction fetch (pc is always halfword aligned). */
  private fetch16(pc: number) {
    if (this.sram16 === null) this.initFastMemory();
    let off = (pc - 0x20000000) >>> 0;
    if (off < this.sramBytes) return this.sram16![off >>> 1];
    off = (pc - 0x10000000) >>> 0;
    if (off < this.qmi.directLimit) return this.flash16[(off + this.qmi.directShift) >>> 1];
    return this.rp2040.readUint16(pc);
  }

  override reset() {
    this.handlerMode = false;
    this.itstate = 0;
    this.Q = false;
    this.GE = 0;
    this.BASEPRI = 0;
    this.FAULTMASK = false;
    this.PM = false;
    this.FPCA = false;
    this.nPRIV = false;
    this.switchStack(0 as never);
    this.IPSR = 0;
    this.activeStack.length = 0;
    this.nvicEnabled.fill(0);
    this.nvicPending.fill(0);
    this.nvicActive.fill(0);
    this.nvicPriority.fill(0);
    this.shpr.fill(0);
    this.pendingNMI = this.pendingPendSV = this.pendingSVCall = this.pendingSystick = false;
    this.FPSCR = 0;
    this.FPCCR = 0xc0000000;
    this.CPACR = 0;
    this.SHCSR = 0;
    this.CFSR = 0;
    this.HFSR = 0;
    this.SCR = 0;
    this.PRIGROUP = 0;
    this.lockedUp = false;
    this.exclusive = false;
    this.waiting = false;
    this.waitingForEvent = false;
    this.SP = this.readUint32(this.VTOR) & ~3;
    this.PC = this.readUint32(this.VTOR + 4) & ~1;
    this.cycles = 0;
  }

  // ---- PSRs ----
  override get APSR() {
    return (
      ((this.N ? 0x80000000 : 0) |
        (this.Z ? 0x40000000 : 0) |
        (this.C ? 0x20000000 : 0) |
        (this.V ? 0x10000000 : 0) |
        (this.Q ? 0x08000000 : 0) |
        (this.GE << 16)) >>>
      0
    );
  }
  override set APSR(value: number) {
    this.N = !!(value & 0x80000000);
    this.Z = !!(value & 0x40000000);
    this.C = !!(value & 0x20000000);
    this.V = !!(value & 0x10000000);
    this.Q = !!(value & 0x08000000);
    this.GE = (value >>> 16) & 0xf;
  }
  get EPSR() {
    const it = this.itstate;
    return (1 << 24) | ((it & 3) << 25) | ((it >>> 2) << 10);
  }
  override get xPSR() {
    return (this.APSR | this.EPSR | this.IPSR) >>> 0;
  }
  override set xPSR(value: number) {
    this.APSR = value;
    this.IPSR = value & 0x1ff;
    this.itstate = ((value >>> 25) & 3) | (((value >>> 10) & 0x3f) << 2);
  }

  get CONTROL() {
    // SFPA (bit 3) follows FPCA: everything runs Secure.
    return (this.nPRIV ? 1 : 0) | ((this.SPSEL as number) ? 2 : 0) | (this.FPCA ? 0xc : 0);
  }

  // ---- Memory (unaligned accesses are split, as the M33 allows for LDR/STR/LDRH/STRH) ----
  read32(addr: number) {
    addr >>>= 0;
    if (addr & 3) {
      this.cyc++;
      return (
        (this.rp2040.readUint8(addr) |
          (this.rp2040.readUint8(addr + 1) << 8) |
          (this.rp2040.readUint8(addr + 2) << 16) |
          (this.rp2040.readUint8(addr + 3) << 24)) >>>
        0
      );
    }
    if (this.sram16 === null) this.initFastMemory();
    let off = (addr - 0x20000000) >>> 0;
    if (off < this.sramBytes) return this.sram32[off >>> 2];
    off = (addr - 0x10000000) >>> 0;
    if (off < this.qmi.directLimit) return this.flash32[(off + this.qmi.directShift) >>> 2];
    return this.rp2040.readUint32(addr) >>> 0;
  }
  read16(addr: number) {
    addr >>>= 0;
    if (addr & 1) {
      return this.rp2040.readUint8(addr) | (this.rp2040.readUint8(addr + 1) << 8);
    }
    return this.rp2040.readUint16(addr) & 0xffff;
  }
  read8(addr: number) {
    return this.rp2040.readUint8(addr >>> 0) & 0xff;
  }
  write32(addr: number, value: number) {
    addr >>>= 0;
    if (addr & 3) {
      for (let i = 0; i < 4; i++) this.rp2040.writeUint8(addr + i, (value >>> (8 * i)) & 0xff);
      return;
    }
    if (this.sram16 === null) this.initFastMemory();
    const off = (addr - 0x20000000) >>> 0;
    if (off < this.sramBytes) {
      this.sram32[off >>> 2] = value;
      const cp = this.rp2040.codePages;
      if (cp !== null && cp[off >>> 8] !== 0) this.rp2040.onCodeWrite?.(off, 4);
      return;
    }
    this.rp2040.writeUint32(addr, value >>> 0);
  }
  write16(addr: number, value: number) {
    addr >>>= 0;
    if (addr & 1) {
      this.rp2040.writeUint8(addr, value & 0xff);
      this.rp2040.writeUint8(addr + 1, (value >>> 8) & 0xff);
      return;
    }
    this.rp2040.writeUint16(addr, value & 0xffff);
  }
  write8(addr: number, value: number) {
    this.rp2040.writeUint8(addr >>> 0, value & 0xff);
  }

  // ---- Flags helpers ----
  private addc(x: number, y: number, carry: number, setflags: boolean) {
    const usum = x + y + carry;
    const result = usum >>> 0;
    if (setflags) {
      this.N = result >= 0x80000000;
      this.Z = result === 0;
      this.C = usum > 0xffffffff;
      this.V = (result | 0) !== (x | 0) + (y | 0) + carry;
    }
    return result;
  }
  private setNZ(result: number) {
    this.N = (result & 0x80000000) !== 0;
    this.Z = result >>> 0 === 0;
  }

  /** Shift_C; the carry out is left in `sc`. type: 0 LSL, 1 LSR, 2 ASR, 3 ROR, 4 RRX. */
  private sc = false;
  private shiftC(value: number, type: number, amount: number, carryIn: boolean) {
    value >>>= 0;
    if (type === 4) {
      this.sc = (value & 1) !== 0;
      return ((carryIn ? 0x80000000 : 0) | (value >>> 1)) >>> 0;
    }
    if (amount === 0) {
      this.sc = carryIn;
      return value;
    }
    switch (type) {
      case 0:
        if (amount > 32) {
          this.sc = false;
          return 0;
        }
        if (amount === 32) {
          this.sc = (value & 1) !== 0;
          return 0;
        }
        this.sc = ((value >>> (32 - amount)) & 1) !== 0;
        return (value << amount) >>> 0;
      case 1:
        if (amount > 32) {
          this.sc = false;
          return 0;
        }
        if (amount === 32) {
          this.sc = value >>> 31 === 1;
          return 0;
        }
        this.sc = ((value >>> (amount - 1)) & 1) !== 0;
        return value >>> amount;
      case 2:
        if (amount >= 32) {
          this.sc = value >>> 31 === 1;
          return this.sc ? 0xffffffff : 0;
        }
        this.sc = (((value | 0) >> (amount - 1)) & 1) !== 0;
        return ((value | 0) >> amount) >>> 0;
      default: {
        const r = ror(value, amount);
        this.sc = r >>> 31 === 1;
        return r;
      }
    }
  }
  /** DecodeImmShift + Shift_C for an instruction's (type, imm5) fields. */
  private immShiftC(value: number, type: number, imm5: number, carryIn: boolean) {
    if (type === 3 && imm5 === 0) return this.shiftC(value, 4, 1, carryIn);
    if ((type === 1 || type === 2) && imm5 === 0) imm5 = 32;
    return this.shiftC(value, type, imm5, carryIn);
  }
  /** ThumbExpandImm_C; carry out in `sc`. */
  private expandImmC(imm12: number, carryIn: boolean) {
    if (imm12 >>> 10 === 0) {
      const imm8 = imm12 & 0xff;
      this.sc = carryIn;
      switch ((imm12 >>> 8) & 3) {
        case 0:
          return imm8;
        case 1:
          return ((imm8 << 16) | imm8) >>> 0;
        case 2:
          return ((imm8 << 24) | (imm8 << 8)) >>> 0;
        default:
          return (imm8 * 0x01010101) >>> 0;
      }
    }
    const r = ror(0x80 | (imm12 & 0x7f), (imm12 >>> 7) & 0x1f);
    this.sc = r >>> 31 === 1;
    return r;
  }

  // ---- Branching ----
  /** Redirects execution after the current instruction (for high-level ROM hooks such as BKPT). */
  branchTo(addr: number) {
    this.next = addr & ~1;
  }
  private branch(addr: number) {
    this.next = addr & ~1;
    this.cyc++;
  }
  /** BXWritePC / LoadWritePC: handles EXC_RETURN in Handler mode. */
  private bxWritePC(addr: number) {
    addr >>>= 0;
    if (this.handlerMode && addr >>> 24 === 0xff) {
      this.exceptionReturn(addr);
      return;
    }
    this.next = addr & ~1;
    this.cyc++;
  }

  /** JIT support: BXWritePC, its cycles added to `cycles` and the target left in R[15]. */
  jitBX(addr: number) {
    this.cyc = 0;
    this.bxWritePC(addr);
    this.registers[15] = this.next;
    this.cycles += this.cyc;
  }

  /** JIT support: read32 with its extra cycles (unaligned access) added to `cycles`. */
  jitRead32(addr: number) {
    if (this.rawTimer !== null) {
      if (addr === 0x400b0028) return this.rawTimer.readRawLow();
      if (addr === 0x400b0024) return this.rawTimer.readRawHigh();
    }
    const c = this.cyc;
    const v = this.read32(addr);
    this.cycles += this.cyc - c;
    return v;
  }

  override BXWritePC(address: number) {
    this.bxWritePC(address);
    this.PC = this.next;
  }

  // ---- Execution ----
  override executeInstruction(): number {
    if (this.interruptsUpdated) {
      if (this.checkForInterrupts()) {
        this.waiting = false;
      }
    }
    if (this.lockedUp) {
      this.waiting = true;
      return 1;
    }
    const R = this.registers;
    const pc = R[15];
    const hw1 = this.fetch16(pc);
    const it = this.itstate;
    this.cyc = 1;
    this.itOverride = false;
    if (hw1 >= 0xe800) {
      const hw2 = this.fetch16(pc + 2);
      this.next = pc + 4;
      R[15] = pc + 4;
      if (it === 0 || this.checkCondition(it >>> 4)) this.exec32(hw1, hw2, pc);
    } else {
      this.next = pc + 2;
      R[15] = pc + 4;
      if (it === 0 || this.checkCondition(it >>> 4)) this.exec16(hw1, pc);
    }
    if (it !== 0 && !this.itOverride) {
      this.itstate = (it & 7) === 0 ? 0 : (it & 0xe0) | ((it << 1) & 0x1f);
    }
    R[15] = this.next;
    this.cycles += this.cyc;
    return this.cyc;
  }

  private undefinedInstruction(pc: number, hw1: number, hw2?: number) {
    this.logger.warn(
      LOG_NAME,
      `Undefined instruction at 0x${pc.toString(16)}: ${hw1.toString(16)}${hw2 !== undefined ? ' ' + hw2.toString(16) : ''}`,
    );
    this.fault(EXC_USAGEFAULT, UFSR_UNDEFINSTR, pc);
  }

  private exec16(op: number, pc: number) {
    const R = this.registers;
    const setflags = this.itstate === 0;
    switch (op >>> 11) {
      case 0: // LSL imm (MOV)
      case 1: // LSR imm
      case 2: {
        // ASR imm
        const imm5 = (op >>> 6) & 0x1f;
        const Rm = (op >>> 3) & 7;
        const Rd = op & 7;
        const r = this.immShiftC(R[Rm], op >>> 11, imm5, this.C);
        R[Rd] = r;
        if (setflags) {
          this.setNZ(r);
          this.C = this.sc;
        }
        return;
      }
      case 3: {
        const Rn = (op >>> 3) & 7;
        const Rd = op & 7;
        const x = (op >>> 6) & 7;
        switch ((op >>> 9) & 3) {
          case 0:
            R[Rd] = this.addc(R[Rn], R[x], 0, setflags);
            return;
          case 1:
            R[Rd] = this.addc(R[Rn], ~R[x] >>> 0, 1, setflags);
            return;
          case 2:
            R[Rd] = this.addc(R[Rn], x, 0, setflags);
            return;
          default:
            R[Rd] = this.addc(R[Rn], ~x >>> 0, 1, setflags);
            return;
        }
      }
      case 4: {
        // MOV imm8
        const Rd = (op >>> 8) & 7;
        R[Rd] = op & 0xff;
        if (setflags) this.setNZ(op & 0xff);
        return;
      }
      case 5: // CMP imm8
        this.addc(R[(op >>> 8) & 7], ~(op & 0xff) >>> 0, 1, true);
        return;
      case 6: {
        const Rd = (op >>> 8) & 7;
        R[Rd] = this.addc(R[Rd], op & 0xff, 0, setflags);
        return;
      }
      case 7: {
        const Rd = (op >>> 8) & 7;
        R[Rd] = this.addc(R[Rd], ~(op & 0xff) >>> 0, 1, setflags);
        return;
      }
      case 8:
        if (op & 0x400) this.exec16Special(op, pc);
        else this.exec16DataProcessing(op, setflags);
        return;
      case 9: {
        // LDR literal
        const addr = ((pc + 4) & ~3) + ((op & 0xff) << 2);
        R[(op >>> 8) & 7] = this.read32(addr);
        this.cyc++;
        return;
      }
      case 10:
      case 11: {
        const Rm = (op >>> 6) & 7;
        const Rn = (op >>> 3) & 7;
        const Rt = op & 7;
        const addr = (R[Rn] + R[Rm]) >>> 0;
        this.cyc++;
        switch ((op >>> 9) & 7) {
          case 0:
            this.write32(addr, R[Rt]);
            return;
          case 1:
            this.write16(addr, R[Rt]);
            return;
          case 2:
            this.write8(addr, R[Rt]);
            return;
          case 3:
            R[Rt] = sext8(this.read8(addr));
            return;
          case 4:
            R[Rt] = this.read32(addr);
            return;
          case 5:
            R[Rt] = this.read16(addr);
            return;
          case 6:
            R[Rt] = this.read8(addr);
            return;
          default:
            R[Rt] = sext16(this.read16(addr));
            return;
        }
      }
      case 12:
      case 13:
      case 14:
      case 15:
      case 16:
      case 17: {
        const imm5 = (op >>> 6) & 0x1f;
        const Rn = (op >>> 3) & 7;
        const Rt = op & 7;
        const base = R[Rn];
        this.cyc++;
        switch (op >>> 11) {
          case 12:
            this.write32(base + (imm5 << 2), R[Rt]);
            return;
          case 13:
            R[Rt] = this.read32(base + (imm5 << 2));
            return;
          case 14:
            this.write8(base + imm5, R[Rt]);
            return;
          case 15:
            R[Rt] = this.read8(base + imm5);
            return;
          case 16:
            this.write16(base + (imm5 << 1), R[Rt]);
            return;
          default:
            R[Rt] = this.read16(base + (imm5 << 1));
            return;
        }
      }
      case 18:
        this.write32(R[13] + ((op & 0xff) << 2), R[(op >>> 8) & 7]);
        this.cyc++;
        return;
      case 19:
        R[(op >>> 8) & 7] = this.read32(R[13] + ((op & 0xff) << 2));
        this.cyc++;
        return;
      case 20: // ADR
        R[(op >>> 8) & 7] = ((pc + 4) & ~3) + ((op & 0xff) << 2);
        return;
      case 21: // ADD Rd, SP, #imm
        R[(op >>> 8) & 7] = R[13] + ((op & 0xff) << 2);
        return;
      case 22:
      case 23:
        this.exec16Misc(op, pc);
        return;
      case 24: {
        // STM
        const Rn = (op >>> 8) & 7;
        let addr = R[Rn];
        for (let i = 0; i < 8; i++) {
          if (op & (1 << i)) {
            this.write32(addr, R[i]);
            addr += 4;
            this.cyc++;
          }
        }
        R[Rn] = addr;
        return;
      }
      case 25: {
        // LDM
        const Rn = (op >>> 8) & 7;
        let addr = R[Rn];
        for (let i = 0; i < 8; i++) {
          if (op & (1 << i)) {
            R[i] = this.read32(addr);
            addr += 4;
            this.cyc++;
          }
        }
        if (!(op & (1 << Rn))) R[Rn] = addr;
        return;
      }
      case 26:
      case 27: {
        const cond = (op >>> 8) & 0xf;
        if (cond === 0xe) {
          this.undefinedInstruction(pc, op);
          return;
        }
        if (cond === 0xf) {
          this.pendingSVCall = true;
          this.interruptsUpdated = true;
          return;
        }
        if (this.checkCondition(cond)) this.branch(pc + 4 + (sext8(op & 0xff) << 1));
        return;
      }
      case 28: // B
        this.branch(pc + 4 + (((op & 0x7ff) << 21) >> 20));
        return;
      default:
        this.undefinedInstruction(pc, op);
    }
  }

  private exec16DataProcessing(op: number, setflags: boolean) {
    const R = this.registers;
    const Rm = (op >>> 3) & 7;
    const Rdn = op & 7;
    const a = R[Rdn];
    const b = R[Rm];
    let r: number;
    switch ((op >>> 6) & 0xf) {
      case 0: // AND
        r = (a & b) >>> 0;
        break;
      case 1: // EOR
        r = (a ^ b) >>> 0;
        break;
      case 2: // LSL
      case 3: // LSR
      case 4: // ASR
      case 7: {
        // ROR
        const opc = (op >>> 6) & 0xf;
        const type = opc === 7 ? 3 : opc - 2;
        r = this.shiftC(a, type, b & 0xff, this.C);
        R[Rdn] = r;
        if (setflags) {
          this.setNZ(r);
          this.C = this.sc;
        }
        return;
      }
      case 5: // ADC
        R[Rdn] = this.addc(a, b, this.C ? 1 : 0, setflags);
        return;
      case 6: // SBC
        R[Rdn] = this.addc(a, ~b >>> 0, this.C ? 1 : 0, setflags);
        return;
      case 8: // TST
        this.setNZ(a & b);
        return;
      case 9: // RSB #0
        R[Rdn] = this.addc(~b >>> 0, 0, 1, setflags);
        return;
      case 10: // CMP
        this.addc(a, ~b >>> 0, 1, true);
        return;
      case 11: // CMN
        this.addc(a, b, 0, true);
        return;
      case 12: // ORR
        r = (a | b) >>> 0;
        break;
      case 13: // MUL
        r = Math.imul(a, b) >>> 0;
        break;
      case 14: // BIC
        r = (a & ~b) >>> 0;
        break;
      default: // MVN
        r = ~b >>> 0;
        R[Rdn] = r;
        if (setflags) this.setNZ(r);
        return;
    }
    R[Rdn] = r;
    if (setflags) this.setNZ(r);
  }

  private exec16Special(op: number, pc: number) {
    const R = this.registers;
    const Rm = (op >>> 3) & 0xf;
    switch ((op >>> 8) & 3) {
      case 0: {
        // ADD (register), high registers
        const Rdn = ((op >>> 4) & 8) | (op & 7);
        const r = (R[Rdn] + R[Rm]) >>> 0;
        if (Rdn === 15) this.branch(r);
        else R[Rdn] = r;
        return;
      }
      case 1: {
        const Rn = ((op >>> 4) & 8) | (op & 7);
        this.addc(R[Rn], ~R[Rm] >>> 0, 1, true);
        return;
      }
      case 2: {
        const Rd = ((op >>> 4) & 8) | (op & 7);
        if (Rd === 15) this.branch(R[Rm]);
        else R[Rd] = R[Rm];
        return;
      }
      default: {
        const target = R[Rm];
        if (op & 0x80) {
          // BLX
          R[14] = (pc + 2) | 1;
          this.next = target & ~1;
          this.cyc++;
        } else {
          this.bxWritePC(target);
        }
      }
    }
  }

  private exec16Misc(op: number, pc: number) {
    const R = this.registers;
    switch ((op >>> 8) & 0xf) {
      case 0: {
        const imm = (op & 0x7f) << 2;
        R[13] = op & 0x80 ? R[13] - imm : R[13] + imm;
        return;
      }
      case 1:
      case 3:
      case 9:
      case 11: {
        // CBZ / CBNZ
        const imm = ((op >>> 3) & 0x1f) | ((op >>> 4) & 0x20);
        const zero = R[op & 7] === 0;
        if (zero !== ((op & 0x800) !== 0)) this.branch(pc + 4 + (imm << 1));
        return;
      }
      case 2: {
        const Rm = (op >>> 3) & 7;
        const Rd = op & 7;
        const v = R[Rm];
        switch ((op >>> 6) & 3) {
          case 0:
            R[Rd] = sext16(v);
            return;
          case 1:
            R[Rd] = sext8(v);
            return;
          case 2:
            R[Rd] = v & 0xffff;
            return;
          default:
            R[Rd] = v & 0xff;
            return;
        }
      }
      case 4:
      case 5: {
        // PUSH
        const list = (op & 0xff) | (op & 0x100 ? 0x4000 : 0);
        this.pushList(list);
        return;
      }
      case 6: {
        // CPS
        if ((op & 0xffe8) === 0xb660) {
          const disable = (op & 0x10) !== 0;
          if (op & 2) this.PM = disable;
          if (op & 1) this.FAULTMASK = disable;
          this.interruptsUpdated = true;
          return;
        }
        this.undefinedInstruction(pc, op);
        return;
      }
      case 10: {
        const Rm = (op >>> 3) & 7;
        const Rd = op & 7;
        const v = R[Rm];
        switch ((op >>> 6) & 3) {
          case 0:
            R[Rd] = ((v << 24) | ((v & 0xff00) << 8) | ((v >>> 8) & 0xff00) | (v >>> 24)) >>> 0;
            return;
          case 1:
            R[Rd] = (((v & 0x00ff00ff) << 8) | ((v >>> 8) & 0x00ff00ff)) >>> 0;
            return;
          case 3:
            R[Rd] = (sext8(v) << 8) | ((v >>> 8) & 0xff);
            return;
          default:
            this.undefinedInstruction(pc, op);
            return;
        }
      }
      case 12:
      case 13: {
        // POP
        const list = (op & 0xff) | (op & 0x100 ? 0x8000 : 0);
        this.popList(list);
        return;
      }
      case 14: {
        // BKPT
        const imm = op & 0xff;
        if (this.onBreakpoint?.(this, imm)) return;
        this.breakRewind = 2;
        this.rp2040.onBreak(imm);
        return;
      }
      case 15: {
        if (op & 0xf) {
          // IT
          this.itstate = op & 0xff;
          return;
        }
        this.hint((op >>> 4) & 0xf);
        return;
      }
      default:
        this.undefinedInstruction(pc, op);
    }
  }

  private hint(opA: number) {
    switch (opA) {
      case 2: // WFE
        this.cyc++;
        if (this.eventRegistered) {
          this.eventRegistered = false;
        } else {
          this.waiting = true;
          this.waitingForEvent = true;
        }
        return;
      case 3: // WFI
        this.cyc++;
        if (!this.hasWakeup()) {
          this.waiting = true;
          this.waitingForEvent = false;
        }
        return;
      case 4: // SEV
        if (this.onSev) this.onSev();
        else this.eventRegistered = true;
        return;
      default: // NOP, YIELD and others
        return;
    }
  }

  private pushList(list: number) {
    const R = this.registers;
    let count = 0;
    for (let i = 0; i < 16; i++) if (list & (1 << i)) count++;
    let addr = (R[13] - 4 * count) >>> 0;
    R[13] = addr;
    for (let i = 0; i < 15; i++) {
      if (list & (1 << i)) {
        this.write32(addr, R[i]);
        addr += 4;
      }
    }
    this.cyc += count;
  }

  private popList(list: number) {
    const R = this.registers;
    let addr = R[13];
    let count = 0;
    for (let i = 0; i < 15; i++) {
      if (list & (1 << i)) {
        R[i] = this.read32(addr);
        addr += 4;
        count++;
      }
    }
    if (list & 0x8000) {
      const target = this.read32(addr);
      addr += 4;
      R[13] = addr;
      this.bxWritePC(target);
    } else {
      R[13] = addr;
    }
    this.cyc += count;
  }

  // ---- 32-bit instructions ----
  private exec32(hw1: number, hw2: number, pc: number) {
    const op1 = (hw1 >>> 11) & 3;
    const op2 = (hw1 >>> 4) & 0x7f;
    if (op1 === 1) {
      if ((op2 & 0x64) === 0) this.loadStoreMultiple(hw1, hw2, pc);
      else if ((op2 & 0x64) === 0x04) this.loadStoreDual(hw1, hw2, pc);
      else if ((op2 & 0x60) === 0x20) this.dataProcessingShiftedReg(hw1, hw2, pc);
      else this.coprocessor(hw1, hw2, pc);
    } else if (op1 === 2) {
      if (hw2 & 0x8000) this.branchesAndMisc(hw1, hw2, pc);
      else if (hw1 & 0x200) this.plainImmediate(hw1, hw2, pc);
      else this.modifiedImmediate(hw1, hw2);
    } else {
      if ((op2 & 0x71) === 0x00) this.loadStoreSingle(hw1, hw2, pc);
      else if ((op2 & 0x67) === 0x01 || (op2 & 0x67) === 0x03 || (op2 & 0x67) === 0x05)
        this.loadStoreSingle(hw1, hw2, pc);
      else if ((op2 & 0x70) === 0x20) this.dataProcessingReg(hw1, hw2, pc);
      else if ((op2 & 0x78) === 0x30) this.multiply(hw1, hw2, pc);
      else if ((op2 & 0x78) === 0x38) this.longMultiply(hw1, hw2, pc);
      else if (op2 & 0x40) this.coprocessor(hw1, hw2, pc);
      else this.undefinedInstruction(pc, hw1, hw2);
    }
  }

  private loadStoreMultiple(hw1: number, hw2: number, pc: number) {
    const R = this.registers;
    const op = (hw1 >>> 7) & 3;
    const L = (hw1 & 0x10) !== 0;
    const W = (hw1 & 0x20) !== 0;
    const Rn = hw1 & 0xf;
    const list = hw2;
    let count = 0;
    for (let i = 0; i < 16; i++) if (list & (1 << i)) count++;
    if (op === 1) {
      // IA
      let addr = R[Rn];
      const end = (addr + 4 * count) >>> 0;
      if (L) {
        if (W && !(list & (1 << Rn))) R[Rn] = end;
        for (let i = 0; i < 15; i++) {
          if (list & (1 << i)) {
            R[i] = this.read32(addr);
            addr += 4;
          }
        }
        if (list & 0x8000) this.bxWritePC(this.read32(addr));
      } else {
        for (let i = 0; i < 15; i++) {
          if (list & (1 << i)) {
            this.write32(addr, R[i]);
            addr += 4;
          }
        }
        if (W) R[Rn] = end;
      }
    } else if (op === 2) {
      // DB
      const start = (R[Rn] - 4 * count) >>> 0;
      let addr = start;
      if (L) {
        if (W && !(list & (1 << Rn))) R[Rn] = start;
        for (let i = 0; i < 15; i++) {
          if (list & (1 << i)) {
            R[i] = this.read32(addr);
            addr += 4;
          }
        }
        if (list & 0x8000) this.bxWritePC(this.read32(addr));
      } else {
        for (let i = 0; i < 15; i++) {
          if (list & (1 << i)) {
            this.write32(addr, R[i]);
            addr += 4;
          }
        }
        if (W) R[Rn] = start;
      }
    } else {
      this.undefinedInstruction(pc, hw1, hw2);
      return;
    }
    this.cyc += count;
  }

  private loadStoreDual(hw1: number, hw2: number, pc: number) {
    const R = this.registers;
    const op1 = (hw1 >>> 7) & 3;
    const op2 = (hw1 >>> 4) & 3;
    const Rn = hw1 & 0xf;
    const Rt = hw2 >>> 12;
    const Rd = (hw2 >>> 8) & 0xf;
    if (op1 === 0 && op2 === 0) {
      if (Rt === 15 && (hw2 & 0x3f) === 0) {
        // TT/TTT/TTA/TTAT: everything runs Secure with the SAU off, so every address reads back
        // as Secure (S), readable and writable.
        R[Rd] = (1 << 22) | (1 << 19) | (1 << 18);
        return;
      }
      // STREX
      const addr = (R[Rn] + ((hw2 & 0xff) << 2)) >>> 0;
      if (this.exclusive) {
        this.write32(addr, R[Rt]);
        R[Rd] = 0;
      } else {
        R[Rd] = 1;
      }
      this.exclusive = false;
      this.cyc++;
      return;
    }
    if (op1 === 0 && op2 === 1) {
      // LDREX
      R[Rt] = this.read32(R[Rn] + ((hw2 & 0xff) << 2));
      this.exclusive = true;
      this.cyc++;
      return;
    }
    if ((op1 & 2) || (op2 & 2)) {
      // LDRD / STRD (immediate)
      const P = (hw1 & 0x100) !== 0;
      const U = (hw1 & 0x80) !== 0;
      const W = (hw1 & 0x20) !== 0;
      const L = (hw1 & 0x10) !== 0;
      const imm = (hw2 & 0xff) << 2;
      const base = Rn === 15 ? (pc + 4) & ~3 : R[Rn];
      const offset = (U ? base + imm : base - imm) >>> 0;
      const addr = P ? offset : base;
      if (L) {
        const lo = this.read32(addr);
        const hi = this.read32(addr + 4);
        if (W) R[Rn] = offset;
        R[Rt] = lo;
        R[Rd] = hi;
      } else {
        if (W) R[Rn] = offset;
        this.write32(addr, R[Rt]);
        this.write32(addr + 4, R[Rd]);
      }
      this.cyc += 2;
      return;
    }
    const op3 = (hw2 >>> 4) & 0xf;
    const Rm = hw2 & 0xf;
    if (op1 === 1 && op2 === 1) {
      switch (op3) {
        case 0: // TBB
        case 1: {
          // TBH
          const base = Rn === 15 ? pc + 4 : R[Rn];
          const off = op3 ? this.read16(base + (R[Rm] << 1)) : this.read8(base + R[Rm]);
          this.branch(pc + 4 + 2 * off);
          this.cyc++;
          return;
        }
        case 4:
          R[Rt] = this.read8(R[Rn]);
          this.exclusive = true;
          return;
        case 5:
          R[Rt] = this.read16(R[Rn]);
          this.exclusive = true;
          return;
        case 8:
          R[Rt] = this.read8(R[Rn]);
          return;
        case 9:
          R[Rt] = this.read16(R[Rn]);
          return;
        case 10:
          R[Rt] = this.read32(R[Rn]);
          return;
        case 12:
          R[Rt] = this.read8(R[Rn]);
          this.exclusive = true;
          return;
        case 13:
          R[Rt] = this.read16(R[Rn]);
          this.exclusive = true;
          return;
        case 14:
          R[Rt] = this.read32(R[Rn]);
          this.exclusive = true;
          return;
      }
    } else if (op1 === 1 && op2 === 0) {
      // Rd field is Rm for STREXB/H, STLEX*: status register is hw2[3:0]
      switch (op3) {
        case 4:
        case 5:
        case 12:
        case 13:
        case 14: {
          const addr = R[Rn];
          if (this.exclusive) {
            if (op3 === 4 || op3 === 12) this.write8(addr, R[Rt]);
            else if (op3 === 5 || op3 === 13) this.write16(addr, R[Rt]);
            else this.write32(addr, R[Rt]);
            R[Rm] = 0;
          } else {
            R[Rm] = 1;
          }
          this.exclusive = false;
          return;
        }
        case 8:
          this.write8(R[Rn], R[Rt]);
          return;
        case 9:
          this.write16(R[Rn], R[Rt]);
          return;
        case 10:
          this.write32(R[Rn], R[Rt]);
          return;
      }
    }
    this.undefinedInstruction(pc, hw1, hw2);
  }

  private dataProcessingShiftedReg(hw1: number, hw2: number, pc: number) {
    const R = this.registers;
    const op = (hw1 >>> 5) & 0xf;
    const S = (hw1 & 0x10) !== 0;
    const Rn = hw1 & 0xf;
    const Rd = (hw2 >>> 8) & 0xf;
    const Rm = hw2 & 0xf;
    const imm5 = ((hw2 >>> 10) & 0x1c) | ((hw2 >>> 6) & 3);
    const type = (hw2 >>> 4) & 3;
    const shifted = this.immShiftC(R[Rm], type, imm5, this.C);
    const carry = this.sc;
    const a = R[Rn];
    let r: number;
    switch (op) {
      case 0: // AND / TST
        r = (a & shifted) >>> 0;
        break;
      case 1:
        r = (a & ~shifted) >>> 0;
        break;
      case 2: // ORR / MOV
        r = Rn === 15 ? shifted : (a | shifted) >>> 0;
        break;
      case 3: // ORN / MVN
        r = Rn === 15 ? ~shifted >>> 0 : (a | ~shifted) >>> 0;
        break;
      case 4: // EOR / TEQ
        r = (a ^ shifted) >>> 0;
        break;
      case 6: {
        // PKHBT / PKHTB
        if (type & 2) R[Rd] = ((a & 0xffff0000) | (shifted & 0xffff)) >>> 0;
        else R[Rd] = ((a & 0xffff) | (shifted & 0xffff0000)) >>> 0;
        return;
      }
      case 8:
        r = this.addc(a, shifted, 0, S);
        if (Rd !== 15 || !S) R[Rd] = r;
        return;
      case 10:
        R[Rd] = this.addc(a, shifted, this.C ? 1 : 0, S);
        return;
      case 11:
        R[Rd] = this.addc(a, ~shifted >>> 0, this.C ? 1 : 0, S);
        return;
      case 13:
        r = this.addc(a, ~shifted >>> 0, 1, S);
        if (Rd !== 15 || !S) R[Rd] = r;
        return;
      case 14:
        R[Rd] = this.addc(shifted, ~a >>> 0, 1, S);
        return;
      default:
        this.undefinedInstruction(pc, hw1, hw2);
        return;
    }
    if (S) {
      this.setNZ(r);
      this.C = carry;
    }
    if (Rd !== 15) R[Rd] = r;
  }

  private modifiedImmediate(hw1: number, hw2: number) {
    const R = this.registers;
    const op = (hw1 >>> 5) & 0xf;
    const S = (hw1 & 0x10) !== 0;
    const Rn = hw1 & 0xf;
    const Rd = (hw2 >>> 8) & 0xf;
    const imm12 = ((hw1 & 0x400) << 1) | ((hw2 >>> 4) & 0x700) | (hw2 & 0xff);
    const imm = this.expandImmC(imm12, this.C);
    const carry = this.sc;
    const a = R[Rn];
    let r: number;
    switch (op) {
      case 0:
        r = (a & imm) >>> 0;
        break;
      case 1:
        r = (a & ~imm) >>> 0;
        break;
      case 2:
        r = Rn === 15 ? imm : (a | imm) >>> 0;
        break;
      case 3:
        r = Rn === 15 ? ~imm >>> 0 : (a | ~imm) >>> 0;
        break;
      case 4:
        r = (a ^ imm) >>> 0;
        break;
      case 8:
        r = this.addc(a, imm, 0, S);
        if (Rd !== 15 || !S) R[Rd] = r;
        return;
      case 10:
        R[Rd] = this.addc(a, imm, this.C ? 1 : 0, S);
        return;
      case 11:
        R[Rd] = this.addc(a, ~imm >>> 0, this.C ? 1 : 0, S);
        return;
      case 13:
        r = this.addc(a, ~imm >>> 0, 1, S);
        if (Rd !== 15 || !S) R[Rd] = r;
        return;
      case 14:
        R[Rd] = this.addc(imm, ~a >>> 0, 1, S);
        return;
      default:
        this.undefinedInstruction(this.registers[15] - 4, hw1, hw2);
        return;
    }
    if (S) {
      this.setNZ(r);
      this.C = carry;
    }
    if (Rd !== 15) R[Rd] = r;
  }

  private plainImmediate(hw1: number, hw2: number, pc: number) {
    const R = this.registers;
    const op = (hw1 >>> 4) & 0x1f;
    const Rn = hw1 & 0xf;
    const Rd = (hw2 >>> 8) & 0xf;
    const imm3 = (hw2 >>> 12) & 7;
    const imm2 = (hw2 >>> 6) & 3;
    const imm12 = ((hw1 & 0x400) << 1) | (imm3 << 8) | (hw2 & 0xff);
    const lsb = (imm3 << 2) | imm2;
    const field = hw2 & 0x1f;
    switch (op) {
      case 0: // ADDW / ADR
        R[Rd] = Rn === 15 ? ((pc + 4) & ~3) + imm12 : R[Rn] + imm12;
        return;
      case 4: // MOVW
        R[Rd] = ((hw1 & 0xf) << 12) | imm12;
        return;
      case 10: // SUBW / ADR
        R[Rd] = Rn === 15 ? ((pc + 4) & ~3) - imm12 : R[Rn] - imm12;
        return;
      case 12: // MOVT
        R[Rd] = ((((hw1 & 0xf) << 12) | imm12) << 16) | (R[Rd] & 0xffff);
        return;
      case 16:
      case 18: {
        // SSAT / SSAT16
        const sh = (hw1 >>> 5) & 1;
        if (sh && lsb === 0) {
          const bits = field + 1;
          const [lo, q1] = signedSat(sext16(R[Rn]), bits);
          const [hi, q2] = signedSat(R[Rn] >> 16, bits);
          R[Rd] = ((hi & 0xffff) << 16) | (lo & 0xffff);
          if (q1 || q2) this.Q = true;
          return;
        }
        const operand = this.shiftC(R[Rn], sh ? 2 : 0, lsb, this.C) | 0;
        const [r, q] = signedSat(operand, field + 1);
        R[Rd] = r;
        if (q) this.Q = true;
        return;
      }
      case 20: {
        // SBFX
        const width = field + 1;
        R[Rd] = ((R[Rn] << (32 - lsb - width)) >> (32 - width)) >>> 0;
        return;
      }
      case 22: {
        // BFI / BFC
        const msb = field;
        if (msb < lsb) return;
        const width = msb - lsb + 1;
        const mask = (width === 32 ? 0xffffffff : ((1 << width) - 1) << lsb) >>> 0;
        const src = Rn === 15 ? 0 : (R[Rn] << lsb) >>> 0;
        R[Rd] = ((R[Rd] & ~mask) | (src & mask)) >>> 0;
        return;
      }
      case 24:
      case 26: {
        // USAT / USAT16
        const sh = (hw1 >>> 5) & 1;
        if (sh && lsb === 0) {
          const [lo, q1] = unsignedSat(sext16(R[Rn]), field);
          const [hi, q2] = unsignedSat(R[Rn] >> 16, field);
          R[Rd] = (hi << 16) | lo;
          if (q1 || q2) this.Q = true;
          return;
        }
        const operand = this.shiftC(R[Rn], sh ? 2 : 0, lsb, this.C) | 0;
        const [r, q] = unsignedSat(operand, field);
        R[Rd] = r;
        if (q) this.Q = true;
        return;
      }
      case 28: {
        // UBFX
        const width = field + 1;
        const v = R[Rn] >>> lsb;
        R[Rd] = width >= 32 ? v : v & ((1 << width) - 1) >>> 0;
        if (width < 32) R[Rd] = (v & (2 ** width - 1)) >>> 0;
        return;
      }
      default:
        this.undefinedInstruction(pc, hw1, hw2);
    }
  }

  private branchesAndMisc(hw1: number, hw2: number, pc: number) {
    const R = this.registers;
    const op1 = (hw2 >>> 12) & 7;
    const op = (hw1 >>> 4) & 0x7f;
    if (op1 & 1) {
      // B (T4) or BL
      const S = (hw1 >>> 10) & 1;
      const J1 = (hw2 >>> 13) & 1;
      const J2 = (hw2 >>> 11) & 1;
      const I1 = ~(J1 ^ S) & 1;
      const I2 = ~(J2 ^ S) & 1;
      let imm = (S << 24) | (I1 << 23) | (I2 << 22) | ((hw1 & 0x3ff) << 12) | ((hw2 & 0x7ff) << 1);
      imm = (imm << 7) >> 7;
      if (op1 & 4) {
        R[14] = (pc + 4) | 1;
        this.blTaken(this, false);
      }
      this.branch(pc + 4 + imm);
      return;
    }
    if (op1 & 4) {
      // BLX (immediate): not in M profile
      this.undefinedInstruction(pc, hw1, hw2);
      return;
    }
    if ((op & 0x38) !== 0x38) {
      // B<cond> (T3)
      const cond = (hw1 >>> 6) & 0xf;
      if (this.checkCondition(cond)) {
        const S = (hw1 >>> 10) & 1;
        const J1 = (hw2 >>> 13) & 1;
        const J2 = (hw2 >>> 11) & 1;
        let imm = (S << 20) | (J2 << 19) | (J1 << 18) | ((hw1 & 0x3f) << 12) | ((hw2 & 0x7ff) << 1);
        imm = (imm << 11) >> 11;
        this.branch(pc + 4 + imm);
      }
      return;
    }
    if (op1 === 2 && op === 0x7f) {
      // UDF.W
      if (this.onBreakpoint?.(this, 0x10000 | ((hw1 & 0xf) << 12) | (hw2 & 0xfff))) return;
      this.undefinedInstruction(pc, hw1, hw2);
      return;
    }
    switch (op) {
      case 0x38:
      case 0x39: // MSR
        this.writeSpecialRegister(hw2 & 0xff, R[hw1 & 0xf], (hw2 >>> 10) & 3);
        return;
      case 0x3a: // hints
        this.hint(hw2 & 0xff);
        return;
      case 0x3b: {
        // CLREX, DSB, DMB, ISB
        if (((hw2 >>> 4) & 0xf) === 2) this.exclusive = false;
        return;
      }
      case 0x3e:
      case 0x3f: // MRS
        R[(hw2 >>> 8) & 0xf] = this.readSpecialRegister(hw2 & 0xff);
        return;
    }
    this.undefinedInstruction(pc, hw1, hw2);
  }

  private loadStoreSingle(hw1: number, hw2: number, pc: number) {
    const R = this.registers;
    const S = (hw1 & 0x100) !== 0;
    const A = (hw1 & 0x80) !== 0;
    const size = (hw1 >>> 5) & 3;
    const L = (hw1 & 0x10) !== 0;
    const Rn = hw1 & 0xf;
    const Rt = hw2 >>> 12;
    if (size === 3 || (!L && S)) {
      this.undefinedInstruction(pc, hw1, hw2);
      return;
    }
    let addr: number;
    if (Rn === 15) {
      if (!L) {
        this.undefinedInstruction(pc, hw1, hw2);
        return;
      }
      const base = (pc + 4) & ~3;
      addr = A ? base + (hw2 & 0xfff) : base - (hw2 & 0xfff);
    } else if (A) {
      addr = R[Rn] + (hw2 & 0xfff);
    } else if (hw2 & 0x800) {
      const imm8 = hw2 & 0xff;
      const P = (hw2 & 0x400) !== 0;
      const U = (hw2 & 0x200) !== 0;
      const W = (hw2 & 0x100) !== 0;
      if (!P && !W) {
        this.undefinedInstruction(pc, hw1, hw2);
        return;
      }
      const offset = (U ? R[Rn] + imm8 : R[Rn] - imm8) >>> 0;
      addr = P ? offset : R[Rn];
      if (W) R[Rn] = offset;
    } else if ((hw2 & 0xfc0) === 0) {
      addr = R[Rn] + ((R[hw2 & 0xf] << ((hw2 >>> 4) & 3)) >>> 0);
    } else {
      this.undefinedInstruction(pc, hw1, hw2);
      return;
    }
    addr >>>= 0;
    this.cyc++;
    if (L) {
      if (Rt === 15) {
        if (size === 2) this.bxWritePC(this.read32(addr));
        return; // PLD / PLI and other memory hints
      }
      if (size === 0) R[Rt] = S ? sext8(this.read8(addr)) : this.read8(addr);
      else if (size === 1) R[Rt] = S ? sext16(this.read16(addr)) : this.read16(addr);
      else R[Rt] = this.read32(addr);
    } else {
      if (size === 0) this.write8(addr, R[Rt]);
      else if (size === 1) this.write16(addr, R[Rt]);
      else this.write32(addr, R[Rt]);
    }
  }

  private dataProcessingReg(hw1: number, hw2: number, pc: number) {
    const R = this.registers;
    const op1 = (hw1 >>> 4) & 0xf;
    const op2 = (hw2 >>> 4) & 0xf;
    const Rn = hw1 & 0xf;
    const Rd = (hw2 >>> 8) & 0xf;
    const Rm = hw2 & 0xf;
    if ((hw2 & 0xf000) !== 0xf000) {
      this.undefinedInstruction(pc, hw1, hw2);
      return;
    }
    if (op2 === 0 && op1 < 8) {
      // LSL / LSR / ASR / ROR (register)
      const r = this.shiftC(R[Rn], op1 >>> 1, R[Rm] & 0xff, this.C);
      R[Rd] = r;
      if (op1 & 1) {
        this.setNZ(r);
        this.C = this.sc;
      }
      return;
    }
    if (op2 & 8 && op1 < 8) {
      // Extend (and add)
      const rotated = ror(R[Rm], (op2 & 3) << 3);
      const add = Rn !== 15;
      const base = add ? R[Rn] : 0;
      switch (op1) {
        case 0:
          R[Rd] = base + sext16(rotated);
          return;
        case 1:
          R[Rd] = base + (rotated & 0xffff);
          return;
        case 2: {
          const lo = (base + sext8(rotated)) & 0xffff;
          const hi = ((base >>> 16) + sext8(rotated >>> 16)) & 0xffff;
          R[Rd] = (hi << 16) | lo;
          return;
        }
        case 3: {
          const lo = (base + (rotated & 0xff)) & 0xffff;
          const hi = ((base >>> 16) + ((rotated >>> 16) & 0xff)) & 0xffff;
          R[Rd] = (hi << 16) | lo;
          return;
        }
        case 4:
          R[Rd] = base + sext8(rotated);
          return;
        case 5:
          R[Rd] = base + (rotated & 0xff);
          return;
      }
    }
    if (op1 & 8 && !(op2 & 8)) {
      this.parallelAddSub(op1 & 7, op2, R[Rn], R[Rm], Rd);
      return;
    }
    if ((op1 & 0xc) === 8 && (op2 & 0xc) === 8) {
      const a = R[Rn];
      const b = R[Rm];
      switch (((op1 & 3) << 2) | (op2 & 3)) {
        case 0: // QADD
          R[Rd] = this.qsat((b | 0) + (a | 0));
          return;
        case 1: // QDADD
          R[Rd] = this.qsat((b | 0) + this.qsat(2 * (a | 0)));
          return;
        case 2: // QSUB
          R[Rd] = this.qsat((b | 0) - (a | 0));
          return;
        case 3: // QDSUB
          R[Rd] = this.qsat((b | 0) - this.qsat(2 * (a | 0)));
          return;
        case 4: // REV
          R[Rd] = ((b << 24) | ((b & 0xff00) << 8) | ((b >>> 8) & 0xff00) | (b >>> 24)) >>> 0;
          return;
        case 5: // REV16
          R[Rd] = (((b & 0x00ff00ff) << 8) | ((b >>> 8) & 0x00ff00ff)) >>> 0;
          return;
        case 6: {
          // RBIT
          let v = b;
          v = ((v >>> 1) & 0x55555555) | ((v & 0x55555555) << 1);
          v = ((v >>> 2) & 0x33333333) | ((v & 0x33333333) << 2);
          v = ((v >>> 4) & 0x0f0f0f0f) | ((v & 0x0f0f0f0f) << 4);
          v = ((v >>> 8) & 0x00ff00ff) | ((v & 0x00ff00ff) << 8);
          R[Rd] = ((v >>> 16) | (v << 16)) >>> 0;
          return;
        }
        case 7: // REVSH
          R[Rd] = (sext8(b) << 8) | ((b >>> 8) & 0xff);
          return;
        case 8: {
          // SEL
          let r = 0;
          for (let i = 0; i < 4; i++) {
            const src = this.GE & (1 << i) ? a : b;
            r |= src & (0xff << (8 * i));
          }
          R[Rd] = r >>> 0;
          return;
        }
        case 12: // CLZ
          R[Rd] = Math.clz32(b);
          return;
      }
    }
    this.undefinedInstruction(pc, hw1, hw2);
  }

  /** Saturates a signed sum to 32 bits, setting Q on saturation. */
  private qsat(x: number) {
    if (x > 0x7fffffff) {
      this.Q = true;
      return 0x7fffffff;
    }
    if (x < -0x80000000) {
      this.Q = true;
      return -0x80000000;
    }
    return x;
  }

  /**
   * Parallel add/subtract. op1: 0 ADD8, 1 ADD16, 2 ASX, 4 SUB8, 5 SUB16, 6 SAX.
   * op2: 0 signed (GE), 1 Q, 2 SH, 4 unsigned (GE), 5 UQ, 6 UH.
   */
  private parallelAddSub(op1: number, op2: number, a: number, b: number, Rd: number) {
    const unsigned = (op2 & 4) !== 0;
    const mode = op2 & 3; // 0 plain, 1 saturating, 2 halving
    if (mode === 3 || op1 === 3 || op1 === 7) {
      this.undefinedInstruction(this.registers[15] - 4, 0, 0);
      return;
    }
    const byteLanes = op1 === 0 || op1 === 4;
    const lanes = byteLanes ? 4 : 2;
    const width = byteLanes ? 8 : 16;
    const mask = (1 << width) - 1;
    const lane = (v: number, i: number) => {
      const x = (v >>> (width * i)) & mask;
      return unsigned ? x : (x << (32 - width)) >> (32 - width);
    };
    let result = 0;
    let ge = 0;
    for (let i = 0; i < lanes; i++) {
      let r: number;
      let add: boolean;
      if (op1 === 2) {
        // ASX: lane0 = a0 - b1, lane1 = a1 + b0
        add = i === 1;
        r = i === 0 ? lane(a, 0) - lane(b, 1) : lane(a, 1) + lane(b, 0);
      } else if (op1 === 6) {
        // SAX: lane0 = a0 + b1, lane1 = a1 - b0
        add = i === 0;
        r = i === 0 ? lane(a, 0) + lane(b, 1) : lane(a, 1) - lane(b, 0);
      } else {
        add = op1 < 4;
        r = add ? lane(a, i) + lane(b, i) : lane(a, i) - lane(b, i);
      }
      if (mode === 0) {
        const set = unsigned ? (add ? r >= 1 << width : r >= 0) : r >= 0;
        if (set) ge |= byteLanes ? 1 << i : 3 << (2 * i);
      } else if (mode === 1) {
        r = unsigned ? unsignedSat(r, width)[0] : signedSat(r, width)[0];
      } else {
        r = r >> 1;
      }
      result |= (r & mask) << (width * i);
    }
    if (mode === 0) this.GE = ge;
    this.registers[Rd] = result >>> 0;
  }

  private multiply(hw1: number, hw2: number, pc: number) {
    const R = this.registers;
    const op1 = (hw1 >>> 4) & 7;
    const op2 = (hw2 >>> 4) & 3;
    const Rn = hw1 & 0xf;
    const Ra = hw2 >>> 12;
    const Rd = (hw2 >>> 8) & 0xf;
    const Rm = hw2 & 0xf;
    const a = R[Rn];
    const b = R[Rm];
    const acc = Ra === 15 ? 0 : R[Ra] | 0;
    switch (op1) {
      case 0:
        if (op2 === 0) R[Rd] = Math.imul(a, b) + (Ra === 15 ? 0 : R[Ra]);
        else if (op2 === 1) R[Rd] = R[Ra] - Math.imul(a, b);
        else break;
        return;
      case 1: {
        // SMLA<x><y> / SMUL<x><y>
        const x = op2 & 2 ? a >> 16 : sext16(a);
        const y = op2 & 1 ? b >> 16 : sext16(b);
        const r = x * y + acc;
        R[Rd] = r;
        if (Ra !== 15 && (r > 0x7fffffff || r < -0x80000000)) this.Q = true;
        return;
      }
      case 2:
      case 4: {
        // SMLAD / SMUAD / SMLSD / SMUSD
        const bb = op2 & 1 ? ror(b, 16) : b;
        const p1 = sext16(a) * sext16(bb);
        const p2 = (a >> 16) * (bb >> 16);
        const r = (op1 === 2 ? p1 + p2 : p1 - p2) + acc;
        R[Rd] = r;
        if (r > 0x7fffffff || r < -0x80000000) this.Q = true;
        return;
      }
      case 3: {
        // SMLAW<y> / SMULW<y>
        const y = op2 & 1 ? b >> 16 : sext16(b);
        const p = Number((BigInt(a | 0) * BigInt(y)) >> BigInt(16));
        const r = p + acc;
        R[Rd] = r;
        if (Ra !== 15 && (r > 0x7fffffff || r < -0x80000000)) this.Q = true;
        return;
      }
      case 5:
      case 6: {
        // SMMLA / SMMUL / SMMLS
        let v = BigInt(a | 0) * BigInt(b | 0);
        const ra = Ra === 15 ? BigInt(0) : BigInt(R[Ra] | 0) << BigInt(32);
        v = op1 === 5 ? ra + v : ra - v;
        if (op2 & 1) v += BigInt(0x80000000);
        R[Rd] = Number(BigInt.asUintN(32, v >> BigInt(32)));
        return;
      }
      case 7: {
        if (op2 !== 0) break;
        let sum = 0;
        for (let i = 0; i < 4; i++) {
          sum += Math.abs(((a >>> (8 * i)) & 0xff) - ((b >>> (8 * i)) & 0xff));
        }
        R[Rd] = sum + (Ra === 15 ? 0 : R[Ra]);
        return;
      }
    }
    this.undefinedInstruction(pc, hw1, hw2);
  }

  private longMultiply(hw1: number, hw2: number, pc: number) {
    const R = this.registers;
    const op1 = (hw1 >>> 4) & 7;
    const op2 = (hw2 >>> 4) & 0xf;
    const Rn = hw1 & 0xf;
    const RdLo = hw2 >>> 12;
    const RdHi = (hw2 >>> 8) & 0xf;
    const Rm = hw2 & 0xf;
    const a = R[Rn];
    const b = R[Rm];
    const addTo64 = (lo: number, hi: number) => {
      const sum = lo + R[RdLo];
      R[RdLo] = sum;
      R[RdHi] = hi + R[RdHi] + (sum > 0xffffffff ? 1 : 0);
    };
    const add64Big = (v: bigint) => {
      const acc = (BigInt(R[RdHi]) << BigInt(32)) | BigInt(R[RdLo]);
      const r = BigInt.asUintN(64, acc + v);
      R[RdLo] = Number(r & BigInt(0xffffffff));
      R[RdHi] = Number(r >> BigInt(32));
    };
    this.cyc++;
    switch (op1) {
      case 0:
        if (op2 !== 0) break;
        R[RdLo] = smul64(a, b);
        R[RdHi] = mulHi;
        return;
      case 1:
        if (op2 !== 15) break;
        R[RdHi] = b === 0 ? 0 : (a | 0) === -0x80000000 && (b | 0) === -1 ? a : Math.trunc((a | 0) / (b | 0));
        this.cyc += 4;
        return;
      case 2:
        if (op2 !== 0) break;
        R[RdLo] = umul64(a, b);
        R[RdHi] = mulHi;
        return;
      case 3:
        if (op2 !== 15) break;
        R[RdHi] = b === 0 ? 0 : Math.floor(a / b);
        this.cyc += 4;
        return;
      case 4:
        if (op2 === 0) {
          const lo = smul64(a, b);
          addTo64(lo, mulHi);
          return;
        }
        if ((op2 & 0xc) === 8) {
          // SMLAL<x><y>
          const x = op2 & 2 ? a >> 16 : sext16(a);
          const y = op2 & 1 ? b >> 16 : sext16(b);
          add64Big(BigInt(x * y));
          return;
        }
        if ((op2 & 0xe) === 0xc) {
          const bb = op2 & 1 ? ror(b, 16) : b;
          add64Big(BigInt(sext16(a) * sext16(bb) + (a >> 16) * (bb >> 16)));
          return;
        }
        break;
      case 5:
        if ((op2 & 0xe) === 0xc) {
          const bb = op2 & 1 ? ror(b, 16) : b;
          add64Big(BigInt(sext16(a) * sext16(bb) - (a >> 16) * (bb >> 16)));
          return;
        }
        break;
      case 6:
        if (op2 === 0) {
          const lo = umul64(a, b);
          addTo64(lo, mulHi);
          return;
        }
        if (op2 === 6) {
          // UMAAL
          const v = BigInt(a) * BigInt(b) + BigInt(R[RdLo]) + BigInt(R[RdHi]);
          R[RdLo] = Number(v & BigInt(0xffffffff));
          R[RdHi] = Number(v >> BigInt(32));
          return;
        }
        break;
    }
    this.undefinedInstruction(pc, hw1, hw2);
  }

  private coprocessor(hw1: number, hw2: number, pc: number) {
    const cp = (hw2 >>> 8) & 0xf;
    const two = (hw1 & 0x1000) !== 0;
    if ((cp & 0xe) === 0xa) {
      // A new FP context starts on the first FP instruction (FPCCR.ASPEN with CONTROL.FPCA clear).
      if (this.FPCCR & 0x80000000 && !this.FPCA) {
        this.FPSCR = this.FPDSCR;
        this.FPCA = true;
      }
      if (executeFP(this, hw1, hw2, pc)) return;
      this.undefinedInstruction(pc, hw1, hw2);
      return;
    }
    const handler = this.coprocessors[cp];
    if (!handler) {
      this.logger.warn(LOG_NAME, `No coprocessor ${cp} at 0x${pc.toString(16)}`);
      this.fault(EXC_USAGEFAULT, UFSR_NOCP, pc);
      return;
    }
    const R = this.registers;
    const op1 = (hw1 >>> 4) & 0x3f;
    const Rt = hw2 >>> 12;
    if ((op1 & 0x3e) === 0x04) {
      const opc1 = (hw2 >>> 4) & 0xf;
      const crm = hw2 & 0xf;
      const Rt2 = hw1 & 0xf;
      if (op1 & 1) {
        const [lo, hi] = handler.mrrc(this, opc1, crm, two);
        R[Rt] = lo;
        R[Rt2] = hi;
      } else {
        handler.mcrr(this, opc1, crm, R[Rt], R[Rt2], two);
      }
      return;
    }
    if ((op1 & 0x30) === 0x20) {
      const crn = hw1 & 0xf;
      const crm = hw2 & 0xf;
      const opc2 = (hw2 >>> 5) & 7;
      if (hw2 & 0x10) {
        const opc1 = (hw1 >>> 5) & 7;
        if (hw1 & 0x10) {
          const v = handler.mrc(this, opc1, crn, crm, opc2, two) >>> 0;
          if (Rt === 15) this.APSR = (this.APSR & 0x0fffffff) | (v & 0xf0000000);
          else R[Rt] = v;
        } else {
          handler.mcr(this, opc1, crn, crm, opc2, R[Rt], two);
        }
      } else {
        handler.cdp(this, (hw1 >>> 4) & 0xf, Rt, crn, crm, opc2, two);
      }
      return;
    }
    this.fault(EXC_USAGEFAULT, UFSR_NOCP, pc);
  }

  // ---- Special registers ----
  override readSpecialRegister(sysm: number): number {
    switch (sysm) {
      case 0:
        return this.APSR;
      case 1:
        return this.APSR | this.IPSR;
      case 2:
        return this.APSR;
      case 3:
        return this.APSR | this.IPSR;
      case 5:
        return this.IPSR;
      case 6:
      case 7:
        return sysm === 7 ? this.IPSR : 0;
      case 8:
        return this.SPmain;
      case 9:
        return this.SPprocess;
      case 10:
        return this.MSPLIM;
      case 11:
        return this.PSPLIM;
      case 16:
        return this.PM ? 1 : 0;
      case 17:
      case 18:
        return this.BASEPRI;
      case 19:
        return this.FAULTMASK ? 1 : 0;
      case 20:
        return this.CONTROL;
      default:
        return 0;
    }
  }

  override writeSpecialRegister(sysm: number, value: number, mask = 2): 0 | undefined {
    value >>>= 0;
    switch (sysm) {
      case 0:
      case 1:
      case 2:
      case 3:
        if (mask & 2) {
          this.N = !!(value & 0x80000000);
          this.Z = !!(value & 0x40000000);
          this.C = !!(value & 0x20000000);
          this.V = !!(value & 0x10000000);
          this.Q = !!(value & 0x08000000);
        }
        if (mask & 1) this.GE = (value >>> 16) & 0xf;
        break;
      case 8:
        this.SPmain = value & ~3;
        break;
      case 9:
        this.SPprocess = value & ~3;
        break;
      case 10:
        this.MSPLIM = value & ~7;
        break;
      case 11:
        this.PSPLIM = value & ~7;
        break;
      case 16:
        this.PM = (value & 1) !== 0;
        this.interruptsUpdated = true;
        break;
      case 17:
        this.BASEPRI = value & 0xf0;
        this.interruptsUpdated = true;
        break;
      case 18: {
        const v = value & 0xf0;
        if (v !== 0 && (v < this.BASEPRI || this.BASEPRI === 0)) this.BASEPRI = v;
        this.interruptsUpdated = true;
        break;
      }
      case 19:
        if (this.executionPriority() > -1) this.FAULTMASK = (value & 1) !== 0;
        this.interruptsUpdated = true;
        break;
      case 20:
        this.nPRIV = (value & 1) !== 0;
        if (!this.handlerMode) this.switchStack((value & 2 ? 1 : 0) as never);
        this.FPCA = (value & 4) !== 0;
        break;
    }
    return 0;
  }

  // ---- Exceptions and NVIC ----
  private groupPriority(pri: number) {
    if (pri < 0) return pri;
    return pri & ((0x1ff << (this.PRIGROUP + 1)) & 0xff);
  }

  exceptionPriority(n: number): number {
    switch (n) {
      case 1:
        return -4;
      case EXC_NMI:
        return -2;
      case EXC_HARDFAULT:
        return -1;
    }
    if (n < 16) return this.shpr[n];
    return this.nvicPriority[n - 16];
  }

  executionPriority() {
    let p = 256;
    for (const n of this.activeStack) {
      const g = this.groupPriority(this.exceptionPriority(n));
      if (g < p) p = g;
    }
    if (this.BASEPRI) {
      const g = this.groupPriority(this.BASEPRI);
      if (g < p) p = g;
    }
    if (this.PM && p > 0) p = 0;
    if (this.FAULTMASK && p > -1) p = -1;
    return p;
  }

  /** The pending exception that would be taken next (0 if none), ignoring masking. */
  highestPending() {
    if (this.pendingNMI) return EXC_NMI;
    let best = 0;
    let bestPri = 0x1000;
    const consider = (n: number) => {
      const g = this.groupPriority(this.exceptionPriority(n));
      if (g < bestPri) {
        bestPri = g;
        best = n;
      }
    };
    if (this.pendingSVCall) consider(EXC_SVCALL);
    if (this.pendingPendSV) consider(EXC_PENDSV);
    if (this.pendingSystick) consider(EXC_SYSTICK);
    for (let w = 0; w < this.nvicPending.length; w++) {
      let p = (this.nvicPending[w] | (this.nvicLevel[w] & ~this.nvicActive[w])) & this.nvicEnabled[w];
      while (p) {
        const bit = 31 - Math.clz32(p & -p);
        consider(16 + 32 * w + bit);
        p &= p - 1;
      }
    }
    return best;
  }

  override get vectPending() {
    return this.highestPending();
  }

  /** True if a pending exception would wake a WFI (priority above the current one, PRIMASK ignored). */
  private hasWakeup() {
    const n = this.highestPending();
    if (!n) return false;
    const pm = this.PM;
    this.PM = false;
    const wake = this.groupPriority(this.exceptionPriority(n)) < this.executionPriority();
    this.PM = pm;
    return wake;
  }

  override checkForInterrupts() {
    this.interruptsUpdated = false;
    const n = this.highestPending();
    if (!n) return false;
    if (this.groupPriority(this.exceptionPriority(n)) >= this.executionPriority()) return false;
    this.clearPending(n);
    this.exceptionEntry(n, this.registers[15]);
    return true;
  }

  private clearPending(n: number) {
    switch (n) {
      case EXC_NMI:
        this.pendingNMI = false;
        break;
      case EXC_SVCALL:
        this.pendingSVCall = false;
        break;
      case EXC_PENDSV:
        this.pendingPendSV = false;
        break;
      case EXC_SYSTICK:
        this.pendingSystick = false;
        break;
      default:
        if (n >= 16) this.nvicPending[(n - 16) >>> 5] &= ~(1 << ((n - 16) & 31));
    }
  }

  override setInterrupt(irq: number, value: boolean) {
    const w = irq >>> 5;
    const bit = 1 << (irq & 31);
    if (value) {
      if (!(this.nvicLevel[w] & bit)) {
        this.nvicLevel[w] |= bit;
        this.nvicPending[w] |= bit;
        this.interruptsUpdated = true;
        if (this.waiting && this.nvicEnabled[w] & bit) this.wake();
      }
    } else {
      this.nvicLevel[w] &= ~bit;
    }
  }

  /** Sets an NVIC line pending from software (ISPR/STIR). */
  pendIrq(irq: number) {
    this.nvicPending[irq >>> 5] |= 1 << (irq & 31);
    this.interruptsUpdated = true;
    if (this.waiting && this.nvicEnabled[irq >>> 5] & (1 << (irq & 31))) this.wake();
  }

  /** Pends a system exception (NMI, PendSV, SysTick) and wakes the core if it sleeps. */
  pendSystemException(n: number) {
    if (n === EXC_NMI) this.pendingNMI = true;
    else if (n === EXC_PENDSV) this.pendingPendSV = true;
    else if (n === EXC_SYSTICK) this.pendingSystick = true;
    this.interruptsUpdated = true;
    if (this.waiting) this.wake();
  }

  private wake() {
    if (this.waitingForEvent) {
      this.waiting = false;
      this.waitingForEvent = false;
    } else if (this.hasWakeup()) {
      this.waiting = false;
    }
  }

  /** Raises a synchronous fault, escalating to HardFault when the handler is disabled or blocked. */
  fault(exc: number, cfsrBits: number, pc: number) {
    this.CFSR |= cfsrBits;
    let n = exc;
    const enableBit = exc === EXC_USAGEFAULT ? 1 << 18 : exc === EXC_BUSFAULT ? 1 << 17 : 1 << 16;
    if (!(this.SHCSR & enableBit) || this.groupPriority(this.exceptionPriority(n)) >= this.executionPriority()) {
      n = EXC_HARDFAULT;
      this.HFSR |= 1 << 30;
    }
    this.onFault?.(this, n, pc, this.CFSR);
    if (n === EXC_HARDFAULT && this.executionPriority() <= -1) {
      this.logger.error(LOG_NAME, `Lockup at 0x${pc.toString(16)} (CFSR=0x${this.CFSR.toString(16)})`);
      this.lockedUp = true;
      this.waiting = true;
      return;
    }
    this.exceptionEntry(n, pc);
  }

  override exceptionEntry(n: number, returnAddress = this.registers[15]) {
    const R = this.registers;
    const fp = this.FPCA;
    const usePSP = !this.handlerMode && (this.SPSEL as number) === 1;
    const sp = usePSP ? this.SPprocess : this.SPmain;
    const size = fp ? 0x68 : 0x20;
    const align = (sp & 4) !== 0;
    const frame = ((sp - size) & ~7) >>> 0;
    this.write32(frame, R[0]);
    this.write32(frame + 4, R[1]);
    this.write32(frame + 8, R[2]);
    this.write32(frame + 12, R[3]);
    this.write32(frame + 16, R[12]);
    this.write32(frame + 20, R[14]);
    this.write32(frame + 24, returnAddress & ~1);
    this.write32(frame + 28, (this.xPSR & ~(1 << 9)) | (align ? 1 << 9 : 0));
    if (fp) {
      for (let i = 0; i < 16; i++) this.write32(frame + 0x20 + 4 * i, this.s[i]);
      this.write32(frame + 0x60, this.FPSCR);
      this.FPSCR = this.FPDSCR & 0x07c00000;
    }
    if (usePSP) this.SPprocess = frame;
    else this.SPmain = frame;
    R[14] = (0xffffffe1 | (fp ? 0 : 0x10) | (this.handlerMode ? 0 : 0x08) | (usePSP ? 0x04 : 0)) >>> 0;
    this.handlerMode = true;
    this.IPSR = n;
    this.switchStack(0 as never);
    this.FPCA = false;
    this.itstate = 0;
    this.itOverride = true;
    this.activeStack.push(n);
    if (n >= 16) this.nvicActive[(n - 16) >>> 5] |= 1 << ((n - 16) & 31);
    this.exclusive = false;
    this.eventRegistered = true;
    const target = this.readUint32(this.VTOR + 4 * n) & ~1;
    R[15] = target;
    this.next = target;
    this.cyc += 11;
    this.interruptsUpdated = true;
  }

  override exceptionReturn(excReturn: number) {
    const R = this.registers;
    const n = this.IPSR;
    const idx = this.activeStack.lastIndexOf(n);
    if (idx >= 0) this.activeStack.splice(idx, 1);
    if (n >= 16) this.nvicActive[(n - 16) >>> 5] &= ~(1 << ((n - 16) & 31));
    if (n === EXC_HARDFAULT || n === EXC_NMI) this.FAULTMASK = false;
    const toThread = (excReturn & 8) !== 0;
    const usePSP = (excReturn & 4) !== 0;
    const fp = (excReturn & 0x10) === 0;
    this.handlerMode = !toThread;
    this.switchStack((usePSP ? 1 : 0) as never);
    const frame = usePSP ? this.SPprocess : this.SPmain;
    R[0] = this.read32(frame);
    R[1] = this.read32(frame + 4);
    R[2] = this.read32(frame + 8);
    R[3] = this.read32(frame + 12);
    R[12] = this.read32(frame + 16);
    R[14] = this.read32(frame + 20);
    const pc = this.read32(frame + 24);
    const psr = this.read32(frame + 28);
    if (fp) {
      for (let i = 0; i < 16; i++) this.s[i] = this.read32(frame + 0x20 + 4 * i);
      this.FPSCR = this.read32(frame + 0x60);
    }
    const newSP = (frame + (fp ? 0x68 : 0x20) + (psr & (1 << 9) ? 4 : 0)) >>> 0;
    if (usePSP) this.SPprocess = newSP;
    else this.SPmain = newSP;
    this.FPCA = fp;
    this.APSR = psr;
    this.IPSR = toThread ? 0 : psr & 0x1ff;
    this.itstate = ((psr >>> 25) & 3) | (((psr >>> 10) & 0x3f) << 2);
    this.itOverride = true;
    this.next = pc & ~1;
    R[15] = this.next;
    this.exclusive = false;
    this.interruptsUpdated = true;
    this.cyc += 10;
    if (toThread && this.SCR & 2 && this.activeStack.length === 0) {
      this.waiting = true;
      this.waitingForEvent = false;
    }
  }

  /** FPSCR.DN (default NaN) mode is set. */
  get defaultNaN() {
    return (this.FPSCR & FPSCR_DN) !== 0;
  }
}
