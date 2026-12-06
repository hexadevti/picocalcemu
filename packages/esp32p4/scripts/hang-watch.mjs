// Preload (tsx --import) that starts a watchdog thread: after HANG_MS it pauses the main thread
// through the inspector and prints its stack and the locals of the top frames.
// The main script must yield to the event loop once at start so the thread can start.
import { Worker } from 'node:worker_threads';

const ms = Number(process.env.HANG_MS ?? 8000);
const src = String.raw`
const { Session } = require('node:inspector');
const { workerData } = require('node:worker_threads');
const fs = require('node:fs');
const NL = String.fromCharCode(10);
const s = new Session();
s.connectToMainThread();
const post = (m, p) => new Promise((r, j) => s.post(m, p || {}, (e, res) => (e ? j(e) : r(res))));
process.on('unhandledRejection', (e) => fs.writeSync(2, 'watch err ' + e + NL));
setTimeout(async () => {
  fs.writeSync(2, 'watchdog pausing' + NL);
  s.on('Debugger.paused', async (ev) => {
    const frames = ev.params.callFrames;
    const lines = frames.slice(0, 25).map((f) => f.functionName + ' ' + f.url.replace(/^.*packages[\\/]/, '') + ':' + (f.location.lineNumber + 1));
    fs.writeSync(2, '=== HANG STACK ===' + NL + lines.join(NL) + NL);
    for (const f of frames.slice(0, 4)) {
      for (const sc of f.scopeChain.filter((x) => x.type === 'local')) {
        const props = await post('Runtime.getProperties', { objectId: sc.object.objectId, ownProperties: true });
        fs.writeSync(2, '  locals of ' + f.functionName + ': ' + props.result.slice(0, 25).map((p) => p.name + '=' + (p.value ? (p.value.value !== undefined ? p.value.value : p.value.description) : '?')).join(', ') + NL);
      }
    }
    process.exit(0);
  });
  await post('Debugger.enable');
  await post('Debugger.pause');
}, workerData);
`;
new Worker(src, { eval: true, workerData: ms }).unref();
