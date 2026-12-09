/**
 * picocalcemu: the M33 JIT's WebAssembly backend.
 *
 * M33Jit generates each block as JavaScript source. This module compiles that source (the subset
 * the generator emits) to a wasm function instead: registers and flags stay in wasm locals, SRAM
 * and flash are read in place from the arena (rp-arena.ts), and an exit calls the next block
 * straight through the function table. Bus accesses, BX/exception returns, the spin check and
 * interpreted instructions call back into JavaScript through imports, which carry the core state
 * the arena mirrors (flags, cycles, the wait/interrupt booleans) across.
 *
 * Values follow JavaScript's number semantics exactly for what the generator emits: integers are
 * i64 (int32-valued ones sign-extended, others like `x >>> 0` or carry sums as they are),
 * booleans i32, and `core.cycles` and anything derived from it f64. Anything outside the subset
 * throws Unsupported and the block keeps its JavaScript function.
 */
import type { CortexM33Core } from '../cortex-m33-core.js';
import type { RP2350 } from '../rp2350.js';
import type { Block } from './m0-jit.js';
import {
  BSTART,
  BVALID,
  C_C,
  C_CYC,
  C_EXCL,
  C_IRQ,
  C_LNK,
  C_N,
  C_SCOUNT,
  C_SMARK,
  C_SPINIO,
  C_SREGS,
  C_STARGET,
  C_SVALID,
  C_V,
  C_WAIT,
  C_Z,
  CACHE_BITS,
  CACHE_TAGS,
  CACHE_VALS,
  CODE_PAGES,
  CTX_SIZE,
  FLASH_AT,
  G_DLIM1,
  G_DLIM2,
  G_DLIM4,
  G_DSHIFT,
  LINKS,
  LINKS_END,
  MAX_BLOCKS,
  type RpArena,
  SIDES,
  SIDES_END,
  SRAM_AT,
} from './rp-arena.js';
import { Bytes, Code, F64, I32, I64, MAGIC, Op, VOID } from './wasm-bytes.js';

type BlockFn = NonNullable<Block['fn']>;

/** The JIT entry points the imports call (M33Jit). */
export interface WasmHost {
  ld32(core: CortexM33Core, a: number, cyc: number, spin: number): number;
  ld16(core: CortexM33Core, a: number, cyc: number, spin: number): number;
  ld8(core: CortexM33Core, a: number, cyc: number, spin: number): number;
  st32(core: CortexM33Core, a: number, v: number, cyc: number, spin: number): void;
  st16(core: CortexM33Core, a: number, v: number, cyc: number, spin: number): void;
  st8(core: CortexM33Core, a: number, v: number, cyc: number, spin: number): void;
  written(offset: number, length: number): void;
  sideExit(b: Block, pc: number): void;
  timerPark(core: CortexM33Core, addr: number, deadline: number): boolean;
  /** Set by a block wrapper: the arena address of the link slot the last exit left through. */
  wlnk: number;
}

class Unsupported extends Error {}
const bail = (what: string): never => {
  throw new Unsupported(what);
};

// ---------------------------------------------------------------------------------------------
// Parser: JavaScript statements and expressions, as far as the generator uses them.

type Expr =
  | { k: 'num'; v: number }
  | { k: 'bool'; v: boolean }
  | { k: 'id'; name: string; v: Var | null }
  | { k: 'mem'; obj: Expr; prop: string }
  | { k: 'idx'; obj: Expr; index: Expr }
  | { k: 'call'; fn: Expr; args: Expr[] }
  | { k: 'un'; op: string; e: Expr }
  | { k: 'pre'; e: Expr }
  | { k: 'post'; e: Expr }
  | { k: 'bin'; op: string; l: Expr; r: Expr }
  | { k: 'log'; op: string; l: Expr; r: Expr }
  | { k: 'cond'; t: Expr; a: Expr; b: Expr }
  | { k: 'asg'; op: string; l: Expr; r: Expr };

interface Var {
  name: string;
  /** B, I or G; F for a variable initialised from cycles (V until its declaration is typed). */
  type: T;
  /** Its wasm local (-1 until emitted). */
  local: number;
}

type Stmt =
  | { k: 'decl'; items: { init: Expr; v: Var | null }[] }
  | { k: 'expr'; e: Expr }
  | { k: 'if'; t: Expr; a: Stmt; b: Stmt | null }
  | { k: 'blk'; body: Stmt[]; label: string | null }
  | { k: 'for'; body: Stmt }
  | { k: 'break'; label: string | null }
  | { k: 'continue' }
  | { k: 'ret'; e: Expr | null }
  | { k: 'empty' };

const PUNCT = '*/%^~?:;,.()[]{}';
/** Punctuator strings by their (up to three) char codes, so tokens allocate nothing. */
const punctKey = (a: number, b: number, c: number) => a | (b << 7) | (c << 14);
const PUNCT_STR = new Map<number, string>();
for (const p of ['*', '/', '%', '^', '~', '?', ':', ';', ',', '.', '(', ')', '[', ']', '{', '}', '>', '>>', '>>>', '>=',
  '<', '<<', '<=', '=', '==', '===', '!', '!=', '!==', '&', '&&', '|', '||', '+', '++', '+=', '-', '--', '-=']) {
  PUNCT_STR.set(punctKey(p.charCodeAt(0), p.length > 1 ? p.charCodeAt(1) : 0, p.length > 2 ? p.charCodeAt(2) : 0), p);
}
const isHex = (c: number) => (c >= 48 && c <= 57) || ((c | 32) >= 97 && (c | 32) <= 102);
const isIdStart = (c: number) => ((c | 32) >= 97 && (c | 32) <= 122) || c === 95 || c === 36;
const isIdPart = (c: number) => isIdStart(c) || (c >= 48 && c <= 57);

const PREC: Record<string, number> = {
  '||': 4,
  '&&': 5,
  '|': 6,
  '^': 7,
  '&': 8,
  '===': 9,
  '!==': 9,
  '==': 9,
  '!=': 9,
  '<': 10,
  '>': 10,
  '<=': 10,
  '>=': 10,
  '<<': 11,
  '>>': 11,
  '>>>': 11,
  '+': 12,
  '-': 12,
  '*': 13,
  '/': 13,
  '%': 13,
};

class Parser {
  private toks: string[] = [];
  /** Kind per token: 0 punctuation, 1 number, 2 identifier. */
  private kinds: number[] = [];
  /** Values of number tokens, by token index. */
  private nums: number[] = [];
  private i = 0;
  /** Names in scope, innermost last; `declared` holds each open block's names. */
  private readonly names = new Map<string, Var[]>();
  private declared: string[][] = [[]];

  constructor(src: string) {
    const n = src.length;
    const toks = this.toks;
    const kinds = this.kinds;
    let i = 0;
    while (i < n) {
      const ch = src.charCodeAt(i);
      if (ch <= 32) {
        i++;
        continue;
      }
      if (ch === 47 /* / */ && src.charCodeAt(i + 1) === 42 /* * */) {
        const e = src.indexOf('*/', i + 2);
        if (e < 0) bail('unclosed comment');
        i = e + 2;
        continue;
      }
      const at = i;
      if (ch >= 48 && ch <= 57) {
        // Numbers: decimal or hex integers (and a decimal point / exponent for completeness).
        i++;
        if (ch === 48 && (src.charCodeAt(i) | 32) === 120) {
          i++;
          while (i < n && isHex(src.charCodeAt(i))) i++;
        } else {
          while (i < n) {
            const d = src.charCodeAt(i);
            if ((d >= 48 && d <= 57) || d === 46) i++;
            else if ((d | 32) === 101) {
              i++;
              const sg = src.charCodeAt(i);
              if (sg === 43 || sg === 45) i++;
            } else break;
          }
        }
        this.nums[toks.length] = Number(src.slice(at, i));
        toks.push('');
        kinds.push(1);
        continue;
      }
      if (isIdStart(ch)) {
        i++;
        while (i < n && isIdPart(src.charCodeAt(i))) i++;
        toks.push(src.slice(at, i));
        kinds.push(2);
        continue;
      }
      // Punctuators, longest first.
      let len = 1;
      const c1 = src.charCodeAt(i + 1);
      const c2 = src.charCodeAt(i + 2);
      switch (ch) {
        case 62: // >
          len = c1 === 62 ? (c2 === 62 ? 3 : 2) : c1 === 61 ? 2 : 1;
          break;
        case 60: // <
          len = c1 === 60 || c1 === 61 ? 2 : 1;
          break;
        case 61: // =
        case 33: // !
          len = c1 === 61 ? (c2 === 61 ? 3 : 2) : 1;
          break;
        case 38: // &
          len = c1 === 38 ? 2 : 1;
          break;
        case 124: // |
          len = c1 === 124 ? 2 : 1;
          break;
        case 43: // +
          len = c1 === 43 || c1 === 61 ? 2 : 1;
          break;
        case 45: // -
          len = c1 === 45 || c1 === 61 ? 2 : 1;
          break;
        default:
          if (PUNCT.indexOf(src[i]) < 0) bail(`token at ${at}: ${src.slice(at, at + 20)}`);
      }
      i += len;
      const ps = PUNCT_STR.get(punctKey(ch, len > 1 ? c1 : 0, len > 2 ? c2 : 0));
      if (ps === undefined) bail(`token at ${at}: ${src.slice(at, at + 20)}`);
      toks.push(ps!);
      kinds.push(0);
    }
  }

