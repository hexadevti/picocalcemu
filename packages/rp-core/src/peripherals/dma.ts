import { IRQ } from '../irq.js';
import { RP2040 } from '../rp2040.js';
import { BasePeripheral, Peripheral } from './peripheral.js';

export enum DREQChannel {
  DREQ_PIO0_TX0,
  DREQ_PIO0_TX1,
  DREQ_PIO0_TX2,
  DREQ_PIO0_TX3,
  DREQ_PIO0_RX0,
  DREQ_PIO0_RX1,
  DREQ_PIO0_RX2,
  DREQ_PIO0_RX3,
  DREQ_PIO1_TX0,
  DREQ_PIO1_TX1,
  DREQ_PIO1_TX2,
  DREQ_PIO1_TX3,
  DREQ_PIO1_RX0,
  DREQ_PIO1_RX1,
  DREQ_PIO1_RX2,
  DREQ_PIO1_RX3,
  DREQ_SPI0_TX,
  DREQ_SPI0_RX,
  DREQ_SPI1_TX,
  DREQ_SPI1_RX,
  DREQ_UART0_TX,
  DREQ_UART0_RX,
  DREQ_UART1_TX,
  DREQ_UART1_RX,
  DREQ_PWM_WRAP0,
  DREQ_PWM_WRAP1,
  DREQ_PWM_WRAP2,
  DREQ_PWM_WRAP3,
  DREQ_PWM_WRAP4,
  DREQ_PWM_WRAP5,
  DREQ_PWM_WRAP6,
  DREQ_PWM_WRAP7,
  DREQ_I2C0_TX,
  DREQ_I2C0_RX,
  DREQ_I2C1_TX,
  DREQ_I2C1_RX,
  DREQ_ADC,
  DREQ_XIP_STREAM,
  DREQ_XIP_SSITX,
  DREQ_XIP_SSIRX,
  // RP2350 only (internal numbering; RP2350 TREQ_SEL values are translated, see RP2350_TREQ)
  DREQ_PIO2_TX0,
  DREQ_PIO2_TX1,
  DREQ_PIO2_TX2,
  DREQ_PIO2_TX3,
  DREQ_PIO2_RX0,
  DREQ_PIO2_RX1,
  DREQ_PIO2_RX2,
  DREQ_PIO2_RX3,
  DREQ_PWM_WRAP8,
  DREQ_PWM_WRAP9,
  DREQ_PWM_WRAP10,
  DREQ_PWM_WRAP11,
  DREQ_MAX,
}

/** RP2350 TREQ_SEL value -> internal DREQChannel (DREQ_MAX: never asserted). */
const RP2350_TREQ: number[] = (() => {
  const D = DREQChannel;
  const t = new Array<number>(64).fill(D.DREQ_MAX);
  for (let i = 0; i < 16; i++) t[i] = i; // PIO0/PIO1 TX0-3, RX0-3: same as RP2040
  for (let i = 0; i < 8; i++) t[16 + i] = D.DREQ_PIO2_TX0 + i;
  for (let i = 0; i < 8; i++) t[24 + i] = D.DREQ_SPI0_TX + i; // SPI0/1, UART0/1
  for (let i = 0; i < 8; i++) t[32 + i] = D.DREQ_PWM_WRAP0 + i;
  for (let i = 0; i < 4; i++) t[40 + i] = D.DREQ_PWM_WRAP8 + i;
  for (let i = 0; i < 4; i++) t[44 + i] = D.DREQ_I2C0_TX + i;
  t[48] = D.DREQ_ADC;
  t[49] = D.DREQ_XIP_STREAM;
  for (let i = 0x3b; i <= 0x3f; i++) t[i] = i; // pacing timers, permanent
  return t;
})();

enum TREQ {
  Timer0 = 0x3b,
  Timer1 = 0x3c,
  Timer2 = 0x3d,
  Timer3 = 0x3e,
  Permanent = 0x3f,
}

