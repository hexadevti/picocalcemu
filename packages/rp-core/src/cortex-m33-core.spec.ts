/**
 * Differential tests for the Cortex-M33 core. The fixtures (test-fixtures/m33-diff.json.gz) are
 * instruction snippets assembled with arm-none-eabi-as and run with random inputs on Unicorn's
 * Cortex-M33 model (scripts/m33-diff/gen.py); each case is replayed here and the final register,
 * flag, FP and memory state compared.
 */
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { CortexM33Core } from './cortex-m33-core.js';
import type { RP2040 } from './rp2040.js';

interface Case {
  asm: string;
  code: string;
  pre: number;
  n: number;
  r: number[];
  sp: number;
  lr: number;
  xpsr: number;
  s: number[] | null;
  fpscr: number;
  out: { r: number[]; sp: number; lr: number; pc: number; xpsr: number; s: number[]; fpscr: number; mem: [number, number][] };
}
interface Fixture {
  entry: number;
  ram: number;
  ramSize: number;
  cases: Case[];
}

const fixture: Fixture = JSON.parse(
  gunzipSync(readFileSync(new URL('../test-fixtures/m33-diff.json.gz', import.meta.url))).toString('utf8'),
);

const pattern = (k: number) => (Math.imul(k, 0x9e3779b1) ^ 0x5bd1e995) >>> 0;

class TestMemory {
  readonly code = new Uint8Array(0x10000);
  readonly ram: Uint8Array;
  readonly ramWords: Uint32Array;
  constructor(readonly codeBase: number, readonly ramBase: number, ramSize: number) {
    this.ramWords = new Uint32Array(ramSize / 4);
    for (let k = 0; k < this.ramWords.length; k++) this.ramWords[k] = pattern(k);
    this.ram = new Uint8Array(this.ramWords.buffer);
  }
  private loc(addr: number): [Uint8Array, number] {
    addr >>>= 0;
    if (addr >= this.ramBase && addr < this.ramBase + this.ram.length) return [this.ram, addr - this.ramBase];
    if (addr >= this.codeBase && addr < this.codeBase + this.code.length) return [this.code, addr - this.codeBase];
    throw new Error(`unmapped access 0x${addr.toString(16)}`);
  }
  readUint8(addr: number) {
    const [m, o] = this.loc(addr);
    return m[o];
  }
  readUint16(addr: number) {
    return this.readUint8(addr) | (this.readUint8(addr + 1) << 8);
  }
  readUint32(addr: number) {
    return (this.readUint16(addr) | (this.readUint16(addr + 2) << 16)) >>> 0;
  }
  writeUint8(addr: number, v: number) {
    const [m, o] = this.loc(addr);
    m[o] = v;
  }
  writeUint16(addr: number, v: number) {
    this.writeUint8(addr, v & 0xff);
    this.writeUint8(addr + 1, (v >>> 8) & 0xff);
  }
  writeUint32(addr: number, v: number) {
    this.writeUint16(addr, v & 0xffff);
    this.writeUint16(addr + 2, v >>> 16);
  }
  logger = { warn() {}, error() {}, info() {}, debug() {} };
  onBreak() {}
}

const hex = (v: number) => '0x' + (v >>> 0).toString(16).padStart(8, '0');

function runCase(c: Case) {
  const codeBase = 0x10000000;
  const mem = new TestMemory(codeBase, fixture.ram, fixture.ramSize);
  const bytes = Buffer.from(c.code, 'hex');
  mem.code.set(bytes, fixture.entry - c.pre - codeBase);
  const core = new CortexM33Core(mem as unknown as RP2040);
  const faults: string[] = [];
  core.onFault = (_core, exc, pc) => faults.push(`fault ${exc} at ${hex(pc)}`);
  for (let i = 0; i < 13; i++) core.registers[i] = c.r[i];
  core.SP = c.sp;
  core.LR = c.lr;
  core.PC = fixture.entry;
  core.APSR = c.xpsr;
  if (c.s) core.s.set(c.s);
  core.FPSCR = c.fpscr;
  core.FPCA = true;
  for (let i = 0; i < c.n; i++) core.executeInstruction();

  const got: Record<string, string> = {};
  const want: Record<string, string> = {};
  const cmp = (name: string, a: number, b: number) => {
    if (a >>> 0 !== b >>> 0) {
      got[name] = hex(a);
      want[name] = hex(b);
    }
  };
  for (let i = 0; i < 13; i++) cmp(`r${i}`, core.registers[i], c.out.r[i]);
  cmp('sp', core.SP, c.out.sp);
  cmp('lr', core.LR, c.out.lr);
  cmp('pc', core.PC, c.out.pc);
  cmp('apsr', core.APSR & 0xf80f0000, c.out.xpsr);
  if (c.s) {
    for (let i = 0; i < 32; i++) cmp(`s${i}`, core.s[i], c.out.s[i]);
    cmp('fpscr', core.FPSCR, c.out.fpscr);
  }
  const memDiff: [number, number][] = [];
  for (let k = 0; k < mem.ramWords.length; k++) {
    if (mem.ramWords[k] !== pattern(k)) memDiff.push([fixture.ram + 4 * k, mem.ramWords[k]]);
  }
  const memGot = memDiff.map(([a, v]) => `${hex(a)}=${hex(v)}`).join(' ');
  const memWant = c.out.mem.map(([a, v]) => `${hex(a)}=${hex(v)}`).join(' ');
  if (memGot !== memWant) {
    got.mem = memGot;
    want.mem = memWant;
  }
  if (faults.length) got.faults = faults.join(', ');
  return { got, want };
}

const byAsm = new Map<string, Case[]>();
for (const c of fixture.cases) {
  const list = byAsm.get(c.asm) ?? [];
  list.push(c);
  byAsm.set(c.asm, list);
}

describe('Cortex-M33 against Unicorn', () => {
  for (const [asm, cases] of byAsm) {
    it(asm.replace(/\n/g, '; '), () => {
      for (const c of cases) {
        const { got, want } = runCase(c);
        if (Object.keys(got).length || Object.keys(want).length) {
          const inputs = `r=${c.r.map(hex).join(',')} apsr=${hex(c.xpsr)} fpscr=${hex(c.fpscr)}` +
            (c.s ? ` s=${c.s.map(hex).join(',')}` : '');
          expect({ got, inputs }).toEqual({ got: want, inputs });
        }
      }
    });
  }
});
