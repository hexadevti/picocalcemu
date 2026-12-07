/**
 * SD card in SPI mode (SDHC, block addressed), backed by a synchronous 512-byte block device.
 *
 * Implements what Pico SD drivers use: CMD0/1/8/9/10/12/13/16/17/18/24/25/55/58/59, ACMD13/23/41,
 * with real CRC7 (CSD/CID) and CRC16 (data blocks), since several drivers verify them.
 */
import type { SpiDevice } from '../picocalc';

export const SECTOR_SIZE = 512;

/** Synchronous sector storage (OPFS sync access handle, in-memory image...). */
export interface BlockDevice {
  readonly sectorCount: number;
  readSector(lba: number, out: Uint8Array): void;
  writeSector(lba: number, data: Uint8Array): void;
  flush?(): void;
}

export class MemoryBlockDevice implements BlockDevice {
  readonly sectorCount: number;

  constructor(readonly data: Uint8Array) {
    this.sectorCount = Math.floor(data.length / SECTOR_SIZE);
  }

  static ofSize(bytes: number) {
    return new MemoryBlockDevice(new Uint8Array(bytes));
  }

  readSector(lba: number, out: Uint8Array) {
    out.set(this.data.subarray(lba * SECTOR_SIZE, (lba + 1) * SECTOR_SIZE));
  }

  writeSector(lba: number, data: Uint8Array) {
    this.data.set(data.subarray(0, SECTOR_SIZE), lba * SECTOR_SIZE);
  }
}

// ---- CRCs ------------------------------------------------------------------------------------

const CRC16_TABLE = (() => {
  const t = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i << 8;
    for (let j = 0; j < 8; j++) c = c & 0x8000 ? (c << 1) ^ 0x1021 : c << 1;
    t[i] = c & 0xffff;
  }
  return t;
})();

/** CRC16-CCITT (XModem), as used for SD data blocks. */
export function crc16(data: Uint8Array, start = 0, end = data.length) {
  let crc = 0;
  for (let i = start; i < end; i++) crc = ((crc << 8) ^ CRC16_TABLE[((crc >> 8) ^ data[i]) & 0xff]) & 0xffff;
  return crc;
}

/** CRC7 over `len` bytes, returned as the byte SD sends: (crc7 << 1) | 1. */
export function crc7Byte(data: Uint8Array, len: number) {
  let crc = 0;
  for (let i = 0; i < len; i++) {
    let d = data[i];
    for (let b = 0; b < 8; b++) {
      crc <<= 1;
      if ((d ^ crc) & 0x80) crc ^= 0x09;
      d <<= 1;
    }
    crc &= 0x7f;
  }
  return ((crc << 1) | 1) & 0xff;
}

// ---- Card --------------------------------------------------------------------------------------

const enum Mode {
  Command,
  WriteToken,
  WriteData,
}

const R1_IDLE = 0x01;
const R1_ILLEGAL = 0x04;
const R1_PARAM = 0x40;

const TOKEN_START = 0xfe;
const TOKEN_MULTI_WRITE = 0xfc;
const TOKEN_STOP_TRAN = 0xfd;

export class SdCardSpi implements SpiDevice {
  private readonly cmd = new Uint8Array(6);
  private cmdLen = 0;
  private readonly out = new Uint8Array(SECTOR_SIZE + 16);
  private outPos = 0;
  private outLen = 0;
  private busy = 0;
  private mode = Mode.Command;

  private idle = true;
  private appCmd = false;
  crcEnabled = false;

  private readLba = -1;
  private writeLba = 0;
  private writeMulti = false;
  private readonly writeBuf = new Uint8Array(SECTOR_SIZE + 2);
  private writePos = 0;
  private readonly sector = new Uint8Array(SECTOR_SIZE);

  readonly csd: Uint8Array;
  readonly cid: Uint8Array;

  /** Statistics / activity hook (e.g. a UI activity LED). */
  onActivity: ((write: boolean, lba: number) => void) | null = null;
  readCount = 0;
  writeCount = 0;

  constructor(readonly device: BlockDevice) {
    this.csd = this.buildCsd();
    this.cid = this.buildCid();
  }

  private buildCsd() {
    const csd = new Uint8Array(16);
    // CSD v2.0 (SDHC/SDXC): capacity = (C_SIZE + 1) * 512 KiB
    const cSize = Math.max(0, Math.floor(this.device.sectorCount / 1024) - 1);
    csd.set([0x40, 0x0e, 0x00, 0x32, 0x5b, 0x59, 0x00]);
    csd[7] = (cSize >>> 16) & 0x3f;
    csd[8] = (cSize >>> 8) & 0xff;
    csd[9] = cSize & 0xff;
    csd.set([0x7f, 0x80, 0x0a, 0x40, 0x00], 10);
    csd[15] = crc7Byte(csd, 15);
    return csd;
  }

