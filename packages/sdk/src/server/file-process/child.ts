/**
 * The side of the process one file is read in (`process.ts` starts it on its own entry): it takes its job from its
 * input, does it, writes the answer to its own pipe and ends. A thread beside the reading watches what the heap limit
 * doesn't: all the memory the process holds (bytes and decoders are outside the heap), the time, and whether the
 * process that started it is still there. The reading can be deep in one call then, so that thread ends the process.
 */
import { createWriteStream, writeFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { FrameReader, frameOf } from './frame.ts';
import type { FileAnswer } from './process.ts';
import { ANSWER_PIPE, OVER_MEMORY, READY, type ChildSettings } from './role.ts';

/** The watching thread: plain script, so it starts without a loader. */
const WATCH = `
const { workerData: { parent, time, memory, over } } = require('node:worker_threads');
const { writeSync } = require('node:fs');
const end = () => { process.kill(process.pid, 'SIGKILL'); };
const until = Date.now() + time;
const here = () => { try { process.kill(parent, 0); return process.platform === 'win32' || process.ppid === parent; } catch (error) { return error.code === 'EPERM'; } };
setInterval(() => {
  if (process.memoryUsage.rss() > memory) { try { writeSync(2, over + '\\n'); } catch {} end(); }
  else if (Date.now() > until || !here()) { end(); }
}, 100);
`;

function watch({ parent, time, memoryMb }: ChildSettings): void {
  // where the kernel ends a process for want of memory, it should be this one, not the one that started it
  try { if (process.platform === 'linux') { writeFileSync('/proc/self/oom_score_adj', '1000'); } } catch { /* it picks for itself */ }
  const thread = new Worker(WATCH, { eval: true, execArgv: [], workerData: { parent, time, memory: memoryMb * 1024 * 1024, over: OVER_MEMORY } });
  thread.unref();
}

/** What a job that failed answers. V8 says so as a `RangeError` when a text or a piece of memory can't be made that large, or something in the file is nested too deep. */
function failed(error: unknown): FileAnswer {
  const { name, message } = error instanceof Error ? error : new Error(String(error));
  const kind: unknown = Reflect.get(Object(error), 'kind');
  return { ok: false, error: {
    name, message, ...(typeof kind === 'string' ? { kind } : {}),
    ...(error instanceof RangeError && /allocation|call stack|invalid (string|array|typed array) length/i.test(message) ? { why: 'memory' } : {}),
  } };
}

/** Do the one job this process was started for; `run` does it. */
export function serveFileJob(settings: ChildSettings, run: (job: unknown) => Promise<unknown>): void {
  watch(settings);
  const answers = createWriteStream('', { fd: ANSWER_PIPE });
  // from here on it is the file that breaks it
  answers.write(READY);
  const answer = (value: FileAnswer) => {
    const parts = frameOf(value);
    if ((parts[1]?.length ?? 0) > settings.answer.json) { answer({ ok: false, error: { name: 'FrameTooBig', message: '', why: 'too-big' } }); return; }
    for (const part of parts) { answers.write(part); }
    answers.end(() => { process.exit(0); });
  };
  const frame = new FrameReader(settings.job);
  let started = false;
  process.stdin.on('data', (chunk: Buffer) => {
    if (started) { return; }
    const job = frame.push(chunk);
    if (job === undefined) { return; }
    started = true;
    // an answer that can't be written as text (too long for V8) is a failure too
    Promise.resolve(job.value).then(run).then((value) => { answer({ ok: true, value }); }).catch((error: unknown) => { answer(failed(error)); });
  });
  // the input stays open as long as the answer is wanted
  process.stdin.on('close', () => { process.exit(1); });
}
