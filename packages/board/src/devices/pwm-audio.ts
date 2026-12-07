/**
 * PicoCalc audio: GP26 (left) and GP27 (right) are PWM slice 5 channels A/B, low-pass filtered
 * into the amplifier. Each output sample is the duty cycle of both channels averaged over the
 * sample period in simulated time (a box filter, like the RC filter): the firmware rewrites CC at
 * its own rate (22050 Hz for pico-386), and point-sampling that at 48 kHz would hold each value for
 * an uneven 2 or 3 samples, a timing jitter that turns tones harsh.
 */
import type { RP2040 } from '@picocalc/rp-core';

export const AUDIO_SAMPLE_RATE = 48000;

export class PwmAudio {
  /** Interleaved stereo samples in -1..1, filled until drained by the host. */
  private buffer: Float32Array;
  private writePos = 0;
  private dcL = 0;
  private dcR = 0;
  /** Duty levels in force since `lastNanos`, and their integrals since `startNanos`. */
  private curL = 0;
  private curR = 0;
  private accL = 0;
  private accR = 0;
  private lastNanos = 0;
  private startNanos = 0;
  /** Biquad low-pass state (per channel: x1, x2, y1, y2) standing in for the board's analog filter. */
  private lpL = [0, 0, 0, 0];
  private lpR = [0, 0, 0, 0];
  private readonly lp: number[];
  enabled = true;

  constructor(
    private readonly mcu: RP2040,
    private readonly slice = 5,
    readonly sampleRate = AUDIO_SAMPLE_RATE,
    capacity = 16384,
  ) {
    this.buffer = new Float32Array(capacity * 2);
    this.lp = lowPass(LOW_PASS_HZ, sampleRate);
    const periodNanos = 1e9 / sampleRate;
    const alarm = mcu.clock.createAlarm(() => {
      this.sample();
      alarm.schedule(periodNanos);
    });
    alarm.schedule(periodNanos);
    this.startNanos = this.lastNanos = mcu.clock.nanos;
    mcu.pwm.ccListener = (slice) => {
      if (slice !== this.slice || !this.enabled) return;
      this.integrate(this.mcu.clock.nanos);
      this.levels();
    };
  }

  /** Adds the levels in force since the last change up to `now`. */
  private integrate(now: number) {
    const dt = now - this.lastNanos;
    if (dt > 0) {
      this.accL += this.curL * dt;
      this.accR += this.curR * dt;
      this.lastNanos = now;
    }
  }

  /** Reads the current duty levels of both channels into curL/curR. */
  private levels() {
    const ch = this.mcu.pwm.channels[this.slice];
    if ((ch.csr & 1) === 0) {
      this.curL = this.curR = 0;
      return;
    }
    this.curL = this.level(ch.cc & 0xffff, ch.top, 26);
    this.curR = this.level(ch.cc >>> 16, ch.top, 27);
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
    const now = this.mcu.clock.nanos;
    if (!this.enabled) {
      this.startNanos = this.lastNanos = now;
      this.accL = this.accR = 0;
      return;
    }
    this.integrate(now);
    const span = now - this.startNanos;
    let l: number;
    let r: number;
    if (span > 0) {
      l = this.accL / span;
      r = this.accR / span;
    } else {
      this.levels();
      l = this.curL;
      r = this.curR;
    }
    this.accL = this.accR = 0;
    this.startNanos = this.lastNanos = now;
    // Picks up enable, TOP and pin function changes that do not go through CC.
    this.levels();
    // Remove the DC offset like the coupling capacitor on the amplifier input does.
    this.dcL += (l - this.dcL) * 0.001;
    this.dcR += (r - this.dcR) * 0.001;
    if (this.writePos + 2 > this.buffer.length) {
      return; // host is not draining: drop
    }
    this.buffer[this.writePos++] = clamp(this.filter(this.lpL, (l - this.dcL) * 2));
    this.buffer[this.writePos++] = clamp(this.filter(this.lpR, (r - this.dcR) * 2));
  }

  private filter(z: number[], x: number) {
    const [b0, b1, b2, a1, a2] = this.lp;
    const y = b0 * x + b1 * z[0] + b2 * z[1] - a1 * z[2] - a2 * z[3];
    z[1] = z[0];
    z[0] = x;
    z[3] = z[2];
    z[2] = y;
    return y;
  }

  /** Returns and clears the accumulated interleaved stereo samples. */
  drain(): Float32Array {
    const out = this.buffer.slice(0, this.writePos);
    this.writePos = 0;
    return out;
  }
}

/**
 * The PWM pins reach the amplifier through an RC filter, and the speakers roll off the top end. A
 * firmware that rewrites the duty at 22050 Hz leaves stair-step images from 11 to 22 kHz, which
 * that filtering hides on the device but headphones on a PC would play.
 */
const LOW_PASS_HZ = 9000;

/** Butterworth low-pass biquad coefficients [b0, b1, b2, a1, a2] (RBJ cookbook). */
function lowPass(hz: number, rate: number) {
  const w = (2 * Math.PI * hz) / rate;
  const alpha = Math.sin(w) / (2 * Math.SQRT1_2);
  const cos = Math.cos(w);
  const a0 = 1 + alpha;
  const b1 = (1 - cos) / a0;
  return [b1 / 2, b1, b1 / 2, (-2 * cos) / a0, (1 - alpha) / a0];
}

function clamp(v: number) {
  return v > 1 ? 1 : v < -1 ? -1 : v;
}
