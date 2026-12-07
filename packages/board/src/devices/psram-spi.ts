/**
 * 8 MB SPI PSRAM (APS6404 / ESP-PSRAM64H style) wired to PIO1 on the PicoCalc mainboard
 * (CS=GP20, SCK=GP21, MOSI=GP2, MISO=GP3).
 *
 * Bit-banging every SPI clock through the emulated PIO would cost ~100 PIO cycles per byte, so the
 * device is attached as a high-level hook on the state machine running the rp2040-psram
 * `spi_psram` program. That program's FIFO protocol is:
 *   byte 0: number of bits to write, byte 1: number of bits to read, then the write bytes;
 *   the state machine then pushes the read bytes (8-bit autopush) into the RX FIFO.
 * Writes arrive as 8-bit FIFO writes (replicated across lanes), so the byte is in bits 31..24 with
 * left shifting.
 */
import type { PIOStateMachineHLE, StateMachine } from '@picocalc/rp-core';

export const PSRAM_SIZE = 8 * 1024 * 1024;

/** Read ID answer: MF ID 0x0D, KGD 0x5D (good die), then the EID bytes. */
const PSRAM_ID = [0x0d, 0x5d, 0x52, 0xd2, 0x6c, 0x3e, 0x26, 0x08];

export class PsramSpi implements PIOStateMachineHLE {
  readonly memory: Uint8Array;

  private header: number[] = [];
  private outBytes: number[] = [];
  private outRemaining = -1;
  private inRemaining = 0;
  private pendingRx: number[] = [];

  /** Total SPI transactions handled (for diagnostics). */
  transactions = 0;
  /** Enable QPI mode command (0x35) seen: the PicoCalc board never uses it, but we track it. */
  qpi = false;

  constructor(size = PSRAM_SIZE) {
    this.memory = new Uint8Array(size);
  }

  reset() {
    this.header = [];
    this.outBytes = [];
    this.outRemaining = -1;
    this.inRemaining = 0;
    this.pendingRx = [];
    this.wordStage = 0;
    this.wordOut = [];
  }

  // ---- pico-386's PIO protocol: whole 32-bit words (autopull at 32) --------------------------
  // write units - 1, read units, then the command/address word and the data words, MSB first on
  // the wire. A unit is a bit (SPI) or a nibble (quad); either way the write side is whole words.
  private wordStage = 0;
  private wordWrite = 0;
  private wordRead = 0;
  private wordOut: number[] = [];

  private feedWord(word: number, quad: boolean) {
    word >>>= 0;
    if (this.wordStage === 0) {
      this.wordWrite = ((word + 1) * (quad ? 4 : 1)) / 32;
      this.wordStage = 1;
      return;
    }
    if (this.wordStage === 1) {
      this.wordRead = Math.ceil((word * (quad ? 4 : 1)) / 32);
      this.wordStage = 2;
      this.wordOut = [];
      return;
    }
    this.wordOut.push(word);
    if (this.wordOut.length < this.wordWrite) return;
    this.wordStage = 0;
    this.transactions++;
    const [head, ...data] = this.wordOut;
    const cmd = head >>> 24;
    const size = this.memory.length;
    const addr = head & 0xffffff;
    if (cmd === 0x02 || cmd === 0x38) {
      let a = addr;
      for (const w of data) {
        this.memory[a++ % size] = w >>> 24;
        this.memory[a++ % size] = (w >>> 16) & 0xff;
        this.memory[a++ % size] = (w >>> 8) & 0xff;
        this.memory[a++ % size] = w & 0xff;
      }
    } else if (cmd === 0x03 || cmd === 0x0b || cmd === 0xeb) {
      let a = addr;
      for (let i = 0; i < this.wordRead; i++) {
        const m = this.memory;
        this.pendingRx.push(((m[a % size] << 24) | (m[(a + 1) % size] << 16) | (m[(a + 2) % size] << 8) | m[(a + 3) % size]) >>> 0);
        a += 4;
      }
    } else {
      for (let i = 0; i < this.wordRead; i++) this.pendingRx.push(0);
    }
  }

  // ---- bit-banged SPI over GPIO (the reset and ID read before a PIO program takes the pins) ----
  private bbEdges = 0;
  private bbBytes: number[] = [];
  private bbIn = 0;

