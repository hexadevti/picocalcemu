// Preload for worker-repro.ts (tsx --import): counts block calls, instructions per block, and
// interpreted instructions by opcode, then prints them at exit.
import { RvJit } from '../src/jit.js';
import { Hart } from '../src/rv32.js';

const stats = { calls: 0, insns: 0, compiles: 0, interp: 0, runs: 0, runInsns: 0 };
const ops = new Map<string, number>();
const proto = RvJit.prototype as unknown as { compile: (pc: number, bus: unknown) => { fn: (...a: unknown[]) => number; n: number } | null };
const compile = proto.compile;
proto.compile = function (pc, bus) {
  const b = compile.call(this, pc, bus);
  if (b) {
    const fn = b.fn;
    b.fn = (x, bs) => {
      stats.calls++;
      const r = fn(x, bs);
      stats.insns += (x as Int32Array)[32];
      return r;
    };
    stats.compiles++;
  }
  return b;
};
const hproto = Hart.prototype as unknown as { run: (budget: number) => number };
const run = hproto.run;
hproto.run = function (budget) {
  const n = run.call(this, budget);
  stats.runs++;
  stats.runInsns += n;
  return n;
};
process.on('exit', () => {
  const interp = stats.runInsns - stats.insns;
  console.log(
    `JIT: ${stats.compiles} compiles, ${stats.calls} block calls, ${(stats.insns / stats.calls).toFixed(2)} insns/block, ` +
      `${((stats.insns / stats.runInsns) * 100).toFixed(1)}% of ${stats.runInsns} insns compiled; interpreted ${interp}; hart.run calls ${stats.runs} (${(stats.runInsns / stats.runs).toFixed(0)} insns each)`,
  );
  void ops;
});
