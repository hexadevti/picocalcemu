import { CortexM33Core, EXC_NMI, EXC_PENDSV, EXC_SYSTICK } from '../cortex-m33-core.js';
import { RPPPB } from './ppb.js';

/*
 * The Cortex-M33 System Control Space (0xe000e000) as seen on the RP2350: NVIC with 64 lines and
 * 8-bit (4 implemented) priorities, the ARMv8-M SCB (SHPR1-3, SHCSR, fault status, CPACR, FP
 * context control), STIR, plus SysTick from the base class. Everything acts on the core that is
 * executing, like the hardware's per-core PPB. MPU/SAU registers are stored but have no effect.
 */

const ICTR = 0x004;
const SYST_FIRST = 0x010;
const SYST_LAST = 0x01c;
const NVIC_ISER = 0x100;
const NVIC_ICER = 0x180;
const NVIC_ISPR = 0x200;
const NVIC_ICPR = 0x280;
const NVIC_IABR = 0x300;
const NVIC_ITNS = 0x380;
const NVIC_IPR0 = 0x400;
const NVIC_IPR_LAST = 0x43c; // 64 lines
const CPUID = 0xd00;
const ICSR = 0xd04;
const VTOR = 0xd08;
const AIRCR = 0xd0c;
const SCR = 0xd10;
const CCR = 0xd14;
const SHPR1 = 0xd18;
const SHPR3 = 0xd20;
const SHCSR = 0xd24;
const CFSR = 0xd28;
const HFSR = 0xd2c;
const DFSR = 0xd30;
const MMFAR = 0xd34;
const BFAR = 0xd38;
const AFSR = 0xd3c;
const ID_FIRST = 0xd40;
const ID_LAST = 0xd7c;
const CPACR = 0xd88;
const NSACR = 0xd8c;
const MPU_TYPE = 0xd90;
const STIR = 0xf00;
const FPCCR = 0xf34;
const FPCAR = 0xf38;
const FPDSCR = 0xf3c;
const MVFR0 = 0xf40;
const MVFR1 = 0xf44;
const MVFR2 = 0xf48;

/** Cortex-M33 r1p0 as on the RP2350. */
const CPUID_M33 = 0x411fd210;
/** ID_PFR0..ID_ISAR5 (0xd40-0xd74), values of a Cortex-M33 with the DSP and FP extensions. */
const ID_REGS: Record<number, number> = {
  0xd40: 0x00000030, // ID_PFR0
  0xd44: 0x00000210, // ID_PFR1
  0xd48: 0x00000000, // ID_DFR0
  0xd4c: 0x00000000, // ID_AFR0
  0xd50: 0x00101f40, // ID_MMFR0
  0xd54: 0x00000000, // ID_MMFR1
  0xd58: 0x01000000, // ID_MMFR2
  0xd5c: 0x00000000, // ID_MMFR3
  0xd60: 0x01101110, // ID_ISAR0
  0xd64: 0x02212000, // ID_ISAR1
  0xd68: 0x20232232, // ID_ISAR2
  0xd6c: 0x01111131, // ID_ISAR3
  0xd70: 0x01310132, // ID_ISAR4
  0xd74: 0x00000000, // ID_ISAR5
};

const NMIPENDSET = 1 << 31;
const PENDSVSET = 1 << 28;
const PENDSVCLR = 1 << 27;
const PENDSTSET = 1 << 26;
const PENDSTCLR = 1 << 25;
const ISRPENDING = 1 << 22;
const RETTOBASE = 1 << 11;

const AIRCR_VECTKEY = 0x05fa;
const AIRCR_SYSRESETREQ = 1 << 2;

/** NVIC priority bits implemented by the RP2350 (the top four). */
const PRIORITY_MASK = 0xf0;

export class RPPPBM33 extends RPPPB {
  /** MPU/SAU and other registers that are only stored. */
  private readonly stored = new Map<number, number>();
  /** Called on AIRCR.SYSRESETREQ. */
  onSysReset: (() => void) | null = null;

  private get m33() {
    return this.rp2040.core as CortexM33Core;
  }

  protected override systickFired() {
    (this.rp2040.core0 as CortexM33Core).pendSystemException(EXC_SYSTICK);
  }

