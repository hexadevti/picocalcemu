import type { Regs } from '../regs.js';

const MODE = 0x0;
const DMA_BLOCK_NUM = 0xc;
const START = 0x10;
const CONTINUE = 0x14;
const DMA_START = 0x1c;
const DMA_CONTINUE = 0x20;
const H_MEM = 0x40;
const M_MEM = 0x80;

const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be,
  0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa,
  0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85,
  0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
  0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f,
  0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const K512 = [
  0x428a2f98d728ae22n, 0x7137449123ef65cdn, 0xb5c0fbcfec4d3b2fn, 0xe9b5dba58189dbbcn, 0x3956c25bf348b538n, 0x59f111f1b605d019n,
  0x923f82a4af194f9bn, 0xab1c5ed5da6d8118n, 0xd807aa98a3030242n, 0x12835b0145706fben, 0x243185be4ee4b28cn, 0x550c7dc3d5ffb4e2n,
  0x72be5d74f27b896fn, 0x80deb1fe3b1696b1n, 0x9bdc06a725c71235n, 0xc19bf174cf692694n, 0xe49b69c19ef14ad2n, 0xefbe4786384f25e3n,
  0x0fc19dc68b8cd5b5n, 0x240ca1cc77ac9c65n, 0x2de92c6f592b0275n, 0x4a7484aa6ea6e483n, 0x5cb0a9dcbd41fbd4n, 0x76f988da831153b5n,
  0x983e5152ee66dfabn, 0xa831c66d2db43210n, 0xb00327c898fb213fn, 0xbf597fc7beef0ee4n, 0xc6e00bf33da88fc2n, 0xd5a79147930aa725n,
  0x06ca6351e003826fn, 0x142929670a0e6e70n, 0x27b70a8546d22ffcn, 0x2e1b21385c26c926n, 0x4d2c6dfc5ac42aedn, 0x53380d139d95b3dfn,
  0x650a73548baf63den, 0x766a0abb3c77b2a8n, 0x81c2c92e47edaee6n, 0x92722c851482353bn, 0xa2bfe8a14cf10364n, 0xa81a664bbc423001n,
  0xc24b8b70d0f89791n, 0xc76c51a30654be30n, 0xd192e819d6ef5218n, 0xd69906245565a910n, 0xf40e35855771202an, 0x106aa07032bbd1b8n,
  0x19a4c116b8d2d0c8n, 0x1e376c085141ab53n, 0x2748774cdf8eeb99n, 0x34b0bcb5e19b48a8n, 0x391c0cb3c5c95a63n, 0x4ed8aa4ae3418acbn,
  0x5b9cca4f7763e373n, 0x682e6ff3d6b2b8a3n, 0x748f82ee5defb2fcn, 0x78a5636f43172f60n, 0x84c87814a1f0ab72n, 0x8cc702081a6439ecn,
  0x90befffa23631e28n, 0xa4506cebde82bde9n, 0xbef9a3f7b2c67915n, 0xc67178f2e372532bn, 0xca273eceea26619cn, 0xd186b8c721c0c207n,
  0xeada7dd6cde0eb1en, 0xf57d4f7fee6ed178n, 0x06f067aa72176fban, 0x0a637dc5a2c898a6n, 0x113f9804bef90daen, 0x1b710b35131c471bn,
  0x28db77f523047d84n, 0x32caab7b40c72493n, 0x3c9ebe0a15c9bebcn, 0x431d67c49c100d4cn, 0x4cc5d4becb3e42b6n, 0x597f299cfc657e2an,
  0x5fcb6fab3ad6faecn, 0x6c44198c4a475817n,
];

