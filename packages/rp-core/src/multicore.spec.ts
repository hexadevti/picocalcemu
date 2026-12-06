import { describe, expect, it } from 'vitest';
import { bootromB1 } from './bootrom.js';
import { RP2040 } from './rp2040.js';
import { ConsoleLogger, LogLevel } from './utils/logging.js';

const SIO = 0xd0000000;
const FIFO_ST = SIO + 0x50;
const FIFO_WR = SIO + 0x54;
const FIFO_RD = SIO + 0x58;
const ENTRY = 0x20001000;

function setup() {
  const rp = new RP2040();
  rp.logger = new ConsoleLogger(LogLevel.Error);
  rp.loadBootrom(bootromB1);
  rp.chipReset();
  // Core 1 entry: read CPUID, push it + 41 into the FIFO, then sleep.
  const code = [
    0x4803, // ldr r0, [pc, #12]   -> SIO base
    0x6801, // ldr r1, [r0, #0]    CPUID
    0x3129, // adds r1, #41
    0x6541, // str r1, [r0, #84]   FIFO_WR
    0xbf40, // sev
    0xbf20, // wfe
    0xe7fd, // b wfe
    0x46c0, // nop (align)
  ];
  code.forEach((op, i) => rp.writeUint16(ENTRY + i * 2, op));
  rp.writeUint32(ENTRY + 16, SIO);
  return rp;
}

/** Runs core 1 (the ROM wait loop or the launched code) for a while. */
function runCore1(rp: RP2040, instructions = 2000) {
  rp.selectCore(1);
  for (let i = 0; i < instructions && !rp.core1.waiting; i++) rp.core1.executeInstruction();
  rp.selectCore(0);
}

describe('dual core', () => {
  it('launches core 1 through the boot ROM handshake', () => {
    const rp = setup();
    runCore1(rp);
    expect(rp.core1.waiting).toBe(true); // parked in the ROM, waiting for a launch
    const seq = [0, 0, 1, 0x10000000 /* vtor */, 0x20040800 /* sp */, ENTRY | 1];
    for (let i = 0; i < seq.length; ) {
      if (!seq[i]) {
        while (rp.readUint32(FIFO_ST) & 1) rp.readUint32(FIFO_RD); // drain
        rp.core1.signalEvent();
      }
      rp.writeUint32(FIFO_WR, seq[i]);
      rp.core1.signalEvent();
      runCore1(rp);
      expect(rp.readUint32(FIFO_ST) & 1).toBe(1);
      const echo = rp.readUint32(FIFO_RD);
      i = echo === seq[i] ? i + 1 : 0;
    }
    runCore1(rp);
    expect(rp.readUint32(FIFO_RD)).toBe(42); // CPUID 1 + 41
    expect(rp.core1.VTOR).toBe(0x10000000);
    expect(rp.core0.VTOR).toBe(0);
  });

  it('keeps divider state per core and resets core 1 through the PSM', () => {
    const rp = setup();
    rp.writeUint32(SIO + 0x60, 100); // core 0: UDIVIDEND
    rp.selectCore(1);
    rp.writeUint32(SIO + 0x60, 7);
    rp.selectCore(0);
    expect(rp.readUint32(SIO + 0x60)).toBe(100);
    expect(rp.readUint32(SIO)).toBe(0);

    rp.writeUint32(FIFO_WR, 5);
    rp.writeUint32(0x40010004, 1 << 16); // PSM FRCE_OFF.PROC1
    expect(rp.core1Off).toBe(true);
    rp.writeUint32(0x40010004, 0);
    expect(rp.readUint32(FIFO_ST) & 1).toBe(0); // FIFOs drained by the reset
    runCore1(rp);
    expect(rp.core1.waiting).toBe(true);
  });
});