// Per-channel registers
const CHn_READ_ADDR = 0x000; // DMA Channel n Read Address pointer
const CHn_WRITE_ADDR = 0x004; // DMA Channel n Write Address pointer
const CHn_TRANS_COUNT = 0x008; // DMA Channel n Transfer Count
/** Longest a core polling a busy channel sleeps before polling again (see RP2040.idlePoll). */
const DMA_POLL_PARK_NANOS = 20_000;
/** Most transfers one channel performs per alarm while its DREQ stays asserted. */
const DMA_BURST = 64;
const CHn_CTRL_TRIG = 0x00c; // DMA Channel n Control and Status
const CHn_AL1_CTRL = 0x010; // Alias for channel n CTRL register
const CHn_AL1_READ_ADDR = 0x014; // Alias for channel n READ_ADDR register
const CHn_AL1_WRITE_ADDR = 0x018; // Alias for channel n WRITE_ADDR register
const CHn_AL1_TRANS_COUNT_TRIG = 0x01c; // Alias for channel n TRANS_COUNT register
const CHn_AL2_CTRL = 0x020; // Alias for channel n CTRL register
const CHn_AL2_TRANS_COUNT = 0x024; // Alias for channel n TRANS_COUNT register
const CHn_AL2_READ_ADDR = 0x028; // Alias for channel n READ_ADDR register
const CHn_AL2_WRITE_ADDR_TRIG = 0x02c; // Alias for channel n WRITE_ADDR register
const CHn_AL3_CTRL = 0x030; // Alias for channel n CTRL register
const CHn_AL3_WRITE_ADDR = 0x034; // Alias for channel n WRITE_ADDR register
const CHn_AL3_TRANS_COUNT = 0x038; // Alias for channel n TRANS_COUNT register
const CHn_AL3_READ_ADDR_TRIG = 0x03c; // Alias for channel n READ_ADDR register
const CHn_DBG_CTDREQ = 0x800;
const CHn_DBG_TCR = 0x804;
const CHANNEL_REGISTERS_MASK = 0x83f;

// General DMA registers
const INTR = 0x400; // Interrupt Status (raw)
const INTE0 = 0x404; // Interrupt Enables for IRQ 0
const INTF0 = 0x408; // Force Interrupts
const INTS0 = 0x40c; // Interrupt Status for IRQ 0
const INTE1 = 0x414; // Interrupt Enables for IRQ 1
const INTF1 = 0x418; // Force Interrupts for IRQ 1
const INTS1 = 0x41c; // Interrupt Status (masked) for IRQ 1
const TIMER0 = 0x420; // Pacing (X/Y) Fractional Timer
const TIMER1 = 0x424; // Pacing (X/Y) Fractional Timer
const TIMER2 = 0x428; // Pacing (X/Y) Fractional Timer
const TIMER3 = 0x42c; // Pacing (X/Y) Fractional Timer
const MULTI_CHAN_TRIGGER = 0x430; // Trigger one or more channels simultaneously
const SNIFF_CTRL = 0x434; // Sniffer Control
const SNIFF_DATA = 0x438; // Data accumulator for sniff hardware
const FIFO_LEVELS = 0x440; // Debug RAF, WAF, TDF levels
const CHAN_ABORT = 0x444; // Abort an in-progress transfer sequence on one or more channels
const N_CHANNELS = 0x448;

// CHn_CTRL_TRIG bits common to both chips
const READ_ERROR = 1 << 30;
const WRITE_ERROR = 1 << 29;
const TREQ_SEL_MASK = 0x3f;
const CHAIN_TO_MASK = 0xf;
const RING_SIZE_MASK = 0xf;
const DATA_SIZE_MASK = 0x3;
const DATA_SIZE_SHIFT = 2;
const EN = 1 << 0;
const CHn_CTRL_TRIG_WC_MASK = READ_ERROR | WRITE_ERROR;

