/**
 * An entry like the system's whose reader breaks by the name of the file it is given, each in a way a hostile file
 * could; any other file is read as always.
 */
import { serveFileJob } from '../child.ts';
import { runFileJob } from '../jobs.ts';
import { ChildSettings, FILE_ROLE } from '../role.ts';

const held: unknown[] = [];
const BREAKS: Readonly<Record<string, () => unknown>> = {
  // V8 ends the whole process when the heap runs out in a call of its own, which a worker thread's limit doesn't change
  'json.rtf': (): unknown => JSON.parse(`[${'{"a":[1,2]},'.repeat(12_000_000)}1]`),
  'heap.rtf': () => { for (;;) { held.push({ x: held.length, y: [1, 2, 3] }); } },
  // outside the heap, where its limit doesn't reach
  'bytes.rtf': () => { for (;;) { held.push(Buffer.alloc(32 * 1024 * 1024, 1)); } },
  'crash.rtf': () => { process.abort(); },
  'exit.rtf': () => process.exit(7),
  'hang.rtf': () => { for (;;) { /* never done */ } },
  'length.rtf': () => 'x'.repeat(2 ** 30),
};

if (process.argv[2] === FILE_ROLE) {
  serveFileJob(ChildSettings.parse(JSON.parse(process.argv[3] ?? '')), async (job) => {
    // what a library prints is no part of the answer
    console.log('reading');
    if (job.job === 'read') { BREAKS[job.name]?.(); }
    return runFileJob(job);
  });
}
