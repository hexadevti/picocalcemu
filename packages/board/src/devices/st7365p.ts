/**
 * ST7365P / ILI9488-compatible TFT controller, as wired on the PicoCalc v2.0 mainboard
 * (320x320 IPS panel, 4-wire SPI with a D/C pin).
 *
 * The controller holds a 320x480 GRAM; the PicoCalc panel shows the top 320 lines.
 * Pixels are kept as 0xAABBGGRR words so the visible area can be copied straight into an
 * ImageData buffer.
 */

export const LCD_WIDTH = 320;
export const LCD_HEIGHT = 320;
const GRAM_WIDTH = 320;
const GRAM_HEIGHT = 480;

const MADCTL_MY = 0x80;
const MADCTL_MX = 0x40;
const MADCTL_MV = 0x20;
const MADCTL_BGR = 0x08;

export class ST7365P {
  /** GRAM, one 0xAABBGGRR word per pixel (already corrected for BGR order). */
  readonly gram = new Uint32Array(GRAM_WIDTH * GRAM_HEIGHT);

  /** Incremented every time GRAM or a display mode changes; the UI redraws when it moves. */
  frameCounter = 0;

  private cmd = -1;
  private params: number[] = [];

  private colStart = 0;
  private colEnd = GRAM_WIDTH - 1;
  private rowStart = 0;
  private rowEnd = GRAM_HEIGHT - 1;
  private curX = 0;
  private curY = 0;

  madctl = 0;
  /** Bytes per pixel on the interface: 2 (RGB565), 3 (RGB666/888). */
  private bpp = 3;
  private pixelBytes = [0, 0, 0];
  private pixelIndex = 0;

  inverted = false;
  displayOn = false;
  sleeping = true;

  // Vertical scrolling (VSCRDEF / VSCRSADD)
  private tfa = 0;
  private vsa = GRAM_HEIGHT;
  private vsp = 0;
  private scrolling = false;

  // Read-back (RAMRD and the ID registers)
  private readQueue: number[] = [];
  private reading = false;
  private readX = 0;
  private readY = 0;

  reset() {
    this.cmd = -1;
    this.params = [];
    this.colStart = 0;
    this.colEnd = GRAM_WIDTH - 1;
    this.rowStart = 0;
    this.rowEnd = GRAM_HEIGHT - 1;
    this.madctl = 0;
    this.bpp = 3;
    this.pixelIndex = 0;
    this.inverted = false;
    this.displayOn = false;
    this.sleeping = true;
    this.tfa = 0;
    this.vsa = GRAM_HEIGHT;
    this.vsp = 0;
    this.scrolling = false;
    this.readQueue = [];
    this.reading = false;
    this.frameCounter++;
  }

  /** Called when CS goes high: ends any data phase. */
  deselect() {
    this.reading = false;
    this.readQueue = [];
    this.pixelIndex = 0;
  }

  /**
   * One byte clocked on the bus. `dc` is the D/C pin (false = command).
   * Returns the byte the controller drives on MISO at the same time.
   */
  transfer(value: number, dc: boolean): number {
    if (!dc) {
      this.command(value);
      return 0;
    }
    if (this.reading) {
      return this.nextReadByte();
    }
    this.data(value);
    return 0;
  }