/** CHn_CTRL_TRIG field positions, which moved on RP2350 (INCR_*_REV were added). */
interface CtrlLayout {
  incrRead: number;
  incrReadRev: number;
  incrWrite: number;
  incrWriteRev: number;
  ringSizeShift: number;
  ringSel: number;
  chainToShift: number;
  treqShift: number;
  irqQuiet: number;
  bswap: number;
  busy: number;
  writeMask: number;
}
const CTRL_RP2040: CtrlLayout = {
  incrRead: 1 << 4,
  incrReadRev: 0,
  incrWrite: 1 << 5,
  incrWriteRev: 0,
  ringSizeShift: 6,
  ringSel: 1 << 10,
  chainToShift: 11,
  treqShift: 15,
  irqQuiet: 1 << 21,
  bswap: 1 << 22,
  busy: 1 << 24,
  writeMask: 0xffffff,
};
const CTRL_RP2350: CtrlLayout = {
  incrRead: 1 << 4,
  incrReadRev: 1 << 5,
  incrWrite: 1 << 6,
  incrWriteRev: 1 << 7,
  ringSizeShift: 8,
  ringSel: 1 << 12,
  chainToShift: 13,
  treqShift: 17,
  irqQuiet: 1 << 23,
  bswap: 1 << 24,
  busy: 1 << 26,
  writeMask: 0x3ffffff,
};

export class RPDMAChannel {
  private ctrl = 0;
  private readAddr = 0;
  private writeAddr = 0;
  private transCount = 0;
  private dreqCounter = 0;
  private transCountReload = 0;
  private treqValue = 0;
  private dataSize = 1;
  private chainTo = 0;
  private ringMask = 0;
  private transferFn: () => void = () => 0;
  /** Inside transferFn: a pump (pumpOne) from the peripheral it writes would repeat the transfer. */
  private transferring = false;
  private transferAlarm;
  /** RP2350 TRANS_COUNT.MODE: 0 normal, 1 trigger self, 0xf endless. */
  private countMode = 0;
  private readonly L: CtrlLayout;

  constructor(
    readonly dma: RPDMA,
    readonly rp2040: RP2040,
    readonly index: number,
  ) {
    this.L = dma.rp2350 ? CTRL_RP2350 : CTRL_RP2040;
    this.transferAlarm = rp2040.clock.createAlarm(this.transfer);
    this.reset();
  }

  start() {
    const busy = this.L.busy;
    if (!(this.ctrl & EN) || this.ctrl & busy) {
      return;
    }
    this.ctrl |= busy;
    this.dma.listenersChanged();
    this.transCount = this.transCountReload;
    if (this.transCount) {
      this.scheduleTransfer();
    }
  }

  get treq() {
    return this.treqValue;
  }

  get active() {
    return this.ctrl & EN && this.ctrl & this.L.busy;
  }

  transfer8 = () => {
    const { rp2040 } = this;
    rp2040.writeUint8(this.writeAddr, rp2040.readUint8(this.readAddr));
  };

  transfer16 = () => {
    const { rp2040 } = this;
    rp2040.writeUint16(this.writeAddr, rp2040.readUint16(this.readAddr));
  };

  transferSwap16 = () => {
    const { rp2040 } = this;
    const input = rp2040.readUint16(this.readAddr);
    rp2040.writeUint16(this.writeAddr, ((input & 0xff) << 8) | (input >> 8));
  };

  transfer32 = () => {
    const { rp2040 } = this;
    rp2040.writeUint32(this.writeAddr, rp2040.readUint32(this.readAddr));
  };

  transferSwap32 = () => {
    const { rp2040 } = this;
    const input = rp2040.readUint32(this.readAddr);
    rp2040.writeUint32(
      this.writeAddr,
      ((input & 0x000000ff) << 24) |
        ((input & 0x0000ff00) << 8) |
        ((input & 0x00ff0000) >> 8) |
        ((input >> 24) & 0xff),
    );
  };

  /**
   * Alarm callback. While the channel's DREQ stays asserted the next transfer would be due at the
   * same instant anyway, so up to DMA_BURST of them run here back to back instead of re-arming the
   * alarm for each one.
   */
  transfer = () => {
    const { dma } = this;
    for (let burst = DMA_BURST; ; ) {
      if (!(this.ctrl & this.L.busy) || !this.transferOne()) return;
      if (--burst === 0 || !(dma.dreq[this.treqValue] || this.treqValue === TREQ.Permanent)) break;
    }
    this.scheduleTransfer();
  };