  override readUint32(offset: number): number {
    if (offset >= SYST_FIRST && offset <= SYST_LAST) return super.readUint32(offset);
    const core = this.m33;
    if (offset >= NVIC_IPR0 && offset <= NVIC_IPR_LAST) {
      const base = offset - NVIC_IPR0;
      const p = core.nvicPriority;
      return (p[base] | (p[base + 1] << 8) | (p[base + 2] << 16) | (p[base + 3] << 24)) >>> 0;
    }
    if (offset >= NVIC_ISER && offset < NVIC_IPR0) {
      const word = (offset & 0x7f) >> 2;
      if (word >= core.nvicEnabled.length) return 0;
      switch (offset & ~0x7f) {
        case NVIC_ISER:
        case NVIC_ICER:
          return core.nvicEnabled[word];
        case NVIC_ISPR:
        case NVIC_ICPR:
          return (core.nvicPending[word] | (core.nvicLevel[word] & ~core.nvicActive[word])) >>> 0;
        case NVIC_IABR:
          return core.nvicActive[word];
        case NVIC_ITNS:
          return 0;
      }
    }
    if (offset >= SHPR1 && offset <= SHPR3 + 3) {
      const n = 4 + (offset - SHPR1);
      const p = core.shpr;
      return (p[n] | (p[n + 1] << 8) | (p[n + 2] << 16) | (p[n + 3] << 24)) >>> 0;
    }
    if (offset >= ID_FIRST && offset <= ID_LAST) return ID_REGS[offset] ?? 0;
    switch (offset) {
      case ICTR:
        return core.nvicEnabled.length - 1;
      case CPUID:
        return CPUID_M33;
      case ICSR: {
        const pending = core.vectPending;
        const activeOthers = core.activeStack.filter((n) => n !== core.IPSR).length;
        return (
          ((core.pendingNMI ? NMIPENDSET : 0) |
            (core.pendingPendSV ? PENDSVSET : 0) |
            (core.pendingSystick ? PENDSTSET : 0) |
            (pending >= 16 ? ISRPENDING : 0) |
            ((pending & 0x1ff) << 12) |
            (core.handlerMode && !activeOthers ? RETTOBASE : 0) |
            (core.IPSR & 0x1ff)) >>>
          0
        );
      }
      case VTOR:
        return core.VTOR >>> 0;
      case AIRCR:
        return ((0xfa05 << 16) | (core.PRIGROUP << 8)) >>> 0;
      case SCR:
        return core.SCR;
      case CCR:
        return core.CCR;
      case SHCSR:
        return core.SHCSR;
      case CFSR:
        return core.CFSR >>> 0;
      case HFSR:
        return core.HFSR >>> 0;
      case MMFAR:
        return core.MMFAR >>> 0;
      case BFAR:
        return core.BFAR >>> 0;
      case DFSR:
      case AFSR:
        return 0;
      case CPACR:
        return core.CPACR >>> 0;
      case NSACR:
        return 0xcff; // all coprocessors usable from Non-secure
      case MPU_TYPE:
        return 8 << 8; // 8 regions
      case FPCCR:
        return core.FPCCR >>> 0;
      case FPCAR:
        return core.FPCAR >>> 0;
      case FPDSCR:
        return core.FPDSCR >>> 0;
      case MVFR0:
        return 0x10110021; // single precision, sqrt, divide
      case MVFR1:
        return 0x11000011;
      case MVFR2:
        return 0x00000040;
    }
    return this.stored.get(offset) ?? 0;
  }

  override writeUint32(offset: number, value: number) {
    if (offset >= SYST_FIRST && offset <= SYST_LAST) {
      super.writeUint32(offset, value);
      return;
    }
    const core = this.m33;
    value >>>= 0;
    if (offset >= NVIC_IPR0 && offset <= NVIC_IPR_LAST) {
      const base = offset - NVIC_IPR0;
      for (let i = 0; i < 4; i++) core.nvicPriority[base + i] = (value >>> (8 * i)) & PRIORITY_MASK;
      core.interruptsUpdated = true;
      return;
    }
    if (offset >= NVIC_ISER && offset < NVIC_IPR0) {
      const word = (offset & 0x7f) >> 2;
      if (word >= core.nvicEnabled.length) return;
      switch (offset & ~0x7f) {
        case NVIC_ISER:
          core.nvicEnabled[word] |= value;
          for (let bit = 0; bit < 32; bit++) {
            // a line that is already pending wakes a sleeping core once enabled
            if (value & (1 << bit) && (core.nvicPending[word] | core.nvicLevel[word]) & (1 << bit)) {
              core.pendIrq(32 * word + bit);
            }
          }
          core.interruptsUpdated = true;
          return;
        case NVIC_ICER:
          core.nvicEnabled[word] &= ~value;
          return;
        case NVIC_ISPR:
          for (let bit = 0; bit < 32; bit++) {
            if (value & (1 << bit)) core.pendIrq(32 * word + bit);
          }
          return;
        case NVIC_ICPR:
          core.nvicPending[word] &= ~value;
          return;
      }
      return;
    }
    if (offset >= SHPR1 && offset <= SHPR3 + 3) {
      const n = 4 + (offset - SHPR1);
      for (let i = 0; i < 4; i++) core.shpr[n + i] = (value >>> (8 * i)) & PRIORITY_MASK;
      core.interruptsUpdated = true;
      return;
    }
    switch (offset) {
      case ICSR:
        if (value & NMIPENDSET) core.pendSystemException(EXC_NMI);
        if (value & PENDSVSET) core.pendSystemException(EXC_PENDSV);
        if (value & PENDSVCLR) core.pendingPendSV = false;
        if (value & PENDSTSET) core.pendSystemException(EXC_SYSTICK);
        if (value & PENDSTCLR) core.pendingSystick = false;
        return;
      case VTOR:
        core.VTOR = value & ~0x7f;
        return;
      case AIRCR:
        if (value >>> 16 !== AIRCR_VECTKEY) return;
        core.PRIGROUP = (value >>> 8) & 7;
        core.interruptsUpdated = true;
        if (value & AIRCR_SYSRESETREQ) this.onSysReset?.();
        return;
      case SCR:
        core.SCR = value & 0x1e;
        return;
      case CCR:
        core.CCR = (value & 0x71a) | 0x201;
        return;
      case SHCSR:
        core.SHCSR = value & 0x003f0dbf;
        core.interruptsUpdated = true;
        return;
      case CFSR:
        core.CFSR &= ~value;
        return;
      case HFSR:
        core.HFSR &= ~value;
        return;
      case MMFAR:
        core.MMFAR = value;
        return;
      case BFAR:
        core.BFAR = value;
        return;
      case CPACR:
        core.CPACR = value;
        return;
      case STIR:
        core.pendIrq(value & 0x1ff);
        return;
      case FPCCR:
        core.FPCCR = value;
        return;
      case FPCAR:
        core.FPCAR = value & ~7;
        return;
      case FPDSCR:
        core.FPDSCR = value & 0x07c00000;
        return;
    }
    this.stored.set(offset, value);
  }

  override reset() {
    super.reset();
    this.stored?.clear();
  }
}
