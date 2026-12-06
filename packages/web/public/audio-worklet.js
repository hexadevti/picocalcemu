// Plays interleaved stereo Float32 chunks posted from the main thread, with a small jitter buffer.
class PicoCalcAudio extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = 48000; // 0.5 s stereo frames
    this.buf = new Float32Array(this.size * 2);
    this.read = 0;
    this.write = 0;
    this.count = 0;
    this.port.onmessage = (e) => {
      const s = e.data;
      const frames = s.length >> 1;
      // Drop the oldest audio if the emulator runs ahead (keeps latency bounded).
      const max = 9600; // 200 ms
      for (let i = 0; i < frames; i++) {
        this.buf[this.write * 2] = s[i * 2];
        this.buf[this.write * 2 + 1] = s[i * 2 + 1];
        this.write = (this.write + 1) % this.size;
        if (this.count < this.size) this.count++;
        else this.read = (this.read + 1) % this.size;
      }
      while (this.count > max) {
        this.read = (this.read + 1) % this.size;
        this.count--;
      }
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    const l = out[0];
    const r = out[1] || out[0];
    for (let i = 0; i < l.length; i++) {
      if (this.count > 0) {
        l[i] = this.buf[this.read * 2];
        r[i] = this.buf[this.read * 2 + 1];
        this.read = (this.read + 1) % this.size;
        this.count--;
      } else {
        l[i] = 0;
        r[i] = 0;
      }
    }
    return true;
  }
}

registerProcessor('picocalc-audio', PicoCalcAudio);