  /** Performs one transfer; true while the channel has more to do. */
  private transferOne(): boolean {
    const { ctrl, dataSize, ringMask, treqValue, L } = this;
    // PWM wrap DREQs are pulses (one per counter wrap), not level requests: each grants one transfer.
    if (
      (treqValue >= DREQChannel.DREQ_PWM_WRAP0 && treqValue <= DREQChannel.DREQ_PWM_WRAP7) ||
      (treqValue >= DREQChannel.DREQ_PWM_WRAP8 && treqValue <= DREQChannel.DREQ_PWM_WRAP11)
    ) {
      this.dma.clearDREQ(treqValue);
    }
    // The write may start a peripheral burst that pumps this channel (RPDMA.pump): not before its
    // addresses and count have moved on.
    this.transferring = true;
    this.transferFn();
    this.transferring = false;
    if (ctrl & L.incrRead) {
      const step = ctrl & L.incrReadRev ? -dataSize : dataSize;
      if (ringMask && !(ctrl & L.ringSel)) {
        this.readAddr = (this.readAddr & ~ringMask) | ((this.readAddr + step) & ringMask);
      } else {
        this.readAddr = (this.readAddr + step) >>> 0;
      }
    }
    if (ctrl & L.incrWrite) {
      const step = ctrl & L.incrWriteRev ? -dataSize : dataSize;
      if (ringMask && ctrl & L.ringSel) {
        this.writeAddr = (this.writeAddr & ~ringMask) | ((this.writeAddr + step) & ringMask);
      } else {
        this.writeAddr = (this.writeAddr + step) >>> 0;
      }
    }
    if (this.countMode !== 0xf) this.transCount--;
    if (this.transCount > 0) {
      return true;
    } else {
      this.ctrl &= ~L.busy;
      // A DREQ edge during the last transfer may have re-armed the alarm: nothing is left to do.
      this.transferAlarm.cancel();
      this.dma.listenersChanged();
      this.wakePollers();
      if (this.countMode === 1) {
        // TRIGGER_SELF: the channel restarts itself as if its trigger were written
        this.start();
      }
      if (!(this.ctrl & L.irqQuiet)) {
        this.dma.intRaw |= 1 << this.index;
        this.dma.checkInterrupts();
      }
      if (this.chainTo !== this.index) {
        this.dma.channels[this.chainTo]?.start();
      }
      return false;
    }
  }

  /** Transfers left before the channel stops (Infinity in endless mode, 0 while idle). */
  get remaining() {
    if (!(this.ctrl & this.L.busy)) return 0;
    return this.countMode === 0xf ? Infinity : this.transCount;
  }

  /** One transfer on behalf of the peripheral that paces this channel (RPDMA.pump); false if idle. */
  pumpOne(): boolean {
    if (!(this.ctrl & this.L.busy) || this.transferring) return false;
    this.transferOne();
    return true;
  }

  scheduleTransfer() {
    if (this.dma.dreq[this.treqValue] || this.treqValue === TREQ.Permanent) {
      this.transferAlarm.schedule(0);
    } else {
      const delay = this.dma.getTimer(this.treqValue);
      if (delay) {
        this.transferAlarm.schedule(delay * 1000);
      }
    }
  }

  /** A core parked polling this channel's BUSY flag (RP2040.idlePoll) must see it change. */
  private wakePollers() {
    this.rp2040.wakeIdle(0);
    this.rp2040.wakeIdle(1);
  }

  abort() {
    this.ctrl &= ~this.L.busy;
    this.dma.listenersChanged();
    this.wakePollers();
    this.transferAlarm.cancel();
  }

