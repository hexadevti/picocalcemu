import type { Regs } from '../regs.js';
import type { Gdma } from './gdma.js';

const TX_CONF = 0x24;
const RX_CONF = 0x20;
const TX_START = 1 << 2;
const UPDATE = 1 << 8;
/** Write-trigger bits: RESET, FIFO_RESET, UPDATE. */
const TRIGGERS = (1 << 0) | (1 << 1) | UPDATE;
const STATE = 0x6c;

/**
 * An I2S controller's TX path fed by the AHB GDMA. Once TX_START is set it plays one descriptor
 * per frame time (16-bit stereo frames at `sampleRate`), which paces drivers that keep a
 * descriptor ring going, and hands the PCM to `onSamples`. Only the TX data path is modelled: the
 * clock tree is not, so the rate is the one the firmware is known to use.
 */
export class I2s {
  /** Interleaved stereo 16-bit frames as they leave the DMA. */
  onSamples: (pcm: Int16Array) => void = () => {};
  private running = false;
  private gen = 0;

  constructor(
    readonly r: Regs,
    private readonly dma: Gdma,
    private readonly peri: number,
    private readonly cpuHz: number,
    private readonly after: (cycles: number, fn: () => void) => void,
    public sampleRate = 44100,
  ) {
    r.set(STATE, 1); // TX idle
    r.onWrite(RX_CONF, (v) => r.set(RX_CONF, v & ~TRIGGERS));
    r.onWrite(TX_CONF, (v) => {
      r.set(TX_CONF, v & ~TRIGGERS);
      const start = (v & TX_START) !== 0;
      if (start && !this.running) {
        this.running = true;
        r.set(STATE, 0);
        this.tick(++this.gen);
      } else if (!start && this.running) {
        this.running = false;
        this.gen++;
        r.set(STATE, 1);
      }
    });
    // Write-1-to-clear interrupt registers read back 0.
    r.onWrite(0x18, (v) => {
      r.set(0xc, r.get(0xc) & ~v);
      r.set(0x18, 0);
    });
  }

  private tick(gen: number) {
    if (gen !== this.gen) return;
    const buf = this.dma.txPullOne(this.peri);
    // No running DMA yet: poll again in a millisecond's time.
    let frames = Math.floor(this.sampleRate / 1000);
    if (buf && buf.length >= 4) {
      frames = buf.length >> 2;
      this.onSamples(new Int16Array(buf.buffer, buf.byteOffset, frames * 2));
    }
    this.after(Math.max(1, Math.round((frames * this.cpuHz) / this.sampleRate)), () => this.tick(gen));
  }
}