  private command(cmd: number) {
    this.cmd = cmd;
    this.params = [];
    this.pixelIndex = 0;
    this.reading = false;
    this.readQueue = [];
    switch (cmd) {
      case 0x01: // SWRESET
        this.reset();
        break;
      case 0x10: // SLPIN
        this.sleeping = true;
        this.frameCounter++;
        break;
      case 0x11: // SLPOUT
        this.sleeping = false;
        this.frameCounter++;
        break;
      case 0x13: // NORON
        this.scrolling = false;
        this.frameCounter++;
        break;
      case 0x20: // INVOFF
        this.inverted = false;
        this.frameCounter++;
        break;
      case 0x21: // INVON
        this.inverted = true;
        this.frameCounter++;
        break;
      case 0x28: // DISPOFF
        this.displayOn = false;
        this.frameCounter++;
        break;
      case 0x29: // DISPON
        this.displayOn = true;
        this.frameCounter++;
        break;
      case 0x2c: // RAMWR
        this.curX = this.colStart;
        this.curY = this.rowStart;
        break;
      case 0x3c: // RAMWRC: continue where the last write stopped
        break;
      case 0x2e: // RAMRD
        this.reading = true;
        this.readX = this.colStart;
        this.readY = this.rowStart;
        this.readQueue = [0]; // dummy byte
        break;
      case 0x04: // RDDID
        this.startRead([0, 0x00, 0x94, 0x88]);
        break;
      case 0x09: // RDDST
        this.startRead([0, this.displayOn ? 0x84 : 0x80, 0x53, 0x04, 0x00]);
        break;
      case 0x0a: // RDDPM
        this.startRead([0, (this.sleeping ? 0 : 0x10) | (this.displayOn ? 0x04 : 0) | 0x88]);
        break;
      case 0x0b: // RDDMADCTL
        this.startRead([0, this.madctl]);
        break;
      case 0x0c: // RDDCOLMOD
        this.startRead([0, this.bpp === 2 ? 0x55 : 0x66]);
        break;
      case 0xd3: // RDID4
        this.startRead([0, 0x00, 0x94, 0x88]);
        break;
      case 0xda:
        this.startRead([0, 0x00]);
        break;
      case 0xdb:
        this.startRead([0, 0x94]);
        break;
      case 0xdc:
        this.startRead([0, 0x88]);
        break;
    }
  }

  private startRead(bytes: number[]) {
    this.reading = true;
    this.readQueue = bytes;
  }

  private nextReadByte(): number {
    if (this.readQueue.length) {
      return this.readQueue.shift()!;
    }
    if (this.cmd !== 0x2e) {
      return 0;
    }
    // RAMRD: each pixel is returned as three bytes, 6 significant bits each.
    const [px, py] = this.mapToGram(this.readX, this.readY);
    const word = this.gram[py * GRAM_WIDTH + px];
    let r = word & 0xff;
    const g = (word >> 8) & 0xff;
    let b = (word >> 16) & 0xff;
    if (!(this.madctl & MADCTL_BGR)) {
      [r, b] = [b, r];
    }
    this.readQueue.push(g & 0xfc, b & 0xfc);
    this.readX++;
    if (this.readX > this.colEnd) {
      this.readX = this.colStart;
      this.readY++;
      if (this.readY > this.rowEnd) {
        this.readY = this.rowStart;
      }
    }
    return r & 0xfc;
  }

  private data(value: number) {
    switch (this.cmd) {
      case 0x2c:
      case 0x3c:
        this.pixelData(value);
        return;
    }
    this.params.push(value);
    const p = this.params;
    switch (this.cmd) {
      case 0x2a: // CASET
        if (p.length === 4) {
          this.colStart = (p[0] << 8) | p[1];
          this.colEnd = (p[2] << 8) | p[3];
        }
        break;
      case 0x2b: // RASET
        if (p.length === 4) {
          this.rowStart = (p[0] << 8) | p[1];
          this.rowEnd = (p[2] << 8) | p[3];
        }
        break;
      case 0x33: // VSCRDEF
        if (p.length === 6) {
          this.tfa = (p[0] << 8) | p[1];
          this.vsa = (p[2] << 8) | p[3];
          this.frameCounter++;
        }
        break;
      case 0x36: // MADCTL
        if (p.length === 1) {
          this.madctl = value;
          this.frameCounter++;
        }
        break;
      case 0x37: // VSCRSADD
        if (p.length === 2) {
          this.vsp = (p[0] << 8) | p[1];
          this.scrolling = true;
          this.frameCounter++;
        }
        break;
      case 0x3a: // COLMOD
        if (p.length === 1) {
          const dbi = value & 0x07;
          this.bpp = dbi === 5 ? 2 : 3;
        }
        break;
    }
  }