/** Initial hash values by SHA_MODE: 32-bit words (SHA-1, SHA-224, SHA-256) or 64-bit ones. */
const IV32: Record<number, number[]> = {
  0: [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0],
  1: [0xc1059ed8, 0x367cd507, 0x3070dd17, 0xf70e5939, 0xffc00b31, 0x68581511, 0x64f98fa7, 0xbefa4fa4],
  2: [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19],
};
const IV64: Record<number, bigint[]> = {
  3: [
    0xcbbb9d5dc1059ed8n, 0x629a292a367cd507n, 0x9159015a3070dd17n, 0x152fecd8f70e5939n, 0x67332667ffc00b31n, 0x8eb44a8768581511n,
    0xdb0c2e0d64f98fa7n, 0x47b5481dbefa4fa4n,
  ],
  4: [
    0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n, 0x510e527fade682d1n, 0x9b05688c2b3e6c1fn,
    0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
  ],
  5: [
    0x8c3d37c819544da2n, 0x73e1996689dcd4d6n, 0x1dfab7ae32ff9c82n, 0x679dd514582f9fcfn, 0x0f6d2b697bd44da8n, 0x77e36f7304c48942n,
    0x3f9d85a86a1d36c8n, 0x1112e6ad91d692a1n,
  ],
  6: [
    0x22312194fc2bf72cn, 0x9f555fa3c84c64c2n, 0x2393b86b6f53b151n, 0x963877195940eabdn, 0x96283ee2a88effe3n, 0xbe5e1e2553863992n,
    0x2b0199fc2c85b8aan, 0x0eb72ddc81c52ca2n,
  ],
};

const rotl = (x: number, n: number) => (x << n) | (x >>> (32 - n));
const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
const M64 = (1n << 64n) - 1n;
const rotr64 = (x: bigint, n: bigint) => ((x >> n) | (x << (64n - n))) & M64;

function sha1Block(h: number[], m: Uint8Array, o: number) {
  const w = new Int32Array(80);
  for (let i = 0; i < 16; i++) w[i] = (m[o + i * 4] << 24) | (m[o + i * 4 + 1] << 16) | (m[o + i * 4 + 2] << 8) | m[o + i * 4 + 3];
  for (let i = 16; i < 80; i++) w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
  let [a, b, c, d, e] = h;
  for (let i = 0; i < 80; i++) {
    const f = i < 20 ? (b & c) | (~b & d) : i < 40 ? b ^ c ^ d : i < 60 ? (b & c) | (b & d) | (c & d) : b ^ c ^ d;
    const k = i < 20 ? 0x5a827999 : i < 40 ? 0x6ed9eba1 : i < 60 ? 0x8f1bbcdc : 0xca62c1d6;
    const t = (rotl(a, 5) + f + e + k + w[i]) | 0;
    e = d;
    d = c;
    c = rotl(b, 30);
    b = a;
    a = t;
  }
  [a, b, c, d, e].forEach((v, i) => (h[i] = (h[i] + v) | 0));
}

function sha256Block(h: number[], m: Uint8Array, o: number) {
  const w = new Int32Array(64);
  for (let i = 0; i < 16; i++) w[i] = (m[o + i * 4] << 24) | (m[o + i * 4 + 1] << 16) | (m[o + i * 4 + 2] << 8) | m[o + i * 4 + 3];
  for (let i = 16; i < 64; i++) {
    const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
    const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
    w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
  }
  let [a, b, c, d, e, f, g, hh] = h;
  for (let i = 0; i < 64; i++) {
    const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K256[i] + w[i]) | 0;
    const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
    hh = g;
    g = f;
    f = e;
    e = (d + t1) | 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) | 0;
  }
  [a, b, c, d, e, f, g, hh].forEach((v, i) => (h[i] = (h[i] + v) | 0));
}

function sha512Block(h: bigint[], m: Uint8Array, o: number) {
  const w: bigint[] = new Array(80);
  for (let i = 0; i < 16; i++) {
    let v = 0n;
    for (let k = 0; k < 8; k++) v = (v << 8n) | BigInt(m[o + i * 8 + k]);
    w[i] = v;
  }
  for (let i = 16; i < 80; i++) {
    const s0 = rotr64(w[i - 15], 1n) ^ rotr64(w[i - 15], 8n) ^ (w[i - 15] >> 7n);
    const s1 = rotr64(w[i - 2], 19n) ^ rotr64(w[i - 2], 61n) ^ (w[i - 2] >> 6n);
    w[i] = (w[i - 16] + s0 + w[i - 7] + s1) & M64;
  }
  let [a, b, c, d, e, f, g, hh] = h;
  for (let i = 0; i < 80; i++) {
    const t1 = (hh + (rotr64(e, 14n) ^ rotr64(e, 18n) ^ rotr64(e, 41n)) + ((e & f) ^ (~e & M64 & g)) + K512[i] + w[i]) & M64;
    const t2 = ((rotr64(a, 28n) ^ rotr64(a, 34n) ^ rotr64(a, 39n)) + ((a & b) ^ (a & c) ^ (b & c))) & M64;
    hh = g;
    g = f;
    f = e;
    e = (d + t1) & M64;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) & M64;
  }
  [a, b, c, d, e, f, g, hh].forEach((v, i) => (h[i] = (h[i] + v) & M64));
}