  readUint32(offset: number) {
    switch (offset) {
      case CHn_READ_ADDR:
      case CHn_AL1_READ_ADDR:
      case CHn_AL2_READ_ADDR:
      case CHn_AL3_READ_ADDR_TRIG:
        return this.readAddr;

      case CHn_WRITE_ADDR:
      case CHn_AL1_WRITE_ADDR:
      case CHn_AL2_WRITE_ADDR_TRIG:
      case CHn_AL3_WRITE_ADDR:
        return this.writeAddr;

      case CHn_TRANS_COUNT:
      case CHn_AL1_TRANS_COUNT_TRIG:
      case CHn_AL2_TRANS_COUNT:
      case CHn_AL3_TRANS_COUNT:
        return (this.transCount | (this.countMode << 28)) >>> 0;

      case CHn_CTRL_TRIG:
      case CHn_AL1_CTRL:
      case CHn_AL2_CTRL:
      case CHn_AL3_CTRL:
        // Polling BUSY (dma_channel_wait_for_finish_blocking): parks until the channel finishes.
        if (this.ctrl & this.L.busy) this.rp2040.idlePoll(DMA_POLL_PARK_NANOS);
        return this.ctrl;

      case CHn_DBG_CTDREQ:
        return this.dreqCounter;

      case CHn_DBG_TCR:
        return this.transCountReload;
    }

    return 0;
  }

  writeUint32(offset: number, value: number) {
    switch (offset) {
      case CHn_READ_ADDR:
      case CHn_AL1_READ_ADDR:
      case CHn_AL2_READ_ADDR:
      case CHn_AL3_READ_ADDR_TRIG:
        this.readAddr = value;
        break;

      case CHn_WRITE_ADDR:
      case CHn_AL1_WRITE_ADDR:
      case CHn_AL2_WRITE_ADDR_TRIG:
      case CHn_AL3_WRITE_ADDR:
        this.writeAddr = value;
        break;

      case CHn_TRANS_COUNT:
      case CHn_AL1_TRANS_COUNT_TRIG:
      case CHn_AL2_TRANS_COUNT:
      case CHn_AL3_TRANS_COUNT:
        if (this.dma.rp2350) {
          this.countMode = value >>> 28;
          this.transCountReload = value & 0x0fffffff;
        } else {
          this.transCountReload = value;
        }
        break;

      case CHn_CTRL_TRIG:
      case CHn_AL1_CTRL:
      case CHn_AL2_CTRL:
      case CHn_AL3_CTRL: {
        const { L } = this;
        this.ctrl = (this.ctrl & ~L.writeMask) | (value & L.writeMask);
        this.ctrl &= ~(value & CHn_CTRL_TRIG_WC_MASK); // Handle write-clear (WC) bits
        const treq = (this.ctrl >>> L.treqShift) & TREQ_SEL_MASK;
        this.treqValue = this.dma.rp2350 ? RP2350_TREQ[treq] : treq;
        this.chainTo = (this.ctrl >>> L.chainToShift) & CHAIN_TO_MASK;
        this.dma.listenersChanged();
        const ringSize = (this.ctrl >>> L.ringSizeShift) & RING_SIZE_MASK;
        this.ringMask = ringSize ? (1 << ringSize) - 1 : 0;
        switch ((this.ctrl >> DATA_SIZE_SHIFT) & DATA_SIZE_MASK) {
          case 1:
            this.dataSize = 2;
            this.transferFn = this.ctrl & L.bswap ? this.transferSwap16 : this.transfer16;
            break;
          case 2:
            this.dataSize = 4;
            this.transferFn = this.ctrl & L.bswap ? this.transferSwap32 : this.transfer32;
            break;
          case 0:
          default:
            this.transferFn = this.transfer8;
            this.dataSize = 1;
        }
        if (this.ctrl & EN && this.ctrl & L.busy) {
          this.scheduleTransfer();
        }
        if (!(this.ctrl & EN)) {
          this.transferAlarm.cancel();
        }
        break;
      }

      case CHn_DBG_CTDREQ:
        this.dreqCounter = 0;
        break;
    }

    if (
      offset === CHn_AL3_READ_ADDR_TRIG ||
      offset === CHn_AL2_WRITE_ADDR_TRIG ||
      offset === CHn_AL1_TRANS_COUNT_TRIG ||
      offset === CHn_CTRL_TRIG
    ) {
      if (value) {
        this.start();
      } else if (this.ctrl & this.L.irqQuiet) {
        // Null trigger interrupts
        this.dma.intRaw |= 1 << this.index;
        this.dma.checkInterrupts();
      }
    }
  }

