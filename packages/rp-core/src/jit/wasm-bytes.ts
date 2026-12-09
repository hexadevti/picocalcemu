/**
 * picocalcemu: a minimal WebAssembly binary writer for the M33 block compiler (m33-wasm.ts).
 * Same shape as the ESP32-P4's (packages/esp32p4/src/wasm.ts), with the i64/f64 opcodes it needs.
 */

export const enum Op {
  unreachable = 0x00,
  block = 0x02,
  loop = 0x03,
  if = 0x04,
  else = 0x05,
  end = 0x0b,
  br = 0x0c,
  brIf = 0x0d,
  return = 0x0f,
  call = 0x10,
  callIndirect = 0x11,
  returnCallIndirect = 0x13,
  drop = 0x1a,
  localGet = 0x20,
  localSet = 0x21,
  localTee = 0x22,
  i32Load = 0x28,
  i64Load = 0x29,
  f64Load = 0x2b,
  i32Load8s = 0x2c,
  i32Load8u = 0x2d,
  i32Load16s = 0x2e,
  i32Load16u = 0x2f,
  i64Load8s = 0x30,
  i64Load8u = 0x31,
  i64Load16s = 0x32,
  i64Load16u = 0x33,
  i64Load32s = 0x34,
  i64Load32u = 0x35,
  i32Store = 0x36,
  i64Store = 0x37,
  f64Store = 0x39,
  i32Store8 = 0x3a,
  i32Store16 = 0x3b,
  i32Const = 0x41,
  i64Const = 0x42,
  f64Const = 0x44,
  i32Eqz = 0x45,
  i32Eq = 0x46,
  i32Ne = 0x47,
  i32LtS = 0x48,
  i32LtU = 0x49,
  i32GtS = 0x4a,
  i32GtU = 0x4b,
  i32LeS = 0x4c,
  i32LeU = 0x4d,
  i32GeS = 0x4e,
  i32GeU = 0x4f,
  i64Eqz = 0x50,
  i64Eq = 0x51,
  i64Ne = 0x52,
  i64LtS = 0x53,
  i64GtS = 0x55,
  i64LeS = 0x57,
  i64GeS = 0x59,
  f64Eq = 0x61,
  f64Ne = 0x62,
  f64Lt = 0x63,
  f64Gt = 0x64,
  f64Le = 0x65,
  f64Ge = 0x66,
  i32Clz = 0x67,
  i32Add = 0x6a,
  i32Sub = 0x6b,
  i32Mul = 0x6c,
  i32And = 0x71,
  i32Or = 0x72,
  i32Xor = 0x73,
  i32Shl = 0x74,
  i32ShrS = 0x75,
  i32ShrU = 0x76,
  i64Add = 0x7c,
  i64Sub = 0x7d,
  i64Mul = 0x7e,
  i64DivS = 0x7f,
  i64And = 0x83,
  i64Or = 0x84,
  i64Xor = 0x85,
  i64Shl = 0x86,
  i64ShrS = 0x87,
  i64ShrU = 0x88,
  f64Neg = 0x9a,
  f64Add = 0xa0,
  f64Sub = 0xa1,
  f64Mul = 0xa2,
  f64Div = 0xa3,
  i32WrapI64 = 0xa7,
  i64ExtendI32s = 0xac,
  i64ExtendI32u = 0xad,
  f64ConvertI32s = 0xb7,
  f64ConvertI32u = 0xb8,
  f64ConvertI64s = 0xb9,
  i64Extend32s = 0xc4,
  /** Prefix of the saturating truncations (sub-opcode 2: i32 from f64, 6: i64 from f64). */
  prefixFC = 0xfc,
}

export const I32 = 0x7f;
export const I64 = 0x7e;
export const F64 = 0x7c;
/** Block type of a block/loop/if with no result. */
export const VOID = 0x40;
export const MAGIC = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

/** A growable byte buffer with LEB128 helpers. */
export class Bytes {
  b: Uint8Array;
  n = 0;
  constructor(cap = 1024) {
    this.b = new Uint8Array(cap);
  }
  protected room(k: number) {
    if (this.n + k <= this.b.length) return;
    const nb = new Uint8Array(Math.max(this.b.length * 2, this.n + k));
    nb.set(this.b.subarray(0, this.n));
    this.b = nb;
  }
  u8(v: number) {
    this.room(1);
    this.b[this.n++] = v;
    return this;
  }
  bytes(a: ArrayLike<number>) {
    this.room(a.length);
    this.b.set(a, this.n);
    this.n += a.length;
    return this;
  }
  uleb(v: number) {
    v >>>= 0;
    this.room(5);
    do {
      let x = v & 0x7f;
      v >>>= 7;
      if (v !== 0) x |= 0x80;
      this.b[this.n++] = x;
    } while (v !== 0);
    return this;
  }
  sleb(v: number) {
    v |= 0;
    this.room(5);
    for (;;) {
      const x = v & 0x7f;
      v >>= 7;
      if ((v === 0 && (x & 0x40) === 0) || (v === -1 && (x & 0x40) !== 0)) {
        this.b[this.n++] = x;
        return this;
      }
      this.b[this.n++] = x | 0x80;
    }
  }
  /** Signed LEB128 of any integer up to 2^53. */
  sleb64(v: number) {
    if (v === (v | 0)) return this.sleb(v);
    // Two 32-bit halves of the 64-bit two's complement value, shifted right 7 bits at a time.
    let lo = v >>> 0;
    let hi = Math.floor(v / 4294967296) | 0;
    for (;;) {
      const b = lo & 0x7f;
      lo = ((lo >>> 7) | (hi << 25)) >>> 0;
      hi >>= 7;
      if ((hi === 0 && lo === 0 && (b & 0x40) === 0) || (hi === -1 && lo === 0xffffffff && (b & 0x40) !== 0))
        return this.u8(b);
      this.u8(b | 0x80);
    }
  }
  str(s: string) {
    this.uleb(s.length);
    for (let i = 0; i < s.length; i++) this.u8(s.charCodeAt(i));
    return this;
  }
  /** Appends `body` as a length-prefixed section with id `id`. */
  section(id: number, body: Bytes) {
    this.u8(id).uleb(body.n).bytes(body.b.subarray(0, body.n));
    return this;
  }
  view() {
    return this.b.subarray(0, this.n);
  }
}

const f64Bytes = new Float64Array(1);
const f64U8 = new Uint8Array(f64Bytes.buffer);

/** Instruction stream for one function body. */
export class Code extends Bytes {
  op(o: Op) {
    return this.u8(o);
  }
  get(l: number) {
    return this.u8(Op.localGet).uleb(l);
  }
  set(l: number) {
    return this.u8(Op.localSet).uleb(l);
  }
  tee(l: number) {
    return this.u8(Op.localTee).uleb(l);
  }
  i32(v: number) {
    return this.u8(Op.i32Const).sleb(v);
  }
  i64(v: number) {
    return this.u8(Op.i64Const).sleb64(v);
  }
  f64(v: number) {
    f64Bytes[0] = v;
    return this.u8(Op.f64Const).bytes(f64U8);
  }
  fc(sub: number) {
    return this.u8(Op.prefixFC).uleb(sub);
  }
  /** A memory access with alignment exponent `align` and constant `offset`. */
  mem(o: Op, align: number, offset: number) {
    return this.u8(o).uleb(align).uleb(offset);
  }
}
