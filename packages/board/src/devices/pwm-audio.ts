/**
 * PicoCalc audio: GP26 (left) and GP27 (right) are PWM slice 5 channels A/B, low-pass filtered
 * into the amplifier. We sample the duty cycle of both channels at a fixed rate in simulated time,
 * which is what the RC filter effectively does.
 */
import type { RP2040 } from '@picocalc/rp-core';

export const AUDIO_SAMPLE_RATE = 48000;

export class PwmAudio {
  /** Interleaved stereo samples in -1..1, filled until drained by the host. */
  private buffer: Float32Array;
  private writePos = 0;
  private dcL = 0;
  private dcR = 0;
  enabled = true;

  constructor(
    private readonly mcu: RP2040,
    private readonly slice = 5,
    readonly sampleRate = AUDIO_SAMPLE_RATE,
    capacity = 16384,
  ) {
    this.buffer = new Float32Array(capacity * 2);
    const periodNanos = 1e9 / sampleRate;
    const alarm = mcu.clock.createAlarm(() => {
      this.sample();
      alarm.schedule(periodNanos);
    });
    alarm.schedule(periodNanos);
  }

  private level(channelValue: number, top: number, pin: number) {
    const gpio = this.mcu.gpio[pin];
    // Only count the channel when the pin is muxed to PWM (function 4)
    if (gpio.functionSelect !== 4) {
      return 0;
    }
    return Math.min(1, channelValue / (top + 1));
  }

  private sample() {
    if (!this.enabled) {
      return;
    }
    const ch = this.mcu.pwm.channels[this.slice];
    const top = ch.top;
    const enabled = (ch.csr & 1) !== 0;
    let l = 0;
    let r = 0;
    if (enabled) {
      l = this.level(ch.cc & 0xffff, top, 26);
      r = this.level(ch.cc >>> 16, top, 27);
    }
    // Remove the DC offset like the coupling capacitor on the amplifier input does.
    this.dcL += (l - this.dcL) * 0.001;
    this.dcR += (r - this.dcR) * 0.001;
    if (this.writePos + 2 > this.buffer.length) {
      return; // host is not draining: drop
    }
    this.buffer[this.writePos++] = clamp((l - this.dcL) * 2);
    this.buffer[this.writePos++] = clamp((r - this.dcR) * 2);
  }

  /** Returns and clears the accumulated interleaved stereo samples. */
  drain(): Float32Array {
    const out = this.buffer.slice(0, this.writePos);
    this.writePos = 0;
    return out;
  }
}

function clamp(v: number) {
  return v > 1 ? 1 : v < -1 ? -1 : v;
}