  reset() {
    this.countMode = 0;
    this.writeUint32(CHn_CTRL_TRIG, this.index << this.L.chainToShift);
  }
}

export class RPDMA extends BasePeripheral implements Peripheral {
  readonly channels: RPDMAChannel[] = [];

  intRaw = 0;
  /** Enable and force masks per interrupt output (2 on RP2040, 4 on RP2350). */
  private intEnable: number[];
  private intForce: number[];
  private timers = [0, 0, 0, 0];
  /** Offset of TIMER0; the registers after it moved by 0x20 on RP2350. */
  private readonly timerBase: number;
  private readonly channelRegsSize: number;

  readonly dreq: boolean[] = Array(DREQChannel.DREQ_MAX);

  constructor(
    rp2040: RP2040,
    name: string,
    readonly rp2350 = false,
    /** Interrupt lines (RP2040 numbering, remapped by the chip). */
    private readonly irqs: number[] = [IRQ.DMA_IRQ0, IRQ.DMA_IRQ1],
  ) {
    super(rp2040, name);
    const count = rp2350 ? 16 : 12;
    for (let i = 0; i < count; i++) this.channels.push(new RPDMAChannel(this, rp2040, i));
    this.channelRegsSize = count * 0x40;
    this.timerBase = rp2350 ? 0x440 : TIMER0;
    this.intEnable = irqs.map(() => 0);
    this.intForce = irqs.map(() => 0);
  }

  get intStatus0() {
    return this.intStatusOf(0);
  }

  get intStatus1() {
    return this.intStatusOf(1);
  }

  intStatusOf(irq: number) {
    return (this.intRaw & this.intEnable[irq]) | this.intForce[irq];
  }

  /** Maps RP2350 offsets past the per-IRQ registers onto the RP2040 ones. */
  private general(offset: number) {
    if (this.rp2350 && offset >= this.timerBase && offset < 0x4c0) {
      return offset - 0x20;
    }
    return offset;
  }

  readUint32(offset: number) {
    if ((offset & 0x7ff) < this.channelRegsSize) {
      const channelIndex = (offset & 0x7ff) >> 6;
      return this.channels[channelIndex].readUint32(offset & CHANNEL_REGISTERS_MASK);
    }
    if (offset >= INTE0 && offset < this.timerBase) {
      const irq = (offset - INTE0) >> 4;
      if (irq < this.irqs.length) {
        switch ((offset - INTE0) & 0xf) {
          case 0:
            return this.intEnable[irq];
          case 4:
            return this.intForce[irq];
          case 8:
            return this.intStatusOf(irq);
        }
      }
      return 0;
    }
    switch (this.general(offset)) {
      case TIMER0:
      case TIMER1:
      case TIMER2:
      case TIMER3:
        return this.timers[(this.general(offset) - TIMER0) >> 2];
      case INTR:
        return this.intRaw;
      case N_CHANNELS:
        return this.channels.length;
    }
    return super.readUint32(offset);
  }

  writeUint32(offset: number, value: number) {
    if ((offset & 0x7ff) < this.channelRegsSize) {
      const channelIndex = (offset & 0x7ff) >> 6;
      this.channels[channelIndex].writeUint32(offset & CHANNEL_REGISTERS_MASK, value);
      return;
    }
    if (offset >= INTE0 && offset < this.timerBase) {
      const irq = (offset - INTE0) >> 4;
      if (irq < this.irqs.length) {
        const mask = (1 << this.channels.length) - 1;
        switch ((offset - INTE0) & 0xf) {
          case 0:
            this.intEnable[irq] = value & mask;
            break;
          case 4:
            this.intForce[irq] = value & mask;
            break;
          case 8:
            this.intRaw &= ~this.rawWriteValue;
            break;
        }
        this.checkInterrupts();
      }
      return;
    }
    const general = this.general(offset);
    switch (general) {
      case TIMER0:
      case TIMER1:
      case TIMER2:
      case TIMER3:
        this.timers[(general - TIMER0) >> 2] = value;
        return;
      case INTR:
        this.intRaw &= ~this.rawWriteValue;
        this.checkInterrupts();
        return;
      case MULTI_CHAN_TRIGGER:
        for (const chan of this.channels) {
          if (value & (1 << chan.index)) {
            chan.start();
          }
        }
        return;
      case CHAN_ABORT:
        for (const chan of this.channels) {
          if (value & (1 << chan.index)) {
            chan.abort();
          }
        }
        return;
      default:
        super.writeUint32(offset, value);
    }
  }