  private buildCid() {
    const cid = new Uint8Array(16);
    cid[0] = 0x00; // MID: none
    cid.set([0x50, 0x43], 1); // OID "PC"
    cid.set([0x45, 0x4d, 0x55, 0x53, 0x44], 3); // PNM "EMUSD"
    cid[8] = 0x10; // PRV 1.0
    cid.set([0x12, 0x34, 0x56, 0x78], 9); // PSN
    cid[13] = 0x01; // MDT 2025-01 (year offset 25 -> 0x19)
    cid[14] = 0x91;
    cid[15] = crc7Byte(cid, 15);
    return cid;
  }

  select(selected: boolean) {
    if (!selected) {
      // Partial commands are abandoned when CS goes high.
      this.cmdLen = 0;
    }
  }

  transfer(value: number): number {
    // Output side (MISO)
    let miso = 0xff;
    if (this.outPos < this.outLen) {
      miso = this.out[this.outPos++];
    } else if (this.busy > 0) {
      this.busy--;
      miso = 0x00;
    } else if (this.readLba >= 0 && this.mode === Mode.Command && this.cmdLen === 0) {
      // Multi-block read: stream the next block (Nac gap byte, token, data, CRC).
      if (this.readLba < this.device.sectorCount) {
        this.queueDataBlock(this.readLba++);
      } else {
        this.readLba = -1;
      }
    }

    // Input side (MOSI)
    switch (this.mode) {
      case Mode.Command:
        if (this.cmdLen === 0) {
          if ((value & 0xc0) === 0x40) {
            this.cmd[this.cmdLen++] = value;
          }
        } else {
          this.cmd[this.cmdLen++] = value;
          if (this.cmdLen === 6) {
            this.cmdLen = 0;
            this.execute();
          }
        }
        break;
      case Mode.WriteToken:
        if (value === TOKEN_START || (this.writeMulti && value === TOKEN_MULTI_WRITE)) {
          this.mode = Mode.WriteData;
          this.writePos = 0;
        } else if (this.writeMulti && value === TOKEN_STOP_TRAN) {
          this.writeMulti = false;
          this.mode = Mode.Command;
          this.outLen = this.outPos = 0;
          this.out[this.outLen++] = 0xff;
          this.busy = 4;
        }
        break;
      case Mode.WriteData:
        this.writeBuf[this.writePos++] = value;
        if (this.writePos === SECTOR_SIZE + 2) {
          this.finishWrite();
        }
        break;
    }
    return miso;
  }

  private finishWrite() {
    let response = 0x05; // data accepted
    if (this.crcEnabled) {
      const crc = (this.writeBuf[SECTOR_SIZE] << 8) | this.writeBuf[SECTOR_SIZE + 1];
      if (crc !== crc16(this.writeBuf, 0, SECTOR_SIZE)) response = 0x0b; // CRC error
    }
    if (response === 0x05) {
      if (this.writeLba < this.device.sectorCount) {
        this.device.writeSector(this.writeLba, this.writeBuf);
        this.writeCount++;
        this.onActivity?.(true, this.writeLba);
      } else {
        response = 0x0d; // write error
      }
    }
    this.outPos = this.outLen = 0;
    this.out[this.outLen++] = response | 0xe0;
    this.busy = 4;
    if (this.writeMulti && response === 0x05) {
      this.writeLba++;
      this.mode = Mode.WriteToken;
    } else {
      this.writeMulti = false;
      this.mode = Mode.Command;
    }
  }

  private queueDataBlock(lba: number) {
    this.device.readSector(lba, this.sector);
    this.readCount++;
    this.onActivity?.(false, lba);
    this.outPos = 0;
    this.outLen = 0;
    this.out[this.outLen++] = 0xff;
    this.appendBlock(this.sector);
  }

  private appendBlock(data: Uint8Array) {
    this.out[this.outLen++] = TOKEN_START;
    this.out.set(data, this.outLen);
    this.outLen += data.length;
    const crc = crc16(data);
    this.out[this.outLen++] = crc >> 8;
    this.out[this.outLen++] = crc & 0xff;
  }

  private respond(...bytes: number[]) {
    this.outPos = 0;
    this.outLen = 0;
    this.out[this.outLen++] = 0xff; // Ncr
    for (const b of bytes) this.out[this.outLen++] = b;
  }