  private pixelData(value: number) {
    this.pixelBytes[this.pixelIndex++] = value;
    if (this.pixelIndex < this.bpp) {
      return;
    }
    this.pixelIndex = 0;
    let r: number;
    let g: number;
    let b: number;
    if (this.bpp === 2) {
      const v = (this.pixelBytes[0] << 8) | this.pixelBytes[1];
      r = ((v >> 11) & 0x1f) << 3;
      g = ((v >> 5) & 0x3f) << 2;
      b = (v & 0x1f) << 3;
      r |= r >> 5;
      g |= g >> 6;
      b |= b >> 5;
    } else {
      r = this.pixelBytes[0] & 0xfc;
      g = this.pixelBytes[1] & 0xfc;
      b = this.pixelBytes[2] & 0xfc;
      r |= r >> 6;
      g |= g >> 6;
      b |= b >> 6;
    }
    // The panel is BGR: with MADCTL.BGR set, bytes sent as R,G,B land in the right place.
    if (!(this.madctl & MADCTL_BGR)) {
      [r, b] = [b, r];
    }
    this.writePixel(this.curX, this.curY, 0xff000000 | (b << 16) | (g << 8) | r);
    this.curX++;
    if (this.curX > this.colEnd) {
      this.curX = this.colStart;
      this.curY++;
      if (this.curY > this.rowEnd) {
        this.curY = this.rowStart;
      }
    }
  }

  /** Maps a logical (address-window) coordinate to a GRAM coordinate according to MADCTL. */
  private mapToGram(x: number, y: number): [number, number] {
    const m = this.madctl;
    let px = x;
    let py = y;
    if (m & MADCTL_MV) {
      px = y;
      py = x;
    }
    // On the PicoCalc the panel's source lines run right-to-left, so MX=1 is the upright orientation.
    if (!(m & MADCTL_MX)) {
      px = GRAM_WIDTH - 1 - px;
    }
    if (m & MADCTL_MY) {
      py = GRAM_HEIGHT - 1 - py;
    }
    return [px, py];
  }

  private writePixel(x: number, y: number, rgba: number) {
    const [px, py] = this.mapToGram(x, y);
    if (px < 0 || py < 0 || px >= GRAM_WIDTH || py >= GRAM_HEIGHT) {
      return;
    }
    this.gram[py * GRAM_WIDTH + px] = rgba;
    this.frameCounter++;
  }

  /** GRAM row shown on panel line `y`, honouring vertical scrolling. */
  private sourceRow(y: number) {
    if (!this.scrolling || y < this.tfa || y >= this.tfa + this.vsa || this.vsa === 0) {
      return y;
    }
    return this.tfa + ((y - this.tfa + this.vsp - this.tfa + this.vsa * 2) % this.vsa);
  }

  /**
   * Copies the visible 320x320 picture into `out` (RGBA words, e.g. a Uint32Array view of
   * ImageData). `brightness` (0..1) models the backlight PWM.
   */
  render(out: Uint32Array, brightness = 1) {
    if (!this.displayOn || this.sleeping || brightness <= 0) {
      out.fill(0xff000000);
      return;
    }
    // The IPS panel is normally-black: colours are only correct with INVON.
    const invert = !this.inverted;
    const scale = Math.max(0, Math.min(1, brightness));
    const dim = scale < 0.999;
    for (let y = 0; y < LCD_HEIGHT; y++) {
      const src = this.sourceRow(y) * GRAM_WIDTH;
      const dst = y * LCD_WIDTH;
      for (let x = 0; x < LCD_WIDTH; x++) {
        let w = this.gram[src + x];
        if (invert) {
          w = (~w & 0x00ffffff) | 0xff000000;
        }
        if (dim) {
          const r = ((w & 0xff) * scale) | 0;
          const g = (((w >> 8) & 0xff) * scale) | 0;
          const b = (((w >> 16) & 0xff) * scale) | 0;
          w = 0xff000000 | (b << 16) | (g << 8) | r;
        }
        out[dst + x] = w >>> 0;
      }
    }
  }
}
