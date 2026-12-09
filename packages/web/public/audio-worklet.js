// Plays interleaved stereo Float32 chunks posted from the main thread through a jitter buffer.
// The emulator delivers audio in bursts (one chunk per worker tick, irregularly spaced), so playback
// waits until TARGET frames are queued, then holds the queue near TARGET by playing up to 0.5%
// faster or slower (linear interpolation) instead of skipping. When the queue runs dry it fades
// out and re-primes rather than dropping to zero mid-wave, which would click.
const SIZE = 48000; // 1 s of stereo frames
const TARGET = 5760; // 120 ms: 70 was on the edge with the browser's scheduling hitches
const MAX = 14400; // 300 ms: beyond this the emulator ran far ahead; skip back to TARGET
const MAX_SKEW = 0.005;

class PicoCalcAudio extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(SIZE * 2);
    this.read = 0;
    this.write = 0;
    this.count = 0; // frames queued from `read`
    this.frac = 0; // position between frame `read` and the next
    this.playing = false;
    this.lastL = 0;
    this.lastR = 0;
    this.drops = 0; // times the queue ran dry this second
    this.skips = 0; // times it overflowed and frames were thrown away
    this.qSum = 0;
    this.blocks = 0;
    const onSamples = (e) => {
      const s = e.data;
      if (s.port) {
        // The worker's samples come straight down this channel (see main.ts startAudio).
        s.port.onmessage = onSamples;
        return;
      }
      const frames = s.length >> 1;
      for (let i = 0; i < frames; i++) {
        this.buf[this.write * 2] = s[i * 2];
        this.buf[this.write * 2 + 1] = s[i * 2 + 1];
        this.write = (this.write + 1) % SIZE;
        if (this.count < SIZE) this.count++;
        else this.read = (this.read + 1) % SIZE;
      }
      if (this.count > MAX) {
        this.read = (this.read + this.count - TARGET) % SIZE;
        this.count = TARGET;
        this.skips++;
      }
    };
    this.port.onmessage = onSamples;
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    const l = out[0];
    const r = out[1] || out[0];
    if (!this.playing && this.count >= TARGET) this.playing = true;
    const skew = (this.count - TARGET) / TARGET;
    const step = 1 + Math.max(-MAX_SKEW, Math.min(MAX_SKEW, skew * MAX_SKEW));
    const buf = this.buf;
    for (let i = 0; i < l.length; i++) {
      if (this.playing && this.count >= 2) {
        const a = this.read * 2;
        const b = ((this.read + 1) % SIZE) * 2;
        const f = this.frac;
        this.lastL = buf[a] + (buf[b] - buf[a]) * f;
        this.lastR = buf[a + 1] + (buf[b + 1] - buf[a + 1]) * f;
        this.frac += step;
        while (this.frac >= 1) {
          this.frac -= 1;
          this.read = (this.read + 1) % SIZE;
          this.count--;
        }
      } else {
        if (this.playing) this.drops++;
        // Ran dry: fade the last level out (~5 ms) and wait for TARGET frames again.
        this.playing = false;
        this.lastL *= 0.995;
        this.lastR *= 0.995;
      }
      l[i] = this.lastL;
      r[i] = this.lastR;
    }
    this.qSum += this.count;
    if (++this.blocks === 375) {
      // Once a second (375 blocks of 128 frames at 48 kHz): health for the stats line.
      this.port.postMessage({ drops: this.drops, skips: this.skips, queueMs: this.qSum / this.blocks / 48 });
      this.drops = this.skips = this.qSum = this.blocks = 0;
    }
    return true;
  }
}

registerProcessor('picocalc-audio', PicoCalcAudio);