  /** CS went low (true) or high (false): a new transaction either way. */
  gpioSelect(selected: boolean) {
    if (!selected && this.bbBytes.length === 1) {
      if (this.bbBytes[0] === 0x35) this.qpi = true;
      if (this.bbBytes[0] === 0xf5 || this.bbBytes[0] === 0x99) this.qpi = false;
    }
    this.bbEdges = 0;
    this.bbBytes = [];
    this.bbIn = 0;
  }

  /**
   * SCK rose with CS low: latches MOSI, and returns the MISO level for this clock. The firmware
   * samples MISO right after the rising edge; the read ID's data starts after 4 bytes (command
   * and 3 address bytes).
   */
  gpioClockRise(mosi: boolean) {
    const n = this.bbEdges++;
    this.bbIn = ((this.bbIn << 1) | (mosi ? 1 : 0)) & 0xff;
    if ((n & 7) === 7) this.bbBytes.push(this.bbIn);
    if (n < 32 || this.bbBytes[0] !== 0x9f) return false;
    const k = n - 32;
    const byte = PSRAM_ID[(k >> 3) % PSRAM_ID.length];
    return ((byte >> (7 - (k & 7))) & 1) === 1;
  }

  onTxWrite(sm: StateMachine) {
    // PULL_THRESH 0 means 32: pico-386's word protocol; rp2040-psram pulls a byte at a time
    if (((sm.shiftCtrl >>> 25) & 0x1f) === 0) {
      const quad = ((sm.pinCtrl >>> 20) & 0x3f) >= 4;
      while (!sm.txFIFO.empty) this.feedWord(sm.hlePullTx(), quad);
      this.flushRx(sm);
      return;
    }
    while (!sm.txFIFO.empty) {
      const word = sm.hlePullTx();
      // OUT shift direction: left (MSB first) in rp2040-psram; right shift would put it in bits 7..0.
      const shiftRight = (sm.shiftCtrl & (1 << 19)) !== 0;
      const byte = shiftRight ? word & 0xff : (word >>> 24) & 0xff;
      this.feed(byte);
    }
    this.flushRx(sm);
  }

  onRxRead(sm: StateMachine) {
    this.flushRx(sm);
  }

  private flushRx(sm: StateMachine) {
    while (this.pendingRx.length && sm.hlePushRx(this.pendingRx[0])) {
      this.pendingRx.shift();
    }
  }

  private feed(byte: number) {
    if (this.outRemaining < 0) {
      this.header.push(byte);
      if (this.header.length === 2) {
        const [outBits, inBits] = this.header;
        this.header = [];
        this.outRemaining = Math.ceil(outBits / 8);
        this.inRemaining = Math.ceil(inBits / 8);
        this.outBytes = [];
        if (this.outRemaining === 0) {
          this.finish();
        }
      }
      return;
    }
    this.outBytes.push(byte);
    if (--this.outRemaining === 0) {
      this.finish();
    }
  }

  private finish() {
    this.transactions++;
    const out = this.outBytes;
    const nIn = this.inRemaining;
    this.outRemaining = -1;
    this.inRemaining = 0;
    const cmd = out[0];
    const addr = (((out[1] << 16) | (out[2] << 8) | out[3]) >>> 0) % this.memory.length;
    const rx: number[] = [];
    switch (cmd) {
      case 0x02: // write
      case 0x38: // quad write (treated as SPI)
        for (let i = 4; i < out.length; i++) {
          this.memory[(addr + i - 4) % this.memory.length] = out[i];
        }
        break;
      case 0x03: // read
        for (let i = 0; i < nIn; i++) rx.push(this.memory[(addr + i) % this.memory.length]);
        break;
      case 0x0b: // fast read: 8 dummy clocks were sent as the 5th byte
      case 0xeb:
        for (let i = 0; i < nIn; i++) rx.push(this.memory[(addr + i) % this.memory.length]);
        break;
      case 0x9f: {
        // read ID: 3 address bytes ignored, then MF ID 0x0D, KGD 0x5D, EID...
        for (let i = 0; i < nIn; i++) rx.push(PSRAM_ID[i % PSRAM_ID.length]);
        break;
      }
      case 0x35:
        this.qpi = true;
        break;
      case 0xf5:
        this.qpi = false;
        break;
      default: // 0x66 reset-enable, 0x99 reset, 0xc0 wrap toggle...
        for (let i = 0; i < nIn; i++) rx.push(0);
        break;
    }
    this.pendingRx.push(...rx);
  }
}
