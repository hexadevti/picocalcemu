import { describe, expect, it } from 'vitest';
import { MockClock } from '../clock/mock-clock.js';
import { RP2040 } from '../rp2040.js';

const SYST_CSR = 0xe000e010;
const SYST_RVR = 0xe000e014;
const SYST_CVR = 0xe000e018;

// MockClock.advance() hands tick() an absolute time, so these tick() by deltas (in ns).
describe('RPPPB: SysTick', () => {
  /** The FreeRTOS port's vPortSetupTimerInterrupt(): stop, clear, set a 1 ms reload, start. */
  function startSysTick(rp2040: RP2040, reload: number) {
    rp2040.writeUint32(SYST_CSR, 0);
    rp2040.writeUint32(SYST_CVR, 0);
    rp2040.writeUint32(SYST_RVR, reload);
    rp2040.writeUint32(SYST_CSR, 7);
  }

  it('does not fire at once when enabled with the counter at 0', () => {
    const clock = new MockClock();
    const rp2040 = new RP2040(clock);
    startSysTick(rp2040, 125_000 - 1); // 1 ms at 125 MHz
    clock.tick(1_000);
    expect(rp2040.core.pendingSystick).toBe(false);
    clock.tick(500_000);
    expect(rp2040.core.pendingSystick).toBe(false);
    clock.tick(600_000);
    expect(rp2040.core.pendingSystick).toBe(true);
  });

  it('reloads from RVR when CVR is written while running', () => {
    const clock = new MockClock();
    const rp2040 = new RP2040(clock);
    startSysTick(rp2040, 125_000 - 1);
    clock.tick(900_000);
    rp2040.writeUint32(SYST_CVR, 0);
    clock.tick(500_000);
    expect(rp2040.core.pendingSystick).toBe(false);
    expect(rp2040.readUint32(SYST_CVR)).toBeGreaterThan(0);
    clock.tick(600_000);
    expect(rp2040.core.pendingSystick).toBe(true);
  });

  it('reads CVR as 0 after a clear while stopped', () => {
    const rp2040 = new RP2040(new MockClock());
    rp2040.writeUint32(SYST_RVR, 1000);
    rp2040.writeUint32(SYST_CVR, 0);
    expect(rp2040.readUint32(SYST_CVR)).toBe(0);
  });
});
