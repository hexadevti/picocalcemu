/**
 * A minimal WebAssembly binary writer: just what the block compiler (wjit.ts) needs.
 */

/** Opcodes used by the compiler. */
export const enum Op {
  block = 0x02,
  loop = 0x03,
  if = 0x04,
  else = 0x05,
  end = 0x0b,
  br = 0x0c,
  brIf = 0x0d,
  brTable = 0x0e,
  return = 0x0f,
  call = 0x10,
  callIndirect = 0x11,
  drop = 0x1a,
  select = 0x1b,
  localGet = 0x20,
  localSet = 0x21,
  localTee = 0x22,
  i32Load = 0x28,
  i32Load8s = 0x2c,
  i32Load8u = 0x2d,
  i32Load16s = 0x2e,
  i32Load16u = 0x2f,
  i32Store = 0x36,
  i32Store8 = 0x3a,
  i32Store16 = 0x3b,
  i32Const = 0x41,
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
  i32Add = 0x6a,
  i32Sub = 0x6b,
  i32Mul = 0x6c,
  i32DivS = 0x6d,
  i32DivU = 0x6e,
  i32RemS = 0x6f,
  i32RemU = 0x70,
  i32And = 0x71,
  i32Or = 0x72,
  i32Xor = 0x73,
  i32Shl = 0x74,
  i32ShrS = 0x75,
  i32ShrU = 0x76,
  i64Mul = 0x7e,
  i64ShrU = 0x88,
  i32WrapI64 = 0xa7,
  i64ExtendI32s = 0xac,
  i64ExtendI32u = 0xad,
  i32Extend8s = 0xc0,
  i32Extend16s = 0xc1,
  f64Load = 0x2b,
  f64Store = 0x39,
  i64Const = 0x42,
  f64Le = 0x65,
  f64Floor = 0x9c,
  f64Add = 0xa0,
  f64Sub = 0xa1,
  f64Div = 0xa3,
  i64ShrS = 0x87,
  i64TruncF64s = 0xb0,
  f64ConvertI32s = 0xb7,
}

export const I32 = 0x7f;
export const I64 = 0x7e;
export const F64 = 0x7c;
/** Block type of a block/loop/if with no result. */
export const VOID = 0x40;

/** A growable byte buffer with LEB128 helpers. */
export class Bytes {
  b: Uint8Array;
  n = 0;
  constructor(cap = 1024) {
    this.b = new Uint8Array(cap);
  }
  private room(k: number) {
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
  /** A memory access with alignment exponent `align` and constant `offset`. */
  mem(o: Op, align: number, offset: number) {
    return this.u8(o).uleb(align).uleb(offset);
  }
}

export const MAGIC = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