  private execute() {
    const { cmd } = this;
    const index = cmd[0] & 0x3f;
    const arg = ((cmd[1] << 24) | (cmd[2] << 16) | (cmd[3] << 8) | cmd[4]) >>> 0;
    const app = this.appCmd;
    this.appCmd = false;
    const r1 = this.idle ? R1_IDLE : 0;

    if (index === 12) {
      // STOP_TRANSMISSION: R1b
      this.readLba = -1;
      this.respond(0xff, 0x00);
      this.busy = 2;
      return;
    }
    this.readLba = -1;

    switch (index) {
      case 0: // GO_IDLE_STATE
        this.idle = true;
        this.mode = Mode.Command;
        this.writeMulti = false;
        this.busy = 0;
        this.respond(R1_IDLE);
        return;
      case 1: // SEND_OP_COND (MMC style init)
        this.idle = false;
        this.respond(0);
        return;
      case 8: // SEND_IF_COND: R7, echo voltage + check pattern
        this.respond(r1, 0x00, 0x00, (arg >> 8) & 0x0f, arg & 0xff);
        return;
      case 9: // SEND_CSD
        this.respond(r1);
        this.out[this.outLen++] = 0xff;
        this.appendBlock(this.csd);
        return;
      case 10: // SEND_CID
        this.respond(r1);
        this.out[this.outLen++] = 0xff;
        this.appendBlock(this.cid);
        return;
      case 13:
        if (app) {
          // SD_STATUS: R2 + 64-byte block
          this.respond(r1, 0x00);
          this.out[this.outLen++] = 0xff;
          this.appendBlock(new Uint8Array(64));
        } else {
          this.respond(r1, 0x00);
        }
        return;
      case 16: // SET_BLOCKLEN (fixed 512 for SDHC)
        this.respond(arg === SECTOR_SIZE ? r1 : r1 | R1_PARAM);
        return;
      case 17: // READ_SINGLE_BLOCK
      case 18: // READ_MULTIPLE_BLOCK
        if (arg >= this.device.sectorCount) {
          this.respond(r1 | R1_PARAM);
          return;
        }
        if (index === 17) {
          this.device.readSector(arg, this.sector);
          this.readCount++;
          this.onActivity?.(false, arg);
          this.respond(r1, 0xff);
          this.appendBlock(this.sector);
        } else {
          this.respond(r1);
          this.readLba = arg;
        }
        return;
      case 23: // SET_BLOCK_COUNT / ACMD23 SET_WR_BLK_ERASE_COUNT
        this.respond(r1);
        return;
      case 24: // WRITE_BLOCK
      case 25: // WRITE_MULTIPLE_BLOCK
        if (arg >= this.device.sectorCount) {
          this.respond(r1 | R1_PARAM);
          return;
        }
        this.respond(r1);
        this.writeLba = arg;
        this.writeMulti = index === 25;
        this.mode = Mode.WriteToken;
        return;
      case 32: // ERASE_WR_BLK_START
      case 33: // ERASE_WR_BLK_END
        this.respond(r1);
        return;
      case 38: // ERASE (contents left as-is: allowed by spec for data-erase-value semantics)
        this.respond(r1);
        this.busy = 4;
        return;
      case 41:
        if (app) {
          // SD_SEND_OP_COND: one round trip of "still idle", then ready
          if (this.idle && !this.opCondPending) {
            this.opCondPending = true;
            this.respond(R1_IDLE);
          } else {
            this.opCondPending = false;
            this.idle = false;
            this.respond(0);
          }
          return;
        }
        break;
      case 42: // ACMD42 SET_CLR_CARD_DETECT (pull-up on CS): accepted, no effect
        if (app) {
          this.respond(r1);
          return;
        }
        break;
      case 51: // ACMD51 SEND_SCR: SD spec 3.0x, SDHC security, 1- and 4-bit bus
        if (app) {
          this.respond(r1);
          this.out[this.outLen++] = 0xff;
          this.appendBlock(new Uint8Array([0x02, 0x35, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00]));
          return;
        }
        break;
      case 6: {
        // SWITCH_FUNC: 64-byte status. Only function 0 (default speed) and 1 (high speed) of
        // group 1 are supported; a set (mode 1) is accepted but changes nothing here.
        if (app) {
          this.respond(r1); // ACMD6 SET_BUS_WIDTH (SD mode only)
          return;
        }
        const st = new Uint8Array(64);
        st[0] = 0x00;
        st[1] = 0x64; // max current 100 mA
        st[12] = 0x80;
        st[13] = 0x03; // group 1 supports functions 0 and 1
        const fn = arg & 0xf;
        st[16] = fn === 0xf ? 0 : fn <= 1 ? fn : 0xf; // group 1 result (0xf: not supported)
        this.respond(r1);
        this.out[this.outLen++] = 0xff;
        this.appendBlock(st);
        return;
      }
      case 55: // APP_CMD
        this.appCmd = true;
        this.respond(r1);
        return;
      case 58: // READ_OCR: powered up, CCS=1 (SDHC), 2.7-3.6V
        this.respond(r1, 0xc0, 0xff, 0x80, 0x00);
        return;
      case 59: // CRC_ON_OFF
        this.crcEnabled = (arg & 1) === 1;
        this.respond(r1);
        return;
    }
    this.respond(r1 | R1_ILLEGAL);
  }

  private opCondPending = false;
}
