/** An entry whose reader breaks by the name of the job it is given, each in a way a file could; any other is answered. */
import { fileRole, serveFileJob } from '../index.ts';

const held: unknown[] = [];
const BREAKS: Readonly<Record<string, () => unknown>> = {
  // V8 ends the whole process when the heap runs out in a call of its own, which a worker thread's limit doesn't change
  json: (): unknown => JSON.parse(`[${'{"a":[1,2]},'.repeat(12_000_000)}1]`),
  heap: () => { for (;;) { held.push({ x: held.length, y: [1, 2, 3] }); } },
  // outside the heap, where its limit doesn't reach
  bytes: () => { for (;;) { held.push(Buffer.alloc(32 * 1024 * 1024, 1)); } },
  // a file nested deeper than its reader can follow
  deep: function deep(): unknown { return [deep()]; },
  length: () => 'x'.repeat(2 ** 30),
  crash: () => { process.abort(); },
  exit: () => process.exit(7),
  hang: () => { for (;;) { /* never done */ } },
  refuse: () => { throw Object.assign(new Error('It is damaged.'), { name: 'DocumentError', kind: 'Damaged' }); },
};

const settings = fileRole();
if (settings !== undefined) {
  serveFileJob(settings, (job) => {
    // what a library prints is no part of the answer
    console.log('reading');
    if (typeof job === 'string') { BREAKS[job]?.(); }
    return Promise.resolve(job);
  });
}