  setDREQ(dreqChannel: DREQChannel) {
    const { dreq } = this;
    if (!dreq[dreqChannel]) {
      dreq[dreqChannel] = true;
      const listeners = this.listenersOf(dreqChannel);
      for (let i = 0; i < listeners.length; i++) {
        listeners[i].scheduleTransfer();
      }
    }
  }

  /** Active channels by the DREQ that paces them; rebuilt after any channel's CTRL or BUSY changes. */
  private listeners: RPDMAChannel[][] | null = null;
  private static readonly NO_LISTENERS: RPDMAChannel[] = [];

  /** Call whenever a channel's CTRL (EN, TREQ_SEL) or BUSY state changes. */
  listenersChanged() {
    this.listeners = null;
  }

  private listenersOf(dreqChannel: number): RPDMAChannel[] {
    let { listeners } = this;
    if (!listeners) {
      listeners = [];
      for (const channel of this.channels) {
        if (channel.active) (listeners[channel.treq] ??= []).push(channel);
      }
      this.listeners = listeners;
    }
    return listeners[dreqChannel] ?? RPDMA.NO_LISTENERS;
  }

  /** Whether an active channel is paced by the given DREQ (i.e. something is draining that FIFO). */
  isListening(dreqChannel: DREQChannel) {
    return this.listenersOf(dreqChannel).length > 0;
  }

  /**
   * Performs one transfer of the first active channel paced by `dreqChannel` now, for a peripheral
   * that consumes data faster than per-transfer alarms would deliver it (RPSPI's timed burst).
   * False if no channel is paced by it.
   */
  pump(dreqChannel: DREQChannel): boolean {
    const listeners = this.listenersOf(dreqChannel);
    return listeners.length > 0 && listeners[0].pumpOne();
  }

  /** Transfers the first active channel paced by `dreqChannel` has left (0: none, Infinity: endless). */
  pumpable(dreqChannel: DREQChannel): number {
    const listeners = this.listenersOf(dreqChannel);
    return listeners.length > 0 ? listeners[0].remaining : 0;
  }

  clearDREQ(dreqChannel: DREQChannel) {
    this.dreq[dreqChannel] = false;
  }

  /**
   * Returns the number of microseconds for a cycle of the given DMA timer, or 0 if the timer is disabled.
   */
  getTimer(treq: TREQ) {
    let dividend = 0,
      divisor = 1;
    switch (treq) {
      case TREQ.Permanent:
        dividend = 1;
        divisor = 1;
        break;
      case TREQ.Timer0:
      case TREQ.Timer1:
      case TREQ.Timer2:
      case TREQ.Timer3: {
        const timer = this.timers[treq - TREQ.Timer0];
        dividend = timer >>> 16;
        divisor = timer & 0xffff;
        break;
      }
    }
    // The timer fires X/Y of clk_sys cycles (X = bits 31:16, Y = bits 15:0), so one TREQ
    // every Y/X cycles.
    if (divisor === 0 || dividend === 0) {
      return 0;
    }
    return ((divisor / dividend) * 1e6) / this.rp2040.clkSys;
  }

  checkInterrupts() {
    const { irqs } = this;
    for (let i = 0; i < irqs.length; i++) {
      this.rp2040.setInterrupt(irqs[i], !!this.intStatusOf(i));
    }
  }
}