/**
 * The SHA accelerator (SHA-1, SHA-224/256, SHA-384/512 and the 512/224 and 512/256 variants).
 * A block comes from M_MEM (START / CONTINUE) or, for DMA_BLOCK_NUM blocks, from the DMA channel
 * connected to SHA (DMA_START / DMA_CONTINUE); the running hash sits in H_MEM, where firmware
 * reads the digest and can write a saved state back. Message and hash bytes are in memory order.
 * Work completes at once, so BUSY always reads 0.
 */
export class Sha {
  constructor(
    readonly r: Regs,
    /** Reads up to `max` message bytes from the DMA channel feeding SHA. */
    private readonly dmaPull: (max: number) => Uint8Array,
  ) {
    const trigger = (off: number, fresh: boolean, dma: boolean) =>
      r.onWrite(off, (v) => {
        r.set(off, 0);
        if (v & 1) this.hash(fresh, dma);
      });
    trigger(START, true, false);
    trigger(CONTINUE, false, false);
    trigger(DMA_START, true, true);
    trigger(DMA_CONTINUE, false, true);
  }

  private hash(fresh: boolean, dma: boolean) {
    const r = this.r;
    const mode = r.get(MODE) & 7;
    const wide = mode >= 3;
    const blockLen = wide ? 128 : 64;
    let msg: Uint8Array;
    if (dma) {
      msg = this.dmaPull((r.get(DMA_BLOCK_NUM) & 0x3f) * blockLen);
    } else {
      msg = new Uint8Array(blockLen);
      for (let i = 0; i < blockLen; i++) msg[i] = (r.get(M_MEM + (i & ~3)) >>> ((i & 3) * 8)) & 0xff;
    }
    const blocks = Math.floor(msg.length / blockLen);
    // H_MEM as bytes: each state word big-endian.
    const hb = new Uint8Array(64);
    for (let i = 0; i < 64; i++) hb[i] = (r.get(H_MEM + (i & ~3)) >>> ((i & 3) * 8)) & 0xff;
    if (wide) {
      const iv = IV64[mode];
      if (!iv) return; // SHA-512/t: not modelled
      const h = fresh
        ? [...iv]
        : iv.map((_, i) => {
            let v = 0n;
            for (let k = 0; k < 8; k++) v = (v << 8n) | BigInt(hb[i * 8 + k]);
            return v;
          });
      for (let b = 0; b < blocks; b++) sha512Block(h, msg, b * 128);
      h.forEach((v, i) => {
        for (let k = 0; k < 8; k++) hb[i * 8 + k] = Number((v >> BigInt(56 - k * 8)) & 0xffn);
      });
    } else {
      const iv = IV32[mode];
      const h = fresh ? [...iv] : iv.map((_, i) => (hb[i * 4] << 24) | (hb[i * 4 + 1] << 16) | (hb[i * 4 + 2] << 8) | hb[i * 4 + 3]);
      for (let b = 0; b < blocks; b++) (mode === 0 ? sha1Block : sha256Block)(h, msg, b * 64);
      h.forEach((v, i) => {
        hb[i * 4] = v >>> 24;
        hb[i * 4 + 1] = (v >>> 16) & 0xff;
        hb[i * 4 + 2] = (v >>> 8) & 0xff;
        hb[i * 4 + 3] = v & 0xff;
      });
    }
    for (let w = 0; w < 16; w++) r.set(H_MEM + w * 4, hb[w * 4] | (hb[w * 4 + 1] << 8) | (hb[w * 4 + 2] << 16) | (hb[w * 4 + 3] << 24));
  }
}