  private peek(o = 0) {
    return this.toks[this.i + o];
  }
  private next() {
    return this.toks[this.i++];
  }
  private eat(t: string) {
    if (this.toks[this.i] === t) {
      this.i++;
      return true;
    }
    return false;
  }
  private expect(t: string) {
    if (this.toks[this.i] !== t) bail(`expected ${t}, got ${this.toks[this.i]}`);
    this.i++;
  }
  private ident() {
    if (this.kinds[this.i] !== 2) bail(`expected a name, got ${this.toks[this.i]}`);
    return this.toks[this.i++];
  }

  program(): Stmt[] {
    const out: Stmt[] = [];
    while (this.i < this.toks.length) out.push(this.stmt());
    return out;
  }

  private stmt(): Stmt {
    const t = this.peek();
    if (t === '{') {
      this.i++;
      return { k: 'blk', body: this.blockBody(), label: null };
    }
    if (t === ';') {
      this.i++;
      return { k: 'empty' };
    }
    if (this.kinds[this.i] === 2) {
      switch (t) {
        case 'let':
        case 'const': {
          this.i++;
          const items: { init: Expr; v: Var | null }[] = [];
          do {
            const name = this.ident();
            this.expect('=');
            const init = this.assign();
            // const R = core.registers: R is read through the context, not a local.
            const v: Var | null =
              init.k === 'mem' && init.prop === 'registers' ? null : { name, type: T.V, local: -1 };
            if (v) {
              const stack = this.names.get(name);
              if (stack) stack.push(v);
              else this.names.set(name, [v]);
              this.declared[this.declared.length - 1].push(name);
            }
            items.push({ init, v });
          } while (this.eat(','));
          this.expect(';');
          return { k: 'decl', items };
        }
        case 'if': {
          this.i++;
          this.expect('(');
          const c = this.expr();
          this.expect(')');
          const a = this.stmt();
          const b = this.eat('else') ? this.stmt() : null;
          return { k: 'if', t: c, a, b };
        }
        case 'for': {
          this.i++;
          this.expect('(');
          this.expect(';');
          this.expect(';');
          this.expect(')');
          return { k: 'for', body: this.stmt() };
        }
        case 'break': {
          this.i++;
          const label = this.peek() !== ';' ? this.ident() : null;
          this.expect(';');
          return { k: 'break', label };
        }
        case 'continue':
          this.i++;
          this.expect(';');
          return { k: 'continue' };
        case 'return': {
          this.i++;
          const e = this.peek() === ';' ? null : this.expr();
          this.expect(';');
          return { k: 'ret', e };
        }
      }
      if (this.peek(1) === ':') {
        const label = this.next();
        this.i++;
        this.expect('{');
        return { k: 'blk', body: this.blockBody(), label };
      }
    }
    const e = this.expr();
    this.expect(';');
    return { k: 'expr', e };
  }

  private blockBody(): Stmt[] {
    const body: Stmt[] = [];
    this.declared.push([]);
    while (!this.eat('}')) {
      if (this.i >= this.toks.length) bail('unclosed block');
      body.push(this.stmt());
    }
    for (const name of this.declared.pop()!) this.names.get(name)!.pop();
    return body;
  }

  private expr(): Expr {
    const e = this.assign();
    if (this.peek() === ',') bail('comma operator');
    return e;
  }

  private assign(): Expr {
    const l = this.ternary();
    const t = this.peek();
    if (t === '=' || t === '+=' || t === '-=') {
      this.i++;
      const r = this.assign();
      // a += b as a = a + b (every target the generator accepts has no side effects).
      return { k: 'asg', op: '=', l, r: t === '=' ? r : { k: 'bin', op: t === '+=' ? '+' : '-', l, r } };
    }
    return l;
  }

  private ternary(): Expr {
    const t = this.binary(4);
    if (!this.eat('?')) return t;
    const a = this.assign();
    this.expect(':');
    const b = this.assign();
    return { k: 'cond', t, a, b };
  }

  private binary(min: number): Expr {
    let l = this.unary();
    for (;;) {
      const op = this.peek();
      const p = this.kinds[this.i] === 0 ? PREC[op] : undefined;
      if (p === undefined || p < min) return l;
      this.i++;
      const r = this.binary(p + 1);
      l = op === '&&' || op === '||' ? { k: 'log', op, l, r } : { k: 'bin', op, l, r };
    }
  }

  private unary(): Expr {
    const t = this.peek();
    if (this.kinds[this.i] === 0) {
      if (t === '!' || t === '~' || t === '-' || t === '+') {
        this.i++;
        const e = this.unary();
        if (t === '-' && e.k === 'num') return { k: 'num', v: -e.v };
        return { k: 'un', op: t, e };
      }
      if (t === '++') {
        this.i++;
        return { k: 'pre', e: this.unary() };
      }
    }
    return this.postfix(this.primary());
  }

  private postfix(e: Expr): Expr {
    for (;;) {
      const t = this.peek();
      if (this.kinds[this.i] !== 0) return e;
      if (t === '.') {
        this.i++;
        e = { k: 'mem', obj: e, prop: this.ident() };
      } else if (t === '[') {
        this.i++;
        const index = this.expr();
        this.expect(']');
        e = { k: 'idx', obj: e, index };
      } else if (t === '(') {
        this.i++;
        const args: Expr[] = [];
        if (!this.eat(')')) {
          do args.push(this.assign());
          while (this.eat(','));
          this.expect(')');
        }
        e = { k: 'call', fn: e, args };
      } else if (t === '++') {
        this.i++;
        e = { k: 'post', e };
      } else return e;
    }
  }

  private resolve(name: string): Var | null {
    const stack = this.names.get(name);
    return stack !== undefined && stack.length !== 0 ? stack[stack.length - 1] : null;
  }

  private primary(): Expr {
    const kind = this.kinds[this.i];
    const t = this.next();
    if (kind === 1) return { k: 'num', v: this.nums[this.i - 1] };
    if (kind === 2) {
      if (t === 'true' || t === 'false') return { k: 'bool', v: t === 'true' };
      if (t === 'new' || t === 'null' || t === 'function') bail(t);
      return { k: 'id', name: t, v: this.resolve(t) };
    }
    if (t === '(') {
      const e = this.expr();
      this.expect(')');
      return e;
    }
    return bail(`unexpected ${t}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Types and code generation.

/** Value classes: i32 boolean, int32 in an i32, any integer in an i64, f64, uint32 in an i32. */
const enum T {
  B = 0,
  I = 1,
  G = 2,
  F = 3,
  /** No value (a void call). */
  V = 4,
  U = 5,
}

const WTYPE = [I32, I32, I64, F64, 0, I32];

/** Join: B fits in I and U; I and U only together in G; F wins. */
function join(a: T, b: T): T {
  if (a === T.F || b === T.F) return T.F;
  if (a === b || b === T.B) return a;
  if (a === T.B) return b;
  return T.G;
}

/** `e` is an integer literal in [lo, hi]. */
function lit(e: Expr, lo: number, hi: number) {
  return e.k === 'num' && Number.isInteger(e.v) && e.v >= lo && e.v <= hi;
}

/** Boolean core fields mirrored in the arena (i32 0/1). */
const BOOL_FIELDS: Record<string, number> = {
  N: C_N,
  Z: C_Z,
  C: C_C,
  V: C_V,
  waiting: C_WAIT,
  interruptsUpdated: C_IRQ,
  exclusive: C_EXCL,
};

/** Import function indexes (BLOCK_HEAD). */
const IM_LD = { 4: 0, 2: 1, 1: 2 } as Record<number, number>;
const IM_ST = { 4: 3, 2: 4, 1: 5 } as Record<number, number>;
const IM_WRITTEN = 6;
const IM_SIDE = 7;
const IM_PARK = 8;
const IM_BX = 9;
const IM_SPIN = 10;
const IM_EXEC = 11;
const N_IMPORTS = 12;

const P_CTX = 0;
const P_LIMIT = 1;
const P_D = 2;

/** `e` calls `jit.<name>` for a name in `names`. */
function callsJit(e: Expr, names: ReadonlySet<string>): boolean {
  switch (e.k) {
    case 'call':
      return (
        (e.fn.k === 'mem' && e.fn.obj.k === 'id' && e.fn.obj.name === 'jit' && names.has(e.fn.prop)) ||
        e.args.some((a) => callsJit(a, names))
      );
    case 'mem':
      return callsJit(e.obj, names);
    case 'idx':
      return callsJit(e.obj, names) || callsJit(e.index, names);
    case 'un':
    case 'pre':
    case 'post':
      return callsJit(e.e, names);
    case 'bin':
    case 'log':
    case 'asg':
      return callsJit(e.l, names) || callsJit(e.r, names);
    case 'cond':
      return callsJit(e.t, names) || callsJit(e.a, names) || callsJit(e.b, names);
    default:
      return false;
  }
}

/**
 * `s` calls one of `names` itself: in its own expressions, those of the statements of a block,
 * or behind a one-statement `if` (`if (++SC[k] === 256) jit.sideExit(...)`), not deeper.
 */
function callsHere(s: Stmt, names: ReadonlySet<string>): boolean {
  switch (s.k) {
    case 'expr':
      return callsJit(s.e, names);
    case 'decl':
      return s.items.some((it) => callsJit(it.init, names));
    case 'if':
      return !s.b && s.a.k === 'expr' && callsJit(s.a.e, names);
    case 'blk':
      return s.body.some((b) => callsHere(b, names));
    default:
      return false;
  }
}

/** Bus accesses off the inline SRAM path. */
const BUS = new Set(['ld32', 'ld16', 'ld8', 'st32', 'st16', 'st8']);
/** Code-page writes and side exits. */
const RARE = new Set(['written', 'sideExit']);

interface Ctl {
  kind: 'block' | 'loop' | 'if' | 'brk';
  label: string | null;
}

class WGen {
  c = new Code(4096);
  private pass = 0;
  private changed = false;
  /** Local types beyond the parameters, by local index - 3. */
  readonly locals: number[] = [];
  private ctl: Ctl[] = [];
  private readonly memo = new Map<Expr, [number, T]>();
  /** Branch hints: code offset of an `if`, 1 when its `then` arm is the likely one. */
  readonly hints: [number, number][] = [];
  // Scratch locals.
  private readonly lMhi: number;
  private readonly lMt: number;
  private readonly lA: number;
  private readonly lSa: number;
  private readonly lNb: number;
  private readonly lPc: number;
  private readonly lCs: number;
  private readonly lT32: number;
  private readonly lX: number;

  constructor(
    private readonly prog: Stmt[],
    private readonly idx: number,
    private readonly linkBase: number,
    private readonly sideBase: number,
    /** Whether a core's blTaken hook does something (blocks then stay in JavaScript). */
    private readonly blHook: boolean,
    /** Links tail-call the next block (return_call_indirect): `d` then carries the cycles run so far. */
    private readonly tail = false,
  ) {
    this.lMhi = this.local(I32);
    this.lMt = this.local(I64);
    this.lA = this.local(I32);
    this.lSa = this.local(I32);
    this.lNb = this.local(I32);
    this.lPc = this.local(I32);
    this.lCs = this.local(I32);
    this.lT32 = this.local(I32);
    this.lX = this.local(I32);
  }

  private local(type: number) {
    this.locals.push(type);
    return 3 + this.locals.length - 1;
  }

  /** Infers the variable types (a fixpoint over the assignments), then emits the body once. */
  run(): Code {
    for (let n = 0; ; n++) {
      if (n === 8) bail('types did not settle');
      this.pass++;
      this.changed = false;
      for (const s of this.prog) this.tStmt(s);
      if (!this.changed) break;
    }
    for (const s of this.prog) this.stmt(s);
    this.c.op(Op.unreachable).op(Op.end);
    return this.c;
  }

  // --- type inference ---

  private tStmt(s: Stmt) {
    switch (s.k) {
      case 'decl':
        for (const it of s.items) {
          this.tExpr(it.init);
          const v = it.v;
          if (!v) continue;
          if (v.type === T.V) {
            const t = lit(it.init, 0, 1) ? T.B : this.typeOf(it.init);
            if (t === T.V) bail('void initializer');
            v.type = t;
            this.changed = true;
          } else this.widen(v, lit(it.init, 0, 1) ? T.B : this.typeOf(it.init));
        }
        return;
      case 'expr':
        this.tExpr(s.e);
        return;
      case 'if':
        this.tExpr(s.t);
        this.tStmt(s.a);
        if (s.b) this.tStmt(s.b);
        return;
      case 'blk':
        for (const b of s.body) this.tStmt(b);
        return;
      case 'for':
        this.tStmt(s.body);
        return;
      case 'ret':
        if (s.e) this.tExpr(s.e);
        return;
    }
  }

  /** Visits the assignments and increments in `e`. */
  private tExpr(e: Expr) {
    switch (e.k) {
      case 'mem':
        this.tExpr(e.obj);
        return;
      case 'idx':
        this.tExpr(e.obj);
        this.tExpr(e.index);
        return;
      case 'call':
        for (const a of e.args) this.tExpr(a);
        return;
      case 'un':
        this.tExpr(e.e);
        return;
      case 'pre':
      case 'post':
        if (e.e.k === 'id' && e.e.v) this.widen(e.e.v, this.typeOf(e.e) === T.F ? T.F : T.G);
        else this.tExpr(e.e);
        return;
      case 'bin':
      case 'log':
        this.tExpr(e.l);
        this.tExpr(e.r);
        return;
      case 'cond':
        this.tExpr(e.t);
        this.tExpr(e.a);
        this.tExpr(e.b);
        return;
      case 'asg':
        this.tExpr(e.r);
        if (e.l.k === 'id') {
          if (!e.l.v) bail(`assignment to ${e.l.name}`);
          this.widen(e.l.v!, this.typeOf(e.r));
        } else this.tExpr(e.l);
        return;
    }
  }

  /** Widens `v` for a store of a `t` value. */
  private widen(v: Var, t: T) {
    if (t === T.V) bail('void value');
    if (v.type === T.V) bail(`${v.name} before its declaration`);
    // A float stored in an int variable is a cycle delta (x = core.cycles - c0 - k): int32.
    if (v.type === T.F) t = T.F;
    else if (t === T.F) t = v.type === T.B || v.type === T.I ? T.I : T.G;
    const nt = join(v.type, t);
    if (nt !== v.type) {
      v.type = nt;
      this.changed = true;
    }
  }

  /** Final local types (variables may have widened after their local was made). */
  localTypes(): number[] {
    return this.locals;
  }

  // --- statements ---

  private stmt(s: Stmt) {
    const c = this.c;
    switch (s.k) {
      case 'decl':
        for (const it of s.items) {
          const v = it.v;
          if (!v) continue; // const R = core.registers
          if (v.local < 0) v.local = this.local(WTYPE[v.type]);
          this.store(v, it.init, false);
        }
        return;
      case 'expr':
        this.exprStmt(s.e);
        return;
      case 'if': {
        this.cond(s.t);
        // A slow path is unlikely: V8 moves it (and its spills) out of the hot code.
        if (s.b && callsHere(s.b, BUS) && !callsHere(s.a, BUS)) this.hints.push([c.n, 1]);
        else if (!s.b && callsHere(s.a, RARE)) this.hints.push([c.n, 0]);
        c.u8(Op.if).u8(VOID);
        this.ctl.push({ kind: 'if', label: null });
        this.scoped(s.a);
        if (s.b) {
          c.op(Op.else);
          this.scoped(s.b);
        }
        c.op(Op.end);
        this.ctl.pop();
        return;
      }
      case 'blk': {
        if (s.label !== null) {
          c.u8(Op.block).u8(VOID);
          this.ctl.push({ kind: 'block', label: s.label });
        }
        for (const b of s.body) this.stmt(b);
        if (s.label !== null) {
          c.op(Op.end);
          this.ctl.pop();
        }
        return;
      }
      case 'for': {
        c.u8(Op.block).u8(VOID);
        this.ctl.push({ kind: 'brk', label: null });
        c.u8(Op.loop).u8(VOID);
        this.ctl.push({ kind: 'loop', label: null });
        this.scoped(s.body);
        c.u8(Op.br).uleb(0);
        c.op(Op.end);
        c.op(Op.end);
        this.ctl.length -= 2;
        return;
      }
      case 'break': {
        const at = this.findCtl((f) => (s.label === null ? f.kind === 'brk' : f.label === s.label));
        c.u8(Op.br).uleb(at);
        return;
      }
      case 'continue':
        c.u8(Op.br).uleb(this.findCtl((f) => f.kind === 'loop'));
        return;
      case 'ret': {
        if (!s.e) bail('bare return');
        const t = this.expr(s.e!);
        if (t === T.F) c.fc(2);
        else if (t === T.G) c.op(Op.i32WrapI64);
        else if (t !== T.B && t !== T.I && t !== T.U) bail('return type');
        if (this.tail) c.get(P_D).op(Op.i32Add);
        c.op(Op.return);
        return;
      }
      case 'empty':
        return;
    }
  }

  /** An if/for body. */
  private scoped(s: Stmt) {
    this.stmt(s);
  }

  private findCtl(pred: (f: Ctl) => boolean) {
    for (let i = this.ctl.length - 1; i >= 0; i--) if (pred(this.ctl[i])) return this.ctl.length - 1 - i;
    return bail('no target for break/continue');
  }

  private exprStmt(e: Expr) {
    if (e.k === 'asg') {
      this.assign(e, false);
      return;
    }
    if (e.k === 'post' || e.k === 'pre') {
      this.inc(e.e, false);
      return;
    }
    const t = this.expr(e);
    if (t !== T.V) this.c.op(Op.drop);
  }

  // --- assignment ---

  /** Stores `rhs` into variable `v` (widening it); leaves the value when `want`. */
  private store(v: Var, rhs: Expr, want: boolean): T {
    if (v.local < 0) bail(`${v.name} before its declaration`);
    this.emitAs(rhs, v.type);
    if (want) this.c.tee(v.local);
    else this.c.set(v.local);
    return v.type;
  }

  private assign(e: Extract<Expr, { k: 'asg' }>, want: boolean): T {
    const c = this.c;
    const rhs = e.r;
    const l = e.l;
    if (l.k === 'id') {
      if (!l.v) return bail(`assignment to ${l.name}`);
      return this.store(l.v, rhs, want);
    }
    if (want) bail('assignment value');
    if (l.k === 'mem' && l.obj.k === 'id' && l.obj.name === 'core') {
      const f = l.prop;
      c.get(P_CTX);
      if (f === 'cycles') {
        this.emitAs(rhs, T.F);
        c.mem(Op.f64Store, 3, C_CYC);
      } else if (f in BOOL_FIELDS) {
        this.cond(rhs);
        c.mem(Op.i32Store, 2, BOOL_FIELDS[f]);
      } else if (f === 'spinIo') {
        this.i32(rhs);
        c.mem(Op.i32Store, 2, C_SPINIO);
      } else bail(`core.${f} =`);
      return T.V;
    }
    if (l.k === 'idx' && l.obj.k === 'id' && l.obj.name === 'R' && l.index.k === 'num') {
      c.get(P_CTX);
      this.i32(rhs);
      c.mem(Op.i32Store, 2, l.index.v * 4);
      return T.V;
    }
    return bail('assignment target');
  }

  /** `++e` / `e++` (the value only for `++SC[k]`). */
  private inc(e: Expr, want: boolean): T {
    const c = this.c;
    if (e.k === 'idx' && e.obj.k === 'id' && e.obj.name === 'SC' && e.index.k === 'num') {
      const at = this.sideBase + e.index.v * 4;
      c.i32(0).i32(0).mem(Op.i32Load, 2, at).i32(1).op(Op.i32Add);
      if (want) c.tee(this.lT32);
      c.mem(Op.i32Store, 2, at);
      if (!want) return T.V;
      c.get(this.lT32);
      return T.I;
    }
    if (want) bail('increment value');
    if (e.k === 'mem' && e.obj.k === 'id' && e.obj.name === 'core' && e.prop === 'spinIo') {
      c.get(P_CTX).get(P_CTX).mem(Op.i32Load, 2, C_SPINIO).i32(1).op(Op.i32Add).mem(Op.i32Store, 2, C_SPINIO);
      return T.V;
    }
    if (e.k === 'id') {
      const v = e.v;
      if (!v) bail(`++${e.name}`);
      this.store(v!, { k: 'bin', op: '+', l: e, r: { k: 'num', v: 1 } }, false);
      return T.V;
    }
    return bail('increment target');
  }

  // --- expression types ---

  private typeOf(e: Expr): T {
    const m = this.memo.get(e);
    if (m && m[0] === this.pass) return m[1];
    const t = this.typeOf1(e);
    this.memo.set(e, [this.pass, t]);
    return t;
  }

  private typeOf1(e: Expr): T {
    switch (e.k) {
      case 'num':
        return e.v === (e.v | 0) ? T.I : T.G;
      case 'bool':
        return T.B;
      case 'id': {
        if (e.name === 'limit' || e.name === 'd') return T.I;
        return e.v ? e.v.type : bail(`unknown ${e.name}`);
      }
      case 'mem':
        if (e.obj.k === 'id') {
          if (e.obj.name === 'core') {
            if (e.prop === 'cycles') return T.F;
            if (e.prop === 'spinIo') return T.I;
            if (e.prop in BOOL_FIELDS) return T.B;
          } else if (e.obj.name === 'M' && e.prop === 'hi') return T.I;
          else if (e.obj.name === 'B' && e.prop === 'valid') return T.B;
        }
        return bail(`read of .${e.prop}`);
      case 'idx':
        if (e.obj.k === 'id' && e.obj.name === 'R') return T.U;
        if (e.obj.k === 'id' && e.obj.name === 'P') return T.I;
        return bail('index read');
      case 'call': {
        const f = e.fn;
        if (f.k !== 'mem' || f.obj.k !== 'id') return bail('call');
        const o = f.obj.name;
        const p = f.prop;
        if (o === 'S') return p.startsWith('get') ? T.I : T.V;
        if (o === 'jit') return p.startsWith('ld') ? T.I : p === 'timerPark' ? T.B : T.V;
        if (o === 'M' || o === 'Math') return T.I;
        return T.V;
      }
      case 'un':
        if (e.op === '!') return T.B;
        if (e.op === '~') return T.I;
        if (e.op === '-') return this.typeOf(e.e) === T.F ? T.F : T.G;
        return bail(`unary ${e.op}`);
      case 'pre':
        return T.I;
      case 'post':
        return bail('postfix value');
      case 'bin':
        switch (e.op) {
          case '|':
          case '&':
          case '^':
          case '<<':
          case '>>':
            return T.I;
          case '>>>':
            return e.r.k === 'num' && (e.r.v & 31) !== 0 ? T.I : T.U;
          case '+':
          case '-':
          case '*':
          case '/':
            return this.typeOf(e.l) === T.F || this.typeOf(e.r) === T.F ? T.F : T.G;
          case '%':
            return bail('%');
        }
        return T.B;
      case 'log':
        return T.B;
      case 'cond':
        return join(this.typeOf(e.a), this.typeOf(e.b));
      case 'asg': {
        if (e.l.k !== 'id') return bail('assignment value');
        return e.l.v ? e.l.v.type : bail(`unknown ${e.l.name}`);
      }
    }
  }

  // --- expression code ---

  /** Emits `e` converted to `to`. */
  private emitAs(e: Expr, to: T) {
    this.coerce(this.expr(e), to);
  }

  private coerce(from: T, to: T) {
    if (from === to) return;
    const c = this.c;
    if (from === T.V || to === T.V) bail('void conversion');
    if (from === T.B || from === T.I || from === T.U) {
      // An i32: B and U zero-extend, I sign-extends.
      if (to === T.F) c.op(from === T.I ? Op.f64ConvertI32s : Op.f64ConvertI32u);
      else if (to === T.G) c.op(from === T.I ? Op.i64ExtendI32s : Op.i64ExtendI32u);
      else if (to === T.B) c.op(Op.i32Eqz).op(Op.i32Eqz);
      // I <-> U, B -> I/U: the same bits
    } else if (from === T.F) {
      if (to === T.B) c.f64(0).op(Op.f64Ne);
      else c.fc(6); // i64.trunc_sat_f64_s
      if (to === T.I || to === T.U) c.op(Op.i32WrapI64);
    } else if (to === T.F) {
      c.op(Op.f64ConvertI64s);
    } else if (to === T.B) {
      c.op(Op.i64Eqz).op(Op.i32Eqz);
    } else {
      c.op(Op.i32WrapI64);
    }
  }

  /** Truthiness of `e` as an i32. */
  private cond(e: Expr) {
    this.coerce(this.expr(e), T.B);
  }

  /** ToInt32(e) as an i32. */
  private int32(e: Expr) {
    const c = this.c;
    if (e.k === 'idx' && e.obj.k === 'id' && e.obj.name === 'R' && e.index.k === 'num') {
      c.get(P_CTX).mem(Op.i32Load, 2, e.index.v * 4);
      return;
    }
    if (e.k === 'bin' && e.op === '|' && e.r.k === 'num' && e.r.v === 0) {
      this.int32(e.l);
      return;
    }
    // ToInt32 of an exact integer sum is the sum of the operands mod 2^32.
    if (e.k === 'bin' && (e.op === '+' || e.op === '-') && this.typeOf(e.l) !== T.F && this.typeOf(e.r) !== T.F) {
      this.int32(e.l);
      this.int32(e.r);
      c.op(e.op === '+' ? Op.i32Add : Op.i32Sub);
      return;
    }
    const t = this.expr(e);
    if (t === T.I || t === T.B || t === T.U) return;
    if (t === T.G) c.op(Op.i32WrapI64);
    else if (t === T.F) c.fc(6).op(Op.i32WrapI64);
    else bail('void int');
  }

  /** ToUint32(e) in an i64. */
  private uint32(e: Expr) {
    const t = this.expr(e);
    const c = this.c;
    if (t === T.B || t === T.I || t === T.U) c.op(Op.i64ExtendI32u);
    else if (t === T.G) c.i64(0xffffffff).op(Op.i64And);
    else if (t === T.F) c.fc(6).i64(0xffffffff).op(Op.i64And);
    else bail('void uint');
  }

  /** `e` as an i32 (mod 2^32). */
  private i32(e: Expr) {
    this.int32(e);
  }

  /** A shift count: (e & 31) as an i32. */
  private count(e: Expr) {
    const c = this.c;
    if (e.k === 'num') {
      c.i32(e.v & 31);
      return;
    }
    this.int32(e);
    c.i32(31).op(Op.i32And);
  }

  private expr(e: Expr): T {
    const c = this.c;
    switch (e.k) {
      case 'num':
        if (!Number.isInteger(e.v) || Math.abs(e.v) > 2 ** 53) bail('number');
        if (e.v === (e.v | 0)) {
          c.i32(e.v);
          return T.I;
        }
        c.i64(e.v);
        return T.G;
      case 'bool':
        c.i32(e.v ? 1 : 0);
        return T.B;
      case 'id': {
        if (e.name === 'limit') {
          c.get(P_LIMIT);
          return T.I;
        }
        if (e.name === 'd') {
          // Tail calls need no depth limit: `d < CHAIN_DEPTH` folds away.
          if (this.tail) c.i32(0);
          else c.get(P_D);
          return T.I;
        }
        const v = e.v;
        if (!v || v.local < 0) return bail(`unknown ${e.name}`);
        c.get(v.local);
        return v.type;
      }
      case 'mem':
        return this.member(e);
      case 'idx': {
        if (e.obj.k === 'id' && e.obj.name === 'R' && e.index.k === 'num') {
          c.get(P_CTX).mem(Op.i32Load, 2, e.index.v * 4);
          return T.U;
        }
        if (e.obj.k === 'id' && e.obj.name === 'P') {
          this.i32(e.index);
          c.mem(Op.i32Load8u, 0, CODE_PAGES);
          return T.I;
        }
        return bail('index read');
      }
      case 'call':
        return this.call(e);
      case 'un':
        switch (e.op) {
          case '!':
            this.cond(e.e);
            c.op(Op.i32Eqz);
            return T.B;
          case '~':
            this.int32(e.e);
            c.i32(-1).op(Op.i32Xor);
            return T.I;
          case '-': {
            if (this.typeOf(e.e) === T.F) {
              this.emitAs(e.e, T.F);
              c.op(Op.f64Neg);
              return T.F;
            }
            c.i64(0);
            this.emitAs(e.e, T.G);
            c.op(Op.i64Sub);
            return T.G;
          }
        }
        return bail(`unary ${e.op}`);
      case 'pre':
        return this.inc(e.e, true);
      case 'post':
        return bail('postfix value');
      case 'bin':
        return this.binary(e);
      case 'log': {
        this.cond(e.l);
        c.u8(Op.if).u8(I32);
        this.ctl.push({ kind: 'if', label: null });
        if (e.op === '&&') {
          this.cond(e.r);
          c.op(Op.else).i32(0);
        } else {
          c.i32(1).op(Op.else);
          this.cond(e.r);
        }
        c.op(Op.end);
        this.ctl.pop();
        return T.B;
      }
      case 'cond': {
        const t = join(this.typeOf(e.a), this.typeOf(e.b));
        if (t === T.V) bail('void ternary');
        this.cond(e.t);
        c.u8(Op.if).u8(WTYPE[t]);
        this.ctl.push({ kind: 'if', label: null });
        this.emitAs(e.a, t);
        c.op(Op.else);
        this.emitAs(e.b, t);
        c.op(Op.end);
        this.ctl.pop();
        return t;
      }
      case 'asg':
        return this.assign(e, true);
    }
  }

  private binary(e: Extract<Expr, { k: 'bin' }>): T {
    const c = this.c;
    const { op, l, r } = e;
    if (op === '|' && r.k === 'num' && r.v === 0) {
      this.int32(l);
      return T.I;
    }
    switch (op) {
      case '|':
      case '&':
      case '^':
        this.int32(l);
        this.int32(r);
        c.op(op === '|' ? Op.i32Or : op === '&' ? Op.i32And : Op.i32Xor);
        return T.I;
      case '<<':
        this.int32(l);
        this.count(r);
        c.op(Op.i32Shl);
        return T.I;
      case '>>':
        this.int32(l);
        this.count(r);
        c.op(Op.i32ShrS);
        return T.I;
      case '>>>': {
        if (r.k === 'num' && (r.v & 31) !== 0) {
          this.int32(l);
          c.i32(r.v & 31).op(Op.i32ShrU);
          return T.I;
        }
        this.int32(l);
        if (r.k === 'num') return T.U;
        this.count(r);
        c.op(Op.i32ShrU);
        return T.U;
      }
      case '+':
      case '-':
      case '*':
      case '/': {
        const t = this.typeOf(l) === T.F || this.typeOf(r) === T.F ? T.F : T.G;
        this.emitAs(l, t);
        this.emitAs(r, t);
        if (t === T.F) c.op(op === '+' ? Op.f64Add : op === '-' ? Op.f64Sub : op === '*' ? Op.f64Mul : Op.f64Div);
        else c.op(op === '+' ? Op.i64Add : op === '-' ? Op.i64Sub : op === '*' ? Op.i64Mul : Op.i64DivS);
        return t;
      }
    }
    // Comparisons.
    const tl = this.typeOf(l);
    const tr = this.typeOf(r);
    const eq = op === '===' || op === '!==' || op === '==' || op === '!=';
    const ne = op === '!==' || op === '!=';
    if (tl === T.B && tr === T.B) {
      if (!eq) bail('boolean ordering');
      this.emitAs(l, T.B);
      this.emitAs(r, T.B);
      c.op(ne ? Op.i32Ne : Op.i32Eq);
      return T.B;
    }
    if (eq && (op === '===' || op === '!==') && (tl === T.B) !== (tr === T.B)) bail('boolean vs number');
    const unsigned =
      (tl === T.U || tl === T.B || lit(l, 0, 0xffffffff)) &&
      (tr === T.U || tr === T.B || lit(r, 0, 0xffffffff)) &&
      (tl === T.U || tr === T.U);
    if (unsigned) {
      this.emitAs(l, T.U);
      this.emitAs(r, T.U);
      c.op(
        eq
          ? ne
            ? Op.i32Ne
            : Op.i32Eq
          : op === '<'
            ? Op.i32LtU
            : op === '>'
              ? Op.i32GtU
              : op === '<='
                ? Op.i32LeU
                : Op.i32GeU,
      );
      return T.B;
    }
    if ((tl === T.I || tl === T.B) && (tr === T.I || tr === T.B)) {
      this.emitAs(l, T.I);
      this.emitAs(r, T.I);
      c.op(
        eq
          ? ne
            ? Op.i32Ne
            : Op.i32Eq
          : op === '<'
            ? Op.i32LtS
            : op === '>'
              ? Op.i32GtS
              : op === '<='
                ? Op.i32LeS
                : Op.i32GeS,
      );
      return T.B;
    }
    if (tl === T.F || tr === T.F) {
      this.emitAs(l, T.F);
      this.emitAs(r, T.F);
      c.op(
        eq
          ? ne
            ? Op.f64Ne
            : Op.f64Eq
          : op === '<'
            ? Op.f64Lt
            : op === '>'
              ? Op.f64Gt
              : op === '<='
                ? Op.f64Le
                : Op.f64Ge,
      );
      return T.B;
    }
    this.emitAs(l, T.G);
    this.emitAs(r, T.G);
    c.op(
      eq
        ? ne
          ? Op.i64Ne
          : Op.i64Eq
        : op === '<'
          ? Op.i64LtS
          : op === '>'
            ? Op.i64GtS
            : op === '<='
              ? Op.i64LeS
              : Op.i64GeS,
    );
    return T.B;
  }

  private member(e: Extract<Expr, { k: 'mem' }>): T {
    const c = this.c;
    if (e.obj.k === 'id') {
      const o = e.obj.name;
      if (o === 'core') {
        if (e.prop === 'cycles') {
          c.get(P_CTX).mem(Op.f64Load, 3, C_CYC);
          return T.F;
        }
        if (e.prop === 'spinIo') {
          c.get(P_CTX).mem(Op.i32Load, 2, C_SPINIO);
          return T.I;
        }
        const f = BOOL_FIELDS[e.prop];
        if (f !== undefined) {
          c.get(P_CTX).mem(Op.i32Load, 2, f);
          return T.B;
        }
      } else if (o === 'M' && e.prop === 'hi') {
        c.get(this.lMhi);
        return T.I;
      } else if (o === 'B' && e.prop === 'valid') {
        c.i32(0).mem(Op.i32Load8u, 0, BVALID + this.idx);
        return T.B;
      }
    }
    return bail(`read of .${e.prop}`);
  }

  private call(e: Extract<Expr, { k: 'call' }>): T {
    const c = this.c;
    const f = e.fn;
    if (f.k !== 'mem' || f.obj.k !== 'id') return bail('call');
    const o = f.obj.name;
    const p = f.prop;
    const a = e.args;
    if (o === 'S') {
      // `o + K` (K a small constant): K goes into the access's offset.
      const a0 = a[0];
      let at = SRAM_AT;
      if (a0.k === 'bin' && a0.op === '+' && a0.r.k === 'num' && a0.r.v >= 0 && a0.r.v < 4096 && (a0.r.v | 0) === a0.r.v) {
        this.i32(a0.l);
        at += a0.r.v;
      } else this.i32(a0);
      switch (p) {
        case 'getInt32':
          c.mem(Op.i32Load, 0, at);
          return T.I;
        case 'getUint16':
          c.mem(Op.i32Load16u, 0, at);
          return T.I;
        case 'getUint8':
          c.mem(Op.i32Load8u, 0, at);
          return T.I;
        case 'getInt16':
          c.mem(Op.i32Load16s, 0, at);
          return T.I;
        case 'getInt8':
          c.mem(Op.i32Load8s, 0, at);
          return T.I;
        case 'setInt32':
        case 'setUint32':
          this.i32(a[1]);
          c.mem(Op.i32Store, 0, at);
          return T.V;
        case 'setUint16':
        case 'setInt16':
          this.i32(a[1]);
          c.mem(Op.i32Store16, 0, at);
          return T.V;
        case 'setUint8':
        case 'setInt8':
          this.i32(a[1]);
          c.mem(Op.i32Store8, 0, at);
          return T.V;
      }
      return bail(`S.${p}`);
    }
    if (o === 'jit') {
      switch (p) {
        case 'ld32':
        case 'ld16':
        case 'ld8':
          return this.load(p === 'ld32' ? 4 : p === 'ld16' ? 2 : 1, a[1], a[2], a[3]);
        case 'st32':
        case 'st16':
        case 'st8':
          this.i32(a[1]);
          this.i32(a[2]);
          this.emitAs(a[3], T.F);
          this.i32(a[4]);
          c.u8(Op.call).uleb(IM_ST[p === 'st32' ? 4 : p === 'st16' ? 2 : 1]);
          return T.V;
        case 'written':
          this.i32(a[0]);
          this.i32(a[1]);
          c.u8(Op.call).uleb(IM_WRITTEN);
          return T.V;
        case 'sideExit':
          c.i32(this.idx);
          this.i32(a[1]);
          c.u8(Op.call).uleb(IM_SIDE);
          return T.V;
        case 'timerPark':
          this.i32(a[1]);
          this.i32(a[2]);
          c.u8(Op.call).uleb(IM_PARK);
          return T.B;
      }
      return bail(`jit.${p}`);
    }
    if (o === 'core') {
      switch (p) {
        case 'jitBX':
          // A plain branch (not EXC_RETURN): the PC and one cycle, as bxWritePC; else the core.
          this.i32(a[0]);
          c.tee(this.lA).i32(24).op(Op.i32ShrU).i32(0xff).op(Op.i32Eq);
          c.u8(Op.if).u8(VOID);
          c.get(this.lA).u8(Op.call).uleb(IM_BX);
          c.op(Op.else);
          c.get(P_CTX).get(this.lA).i32(-2).op(Op.i32And).mem(Op.i32Store, 2, 60);
          c.get(P_CTX).get(P_CTX).mem(Op.f64Load, 3, C_CYC).f64(1).op(Op.f64Add).mem(Op.f64Store, 3, C_CYC);
          c.op(Op.end);
          return T.V;
        case 'spinCheck':
          c.get(P_CTX);
          this.i32(a[0]);
          c.u8(Op.call).uleb(IM_SPIN);
          return T.V;
        case 'executeInstruction':
          c.u8(Op.call).uleb(IM_EXEC);
          return T.V;
        case 'blTaken':
          if (this.blHook) bail('blTaken hook');
          return T.V;
      }
      return bail(`core.${p}`);
    }
    if (o === 'M') {
      if (p === 's') {
        this.int32(a[0]);
        c.op(Op.i64ExtendI32s);
        this.int32(a[1]);
        c.op(Op.i64ExtendI32s);
        c.op(Op.i64Mul).tee(this.lMt).i64(32).op(Op.i64ShrS).op(Op.i32WrapI64).set(this.lMhi);
      } else if (p === 'u') {
        this.uint32(a[0]);
        this.uint32(a[1]);
        c.op(Op.i64Mul).tee(this.lMt).i64(32).op(Op.i64ShrU).op(Op.i32WrapI64).set(this.lMhi);
      } else return bail(`M.${p}`);
      c.get(this.lMt).op(Op.i32WrapI64);
      return T.I;
    }
    if (o === 'Math') {
      if (p === 'imul') {
        this.i32(a[0]);
        this.i32(a[1]);
        c.op(Op.i32Mul);
        return T.I;
      }
      if (p === 'clz32') {
        this.i32(a[0]);
        c.op(Op.i32Clz);
        return T.I;
      }
      return bail(`Math.${p}`);
    }
    if (f.obj.name === '__link' as string) return bail('link');
    return bail(`${o}.${p}`);
  }

  /**
   * jit.ldN(core, a, cyc, spin): the cycle count goes to the core first (as ldN does), then XIP
   * flash reads straight from the arena; anything else calls ldN.
   */
  private load(size: 1 | 2 | 4, addr: Expr, cyc: Expr, spin: Expr): T {
    const c = this.c;
    this.i32(addr);
    c.set(this.lA);
    const lim = size === 4 ? G_DLIM4 : size === 2 ? G_DLIM2 : G_DLIM1;
    // o = a - XIP_BASE; direct if o < limit (and aligned for words).
    c.get(this.lA).i32(0x10000000).op(Op.i32Sub).i32(0).mem(Op.i32Load, 2, lim).op(Op.i32LtU);
    if (size === 4) c.get(this.lA).i32(3).op(Op.i32And).op(Op.i32Eqz).op(Op.i32And);
    c.u8(Op.if).u8(I32);
    this.ctl.push({ kind: 'if', label: null });
    // ldN leaves core.cycles at `cyc` either way (the block resyncs from it).
    c.get(P_CTX);
    this.emitAs(cyc, T.F);
    c.mem(Op.f64Store, 3, C_CYC);
    c.get(this.lA).i32(0x10000000).op(Op.i32Sub).i32(0).mem(Op.i32Load, 2, G_DSHIFT).op(Op.i32Add);
    c.mem(size === 4 ? Op.i32Load : size === 2 ? Op.i32Load16u : Op.i32Load8u, 0, FLASH_AT);
    c.op(Op.else);
    c.get(this.lA);
    this.emitAs(cyc, T.F);
    this.i32(spin);
    c.u8(Op.call).uleb(IM_LD[size]);
    c.op(Op.end);
    this.ctl.pop();
    return T.I;
  }

  /**
   * `__link(k, x, indirect)`: the exit through link slot `k`, `x` cycles in, calls the block its
   * slot holds when that block is still the one at the PC (an indirect exit also tries the
   * dispatch cache); otherwise it leaves the slot for step() to fill.
   */
  link(k: Expr, x: Expr, indirect: boolean) {
    const c = this.c;
    this.i32(k);
    c.i32(2).op(Op.i32Shl).i32(this.linkBase).op(Op.i32Add).set(this.lSa);
    this.i32(x);
    c.set(this.lX);
    const callNb = () => {
      if (this.tail) {
        c.get(P_CTX).get(P_LIMIT).get(this.lX).op(Op.i32Sub).get(P_D).get(this.lX).op(Op.i32Add);
        c.get(this.lNb).u8(Op.returnCallIndirect).uleb(0).uleb(0);
        return;
      }
      c.get(this.lX);
      c.get(P_CTX).get(P_LIMIT).get(this.lX).op(Op.i32Sub).get(P_D).i32(1).op(Op.i32Add);
      c.get(this.lNb).u8(Op.callIndirect).uleb(0).uleb(0);
      c.op(Op.i32Add);
      c.op(Op.return);
    };
    c.u8(Op.block).u8(VOID);
    this.ctl.push({ kind: 'block', label: null });
    c.get(this.lSa).mem(Op.i32Load, 2, 0).tee(this.lNb).op(Op.i32Eqz).u8(Op.brIf).uleb(0);
    c.get(this.lNb).i32(2).op(Op.i32Shl).mem(Op.i32Load, 2, BSTART);
    c.get(P_CTX).mem(Op.i32Load, 2, 60).op(Op.i32Ne).u8(Op.brIf).uleb(0);
    c.get(this.lNb).mem(Op.i32Load8u, 0, BVALID).op(Op.i32Eqz).u8(Op.brIf).uleb(0);
    callNb();
    c.op(Op.end);
    this.ctl.pop();
    if (indirect) {
      c.u8(Op.block).u8(VOID);
      this.ctl.push({ kind: 'block', label: null });
      c.get(P_CTX).mem(Op.i32Load, 2, 60).tee(this.lPc);
      c.i32(1).op(Op.i32ShrU).i32((1 << CACHE_BITS) - 1).op(Op.i32And).i32(2).op(Op.i32Shl).tee(this.lCs);
      c.mem(Op.i32Load, 2, CACHE_TAGS).get(this.lPc).op(Op.i32Ne).u8(Op.brIf).uleb(0);
      c.get(this.lCs).mem(Op.i32Load, 2, CACHE_VALS).tee(this.lNb).op(Op.i32Eqz).u8(Op.brIf).uleb(0);
      c.get(this.lNb).mem(Op.i32Load8u, 0, BVALID).op(Op.i32Eqz).u8(Op.brIf).uleb(0);
      c.get(this.lSa).get(this.lNb).mem(Op.i32Store, 2, 0);
      callNb();
      c.op(Op.end);
      this.ctl.pop();
    }
    c.get(P_CTX).get(this.lSa).mem(Op.i32Store, 2, C_LNK);
  }

  /** Hooks `__link(...)` statements (parsed as calls) into link(). */
  linkHook(): void {
    const call = this.call.bind(this);
    this.call = (e) => {
      const f = e.fn;
      if (f.k === 'id' && f.name === '__link') {
        const ind = e.args[2];
        this.link(e.args[0], e.args[1], ind.k === 'num' && ind.v !== 0);
        return T.V;
      }
      return call(e);
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Modules, the function table and the blocks.

/** Everything of a block module up to its code section. */
const BLOCK_HEAD = (() => {
  const b = new Bytes(256).bytes(MAGIC);
  const types = new Bytes()
    .uleb(7)
    .bytes([0x60, 3, I32, I32, I32, 1, I32]) // 0: block (ctx, limit, depth) -> cycles
    .bytes([0x60, 3, I32, F64, I32, 1, I32]) // 1: ld (a, cyc, spin) -> v
    .bytes([0x60, 4, I32, I32, F64, I32, 0]) // 2: st (a, v, cyc, spin)
    .bytes([0x60, 2, I32, I32, 0]) // 3: (i32, i32)
    .bytes([0x60, 2, I32, I32, 1, I32]) // 4: (i32, i32) -> i32
    .bytes([0x60, 1, I32, 0]) // 5: (i32)
    .bytes([0x60, 0, 0]); // 6: ()
  b.section(1, types);
  const fns: [string, number][] = [
    ['l32', 1],
    ['l16', 1],
    ['l8', 1],
    ['s32', 2],
    ['s16', 2],
    ['s8', 2],
    ['wr', 3],
    ['se', 3],
    ['tp', 4],
    ['bx', 5],
    ['sc', 3],
    ['ex', 6],
  ];
  const imp = new Bytes().uleb(2 + fns.length);
  imp.str('e').str('m').u8(2).u8(0).uleb(0);
  imp.str('e').str('t').u8(1).u8(0x70).u8(0).uleb(0);
  for (const [name, t] of fns) imp.str('e').str(name).u8(0).uleb(t);
  b.section(2, imp);
  b.section(3, new Bytes().uleb(1).uleb(0));
  b.section(7, new Bytes().uleb(1).str('f').u8(0).uleb(N_IMPORTS));
  return b.view().slice();
})();

/**
 * The shared runtime module: spin(ctx, target), CortexM0Core.spinCheck on the arena copy of the
 * core (its own detection state in the context), calling idle() to park the core.
 */
function runtimeBytes(): Uint8Array {
  const b = new Bytes(1024).bytes(MAGIC);
  b.section(1, new Bytes().uleb(2).bytes([0x60, 2, I32, I32, 0]).bytes([0x60, 0, 0]));
  const imp = new Bytes().uleb(2);
  imp.str('e').str('m').u8(2).u8(0).uleb(0);
  imp.str('e').str('idle').u8(0).uleb(1);
  b.section(2, imp);
  b.section(3, new Bytes().uleb(1).uleb(0));
  b.section(7, new Bytes().uleb(1).str('spin').u8(0).uleb(1));
  const c = new Code(1024);
  const CTX = 0;
  const PC = 1;
  const FL = 2;
  const flag = (off: number, sh: number) => c.get(CTX).mem(Op.i32Load, 2, off).i32(sh).op(Op.i32Shl);
  flag(C_N, 3);
  flag(C_Z, 2).op(Op.i32Or);
  flag(C_C, 1).op(Op.i32Or);
  flag(C_V, 0).op(Op.i32Or);
  c.set(FL);
  // A new loop, or I/O since last time: start over.
  c.get(PC).get(CTX).mem(Op.i32Load, 2, C_STARGET).op(Op.i32Ne);
  c.get(CTX).mem(Op.i32Load, 2, C_SPINIO).get(CTX).mem(Op.i32Load, 2, C_SMARK).op(Op.i32Ne).op(Op.i32Or);
  c.u8(Op.if).u8(VOID);
  c.get(CTX).get(PC).mem(Op.i32Store, 2, C_STARGET);
  c.get(CTX).get(CTX).mem(Op.i32Load, 2, C_SPINIO).mem(Op.i32Store, 2, C_SMARK);
  c.get(CTX).i32(0).mem(Op.i32Store, 2, C_SVALID);
  c.get(CTX).i32(0).mem(Op.i32Store, 2, C_SCOUNT);
  c.op(Op.return);
  c.op(Op.end);
  // Same registers and flags as the snapshot: count, and park on the fourth.
  c.get(CTX).mem(Op.i32Load, 2, C_SVALID);
  c.u8(Op.if).u8(VOID);
  c.get(CTX).mem(Op.i32Load, 2, C_SREGS + 60).get(FL).op(Op.i32Eq);
  for (let r = 0; r < 14; r += 2)
    c.get(CTX).mem(Op.i64Load, 3, r * 4).get(CTX).mem(Op.i64Load, 2, C_SREGS + r * 4).op(Op.i64Eq).op(Op.i32And);
  c.get(CTX).mem(Op.i32Load, 2, 56).get(CTX).mem(Op.i32Load, 2, C_SREGS + 56).op(Op.i32Eq).op(Op.i32And);
  c.u8(Op.if).u8(VOID);
  c.get(CTX).get(CTX).mem(Op.i32Load, 2, C_SCOUNT).i32(1).op(Op.i32Add).tee(PC).mem(Op.i32Store, 2, C_SCOUNT);
  c.get(PC).i32(4).op(Op.i32GeU);
  c.u8(Op.if).u8(VOID);
  c.get(CTX).i32(0).mem(Op.i32Store, 2, C_SCOUNT);
  c.get(CTX).i32(0).mem(Op.i32Store, 2, C_SVALID);
  c.u8(Op.call).uleb(0);
  c.op(Op.end);
  c.op(Op.return);
  c.op(Op.end);
  c.op(Op.end);
  // Take a snapshot.
  for (let r = 0; r < 14; r += 2) c.get(CTX).get(CTX).mem(Op.i64Load, 3, r * 4).mem(Op.i64Store, 2, C_SREGS + r * 4);
  c.get(CTX).get(CTX).mem(Op.i32Load, 2, 56).mem(Op.i32Store, 2, C_SREGS + 56);
  c.get(CTX).get(FL).mem(Op.i32Store, 2, C_SREGS + 60);
  c.get(CTX).i32(1).mem(Op.i32Store, 2, C_SVALID);
  c.get(CTX).i32(0).mem(Op.i32Store, 2, C_SCOUNT);
  c.op(Op.end);
  const body = new Bytes(c.n + 8).uleb(1).uleb(1).u8(I32).bytes(c.view());
  b.section(10, new Bytes(body.n + 8).uleb(1).uleb(body.n).bytes(body.view()));
  return b.view().slice();
}

/** Whether the engine validates return_call_indirect (the tail call proposal). */
const TAIL_CALLS = ((): boolean => {
  try {
    // (type (func)) (table 1 funcref) (func (return_call_indirect (type 0) (i32.const 0)))
    const m = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0, 4, 4, 1, 0x70, 0, 1];
    const body = [0, 0x41, 0, 0x13, 0, 0, 0x0b];
    m.push(10, body.length + 2, 1, body.length, ...body);
    return WebAssembly.validate(new Uint8Array(m));
  } catch {
    return false;
  }
})();

function moduleBytes(code: Code, localTypes: number[], hints: [number, number][] = []): Uint8Array {
  const body = new Bytes(code.n + localTypes.length * 2 + 16);
  // Locals, run-length grouped by type.
  const runs: [number, number][] = [];
  for (const t of localTypes) {
    const last = runs[runs.length - 1];
    if (last && last[1] === t) last[0]++;
    else runs.push([1, t]);
  }
  body.uleb(runs.length);
  for (const [n, t] of runs) body.uleb(n).u8(t);
  const at = body.n;
  body.bytes(code.view());
  const sec = new Bytes(body.n + 8).uleb(1).uleb(body.n).bytes(body.view());
  const out = new Bytes(BLOCK_HEAD.length + sec.n + hints.length * 6 + 64).bytes(BLOCK_HEAD);
  if (hints.length) {
    // Branch hints (offsets from the start of the function body, local declarations included).
    const h = new Bytes(hints.length * 6 + 40).str('metadata.code.branch_hint').uleb(1).uleb(N_IMPORTS);
    h.uleb(hints.length);
    for (const [off, v] of hints) h.uleb(at + off).uleb(1).u8(v);
    out.section(0, h);
  }
  return out.section(10, sec).view();
}

/** An M33 block whose `valid` also drops its wasm function (see WasmBackend.release). */
export class RpBlock implements Block {
  fn: BlockFn | null = null;
  succPc = -1;
  succ: Block | null = null;
  succPc2 = -1;
  succ2: Block | null = null;
  /** Table index of its wasm function (0: none). */
  idx = 0;
  /** Entries of its JavaScript function, and what compiles it to wasm once hot (M33Jit.promote). */
  hits = 0;
  wsrc: WasmSource | null = null;
  private live = true;

  constructor(
    readonly start: number,
    public spans: number[],
    public serial: number,
    private readonly w: WasmBackend | null,
  ) {}

  get valid() {
    return this.live;
  }
  set valid(on: boolean) {
    if (!on) this.wsrc = null;
    if (!on && this.idx !== 0) this.w!.release(this);
    this.live = on;
  }
}

/** Pieces of a block's source for the wasm compiler (M33Jit.gen). */
export interface WasmSource {
  /** The function body (no `function` header, braces or prologue constants). */
  body: string;
  links: number;
  sides: number;
}

export class WasmBackend {
  static enabled = true;
  /** Marks slow paths unlikely in a branch hint section (see WGen.hints). */
  static branchHints = true;
  /**
   * Links are tail calls when the engine has them: chains then run to the cycle limit without
   * growing the stack, instead of unwinding every CHAIN_DEPTH blocks.
   */
  static tailCalls = TAIL_CALLS;
  /** Rethrow compile errors (tests). */
  static debug = false;
  /** Compile time by phase (ms), when set. */
  static timing: { parse: number; gen: number; module: number; instance: number; bytes: number } | null = null;

  readonly table = new WebAssembly.Table({ element: 'anyfunc', initial: 1024 });
  private readonly free: number[] = [];
  private nextIdx = 1;
  private linkTop = LINKS;
  private sideTop = SIDES;
  private readonly imports: WebAssembly.Imports;
  private readonly i32: Int32Array;
  private readonly u8: Uint8Array;
  private readonly f64: Float64Array;
  /** The cores' blTaken hooks when the backend was made (the do-nothing defaults). */
  private readonly blDefault: unknown[];
  /** The core whose block is running (imports act on it). */
  private wcore: CortexM33Core | null = null;
  compiled = 0;
  failed = 0;
  /** Why blocks stayed in JavaScript, for statistics. */
  readonly failures = new Map<string, number>();

  constructor(
    private readonly host: WasmHost,
    private readonly rp: RP2350,
    readonly arena: RpArena,
  ) {
    this.i32 = arena.i32;
    this.u8 = arena.u8;
    this.f64 = arena.f64;
    this.blDefault = [rp.core0.blTaken, rp.core1.blTaken];
    this.i32.fill(-1, CACHE_TAGS >> 2, (CACHE_TAGS >> 2) + (1 << CACHE_BITS));
    const h = host;
    const run = <R>(f: (core: CortexM33Core) => R): R => {
      const core = this.wcore!;
      this.out(core);
      const r = f(core);
      this.in(core);
      return r;
    };
    // Bus accesses only read and change these (the cycle count comes as an argument).
    const i32 = this.i32;
    const f64 = this.f64;
    const bus = <R>(f: (core: CortexM33Core) => R): R => {
      const core = this.wcore!;
      const b = (core.index * CTX_SIZE) >> 2;
      core.spinIo = i32[b + (C_SPINIO >> 2)];
      core.waiting = i32[b + (C_WAIT >> 2)] !== 0;
      core.interruptsUpdated = i32[b + (C_IRQ >> 2)] !== 0;
      const r = f(core);
      i32[b + (C_SPINIO >> 2)] = core.spinIo;
      i32[b + (C_WAIT >> 2)] = core.waiting ? 1 : 0;
      i32[b + (C_IRQ >> 2)] = core.interruptsUpdated ? 1 : 0;
      f64[(b << 2) + C_CYC >> 3] = core.cycles;
      this.xip();
      return r;
    };
    // JavaScript blocks run the spin check on the same arena state as compiled ones, so a loop
    // is detected the same way whichever kind of block runs it (CortexM0Core.spinCheck).
    for (const core of [rp.core0, rp.core1]) {
      const b = (core.index * CTX_SIZE) >> 2;
      const S = b + (C_SREGS >> 2);
      core.spinCheck = (target: number) => {
        const flags = (core.N ? 8 : 0) | (core.Z ? 4 : 0) | (core.C ? 2 : 0) | (core.V ? 1 : 0);
        const io = core.spinIo | 0;
        if ((target | 0) !== i32[b + (C_STARGET >> 2)] || io !== i32[b + (C_SMARK >> 2)]) {
          i32[b + (C_STARGET >> 2)] = target;
          i32[b + (C_SMARK >> 2)] = io;
          i32[b + (C_SVALID >> 2)] = 0;
          i32[b + (C_SCOUNT >> 2)] = 0;
          return;
        }
        if (i32[b + (C_SVALID >> 2)] !== 0) {
          let same = i32[S + 15] === flags;
          for (let i = 0; same && i < 15; i++) same = i32[b + i] === i32[S + i];
          if (same) {
            if (++i32[b + (C_SCOUNT >> 2)] >= 4) {
              i32[b + (C_SCOUNT >> 2)] = 0;
              i32[b + (C_SVALID >> 2)] = 0;
              rp.idleSpin(core);
            }
            return;
          }
        }
        for (let i = 0; i < 15; i++) i32[S + i] = i32[b + i];
        i32[S + 15] = flags;
        i32[b + (C_SVALID >> 2)] = 1;
        i32[b + (C_SCOUNT >> 2)] = 0;
      };
    }
    const rt = new WebAssembly.Instance(new WebAssembly.Module(runtimeBytes() as BufferSource), {
      e: { m: arena.memory, idle: () => run((c) => rp.idleSpin(c)) },
    });
    this.imports = {
      e: {
        m: arena.memory,
        t: this.table,
        l32: (a: number, cyc: number, spin: number) => bus((c) => h.ld32(c, a, cyc, spin)),
        l16: (a: number, cyc: number, spin: number) => bus((c) => h.ld16(c, a, cyc, spin)),
        l8: (a: number, cyc: number, spin: number) => bus((c) => h.ld8(c, a, cyc, spin)),
        s32: (a: number, v: number, cyc: number, spin: number) => bus((c) => h.st32(c, a, v, cyc, spin)),
        s16: (a: number, v: number, cyc: number, spin: number) => bus((c) => h.st16(c, a, v, cyc, spin)),
        s8: (a: number, v: number, cyc: number, spin: number) => bus((c) => h.st8(c, a, v, cyc, spin)),
        wr: (o: number, n: number) => h.written(o, n),
        se: (idx: number, pc: number) => {
          const b = this.blocks[idx];
          if (b) h.sideExit(b, pc >>> 0);
        },
        tp: (addr: number, deadline: number) => (run((c) => h.timerPark(c, addr, deadline)) ? 1 : 0),
        bx: (v: number) => run((c) => c.jitBX(v >>> 0)),
        sc: rt.exports.spin,
        ex: () => run((c) => c.executeInstruction()),
      },
    };
  }

  /** Blocks by table index. */
  readonly blocks: (RpBlock | null)[] = [null];

  /** Mirrors the core's state into its arena context (and the XIP window). */
  in(core: CortexM33Core) {
    const i = this.i32;
    const b = (core.index * CTX_SIZE) >> 2;
    i[b + (C_N >> 2)] = core.N ? 1 : 0;
    i[b + (C_Z >> 2)] = core.Z ? 1 : 0;
    i[b + (C_C >> 2)] = core.C ? 1 : 0;
    i[b + (C_V >> 2)] = core.V ? 1 : 0;
    i[b + (C_SPINIO >> 2)] = core.spinIo;
    i[b + (C_EXCL >> 2)] = (core as unknown as { exclusive: boolean }).exclusive ? 1 : 0;
    i[b + (C_WAIT >> 2)] = core.waiting ? 1 : 0;
    i[b + (C_IRQ >> 2)] = core.interruptsUpdated ? 1 : 0;
    this.f64[(core.index * CTX_SIZE + C_CYC) >> 3] = core.cycles;
    this.xip();
  }

  private xLim = -1;
  private xShift = -1;

  /** Refreshes the XIP direct window the inline flash loads use. */
  xip() {
    const q = this.rp.qmi;
    const lim = q.directLimit;
    if (lim === this.xLim && q.directShift === this.xShift) return;
    this.xLim = lim;
    this.xShift = q.directShift;
    const i = this.i32;
    i[G_DLIM4 >> 2] = lim > 3 ? lim - 3 : 0;
    i[G_DLIM2 >> 2] = lim > 1 ? lim - 1 : 0;
    i[G_DLIM1 >> 2] = lim;
    i[G_DSHIFT >> 2] = q.directShift;
  }

  /** Copies the arena context back into the core. */
  out(core: CortexM33Core) {
    const i = this.i32;
    const b = (core.index * CTX_SIZE) >> 2;
    core.N = i[b + (C_N >> 2)] !== 0;
    core.Z = i[b + (C_Z >> 2)] !== 0;
    core.C = i[b + (C_C >> 2)] !== 0;
    core.V = i[b + (C_V >> 2)] !== 0;
    core.spinIo = i[b + (C_SPINIO >> 2)];
    (core as unknown as { exclusive: boolean }).exclusive = i[b + (C_EXCL >> 2)] !== 0;
    core.waiting = i[b + (C_WAIT >> 2)] !== 0;
    core.interruptsUpdated = i[b + (C_IRQ >> 2)] !== 0;
    core.cycles = this.f64[(core.index * CTX_SIZE + C_CYC) >> 3];
  }

  /** Compiles `src` for `block`; null (and the block keeps JavaScript) if it cannot. */
  build(block: RpBlock, src: WasmSource): BlockFn | null {
    if (!WasmBackend.enabled) return null;
    const idx = this.free.pop() ?? this.nextIdx++;
    if (idx >= MAX_BLOCKS) {
      this.nextIdx--;
      return null;
    }
    if (idx >= this.table.length) this.table.grow(Math.min(this.table.length, MAX_BLOCKS - this.table.length));
    const linkBase = this.alloc('link', src.links * 4);
    const sideBase = this.alloc('side', src.sides * 4);
    let run: (ctx: number, limit: number, d: number) => number;
    try {
      const T = WasmBackend.timing;
      let t = T ? performance.now() : 0;
      const prog = new Parser(src.body).program();
      if (T) T.parse += -t + (t = performance.now());
      const blHook = this.rp.core0.blTaken !== this.blDefault[0] || this.rp.core1.blTaken !== this.blDefault[1];
      const g = new WGen(prog, idx, linkBase, sideBase, blHook, WasmBackend.tailCalls);
      g.linkHook();
      const code = g.run();
      const bytes = moduleBytes(code, g.localTypes(), WasmBackend.branchHints ? g.hints : []);
      if (T) T.gen += -t + (t = performance.now());
      const mod = new WebAssembly.Module(bytes as BufferSource);
      if (T) T.module += -t + (t = performance.now());
      const inst = new WebAssembly.Instance(mod, this.imports);
      if (T) {
        T.instance += performance.now() - t;
        T.bytes += bytes.length;
      }
      run = inst.exports.f as typeof run;
    } catch (e) {
      this.free.push(idx);
      this.failed++;
      const why = (e instanceof Unsupported ? e.message : String(e)).replace(/\d+/g, 'N');
      this.failures.set(why, (this.failures.get(why) ?? 0) + 1);
      if (WasmBackend.debug && !(e instanceof Unsupported)) throw e;
      return null;
    }
    this.table.set(idx, run as unknown as WebAssembly.ExportValue);
    this.i32[(BSTART >> 2) + idx] = block.start | 0;
    this.u8[BVALID + idx] = 1;
    this.blocks[idx] = block;
    block.idx = idx;
    this.compiled++;
    const i32 = this.i32;
    const tail = WasmBackend.tailCalls;
    return ((core: CortexM33Core, limit: number, d = 0) => {
      this.in(core);
      this.wcore = core;
      const ctx = core.index * CTX_SIZE;
      i32[(ctx + C_LNK) >> 2] = 0;
      const r = run(ctx, limit > 0x7fffffff ? 0x7fffffff : limit, tail ? 0 : d);
      this.out(core);
      this.host.wlnk = i32[(ctx + C_LNK) >> 2];
      return r;
    }) as unknown as BlockFn;
  }

  /** Bump-allocates `n` zeroed bytes of link slots or side counters (wrapping around). */
  private alloc(kind: 'link' | 'side', n: number) {
    const end = kind === 'link' ? LINKS_END : SIDES_END;
    let at = kind === 'link' ? this.linkTop : this.sideTop;
    if (at + n > end) at = kind === 'link' ? LINKS : SIDES;
    this.u8.fill(0, at, at + n);
    if (kind === 'link') this.linkTop = at + n;
    else this.sideTop = at + n;
    return at;
  }

  /** Step() found `b` after an exit through the link slot at `slot`: link it there. */
  linkTo(slot: number, b: Block) {
    const idx = (b as RpBlock).idx;
    if (!idx) return;
    this.i32[slot >> 2] = idx;
    this.cache(b.start, idx);
  }

  private cache(pc: number, idx: number) {
    const s = (pc >>> 1) & ((1 << CACHE_BITS) - 1);
    this.i32[(CACHE_TAGS >> 2) + s] = pc | 0;
    this.i32[(CACHE_VALS >> 2) + s] = idx;
  }

  /** Drops block `b`'s function: unlinks it everywhere (slots check BVALID) and frees its index. */
  release(b: RpBlock) {
    const idx = b.idx;
    b.idx = 0;
    this.u8[BVALID + idx] = 0;
    const s = (b.start >>> 1) & ((1 << CACHE_BITS) - 1);
    if (this.i32[(CACHE_VALS >> 2) + s] === idx) {
      this.i32[(CACHE_TAGS >> 2) + s] = -1;
      this.i32[(CACHE_VALS >> 2) + s] = 0;
    }
    this.table.set(idx, null);
    this.blocks[idx] = null;
    this.free.push(idx);
  }
}
