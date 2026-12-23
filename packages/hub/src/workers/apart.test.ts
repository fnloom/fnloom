/**
 * Word, Excel and PDF files stay out of the hub's process by every way a task can come to it: a small file, no worker
 * connected, workers switched off, the pool paused, a busy worker, and a worker that went away with the file. Each is
 * read in a real process of its own; one that takes more memory than it may ends that process alone (this one, the
 * hub's side, reads the next), and is remembered until someone asks for it again.
 */
import { createHash } from 'node:crypto';
import { memoryPubSub, memoryQueue, memoryStore } from '@ayepi/work';
import { FileProcessError, type FileJobs, type FileProcess } from '@fnloom/sdk/server/file-process';
import { pdfFile, wordFile, workbookFile } from '@fnloom/sdk/server/documents/testing';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { memoryLog } from '../testing.ts';
import { hubFileProcess } from './apart.ts';
import { WorkerLost, WorkerTimedOut, type DispatchResult, type WorkerBroker } from './broker.ts';
import { workersEnv } from './env.ts';
import { HubTasks, type HubTasksOptions } from './hub-tasks.ts';
import { HUB_TASKS } from './tasks.ts';

/** Any text that says this. */
const saying = (words: RegExp): unknown => expect.stringMatching(words);

const LINE = 'A line of ordinary text, long enough to be a sentence in a report.';
const FILES = {
  docx: { fine: wordFile(['Hello there']), large: () => wordFile(Array.from({ length: 80_000 }, (_, i) => `${i} ${LINE}`)) },
  excel: { fine: workbookFile({ A: [['name'], ['Hello there']] }), large: () => workbookFile({ A: Array.from({ length: 200_000 }, (_, i) => [i, LINE, `${i} ${LINE}`]) }) },
  pdf: { fine: pdfFile([['Hello there']]), large: () => pdfFile(Array.from({ length: 50 }, (_, p) => Array.from({ length: 8_000 }, (_line, i) => `${p} ${i} ${LINE}`))) },
};
const convert = (type: string) => ({ type, location: `hub://resources/a.${type}`, name: `a.${type}`, maxRows: 100 });
const hashOf = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** One reader for every test (its processes are what is under test), with little memory. */
const files: FileProcess = hubFileProcess({ heapMb: 128 });
const shared: FileJobs & { close(): void } = { run: (job, signal) => files.run(job, signal), close: () => undefined };
afterAll(() => { files.close(); });

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

type Run = () => Promise<DispatchResult | undefined>;

/** A hub's tasks over a broker whose worker does as told (none: workers off), on ports that can outlive it. */
function hub(run: Run | undefined, options: Partial<HubTasksOptions> = {}, ports = { queue: memoryQueue(), store: memoryStore(), pubsub: memoryPubSub() }) {
  const { log } = memoryLog();
  const calls = { broker: 0 };
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the members HubTasks reads of its broker
  const broker = run === undefined ? undefined : { refused: 0, slots: () => ({ total: 1, used: 0 }), adopt: () => undefined, run: () => { calls.broker += 1; return run(); } } as unknown as WorkerBroker;
  const kept = new Map<string, Uint8Array>();
  const content = {
    put: (bytes: Uint8Array) => { kept.set(hashOf(bytes), bytes); return Promise.resolve({ hash: hashOf(bytes) }); },
    bytes: (hash: string) => { const found = kept.get(hash); return found === undefined ? Promise.reject(new Error('none')) : Promise.resolve(found); },
  };
  const dead = memoryQueue();
  const tasks = new HubTasks({
    ports, content, broker, settings: { ...workersEnv.parse(), poll: 10 }, enabled: () => true, log, boot: 'boot', dead, apart: shared, ...options,
  });
  tasks.start();
  cleanups.push(() => tasks.stop());
  return { tasks, calls, content, ports };
}

const lost: Run = () => Promise.reject(new WorkerLost('the worker went away'));
/** The ways a file comes to the hub's side: what the broker does, and the hub's options. */
const ROUTES: Readonly<Record<string, readonly [Run | undefined, Partial<HubTasksOptions>]>> = {
  'a small file with no worker connected, or none free in time': [() => Promise.resolve(undefined), {}],
  'workers off (FNLOOM_WORKERS=off)': [undefined, {}],
  'workers switched off by the admin': [lost, { enabled: () => false }],
  'a paused pool': [lost, { paused: () => true }],
  'a worker that went away with it': [lost, {}],
  'a worker that never finished': [() => Promise.reject(new WorkerTimedOut('too long')), {}],
};

/** That nothing of a task ran here: every task's code is watched. */
function watched() {
  const ran: string[] = [];
  const def = HUB_TASKS.get('hub/convert');
  if (def === undefined) throw new Error('no convert task');
  // eslint-disable-next-line @typescript-eslint/unbound-method -- put back as it was
  const { run } = def;
  def.run = (...args) => { ran.push('hub/convert'); return run.apply(def, args); };
  cleanups.push(() => { def.run = run; return Promise.resolve(); });
  return ran;
}

describe('a packed file is never read in the hub', { timeout: 300_000 }, () => {
  it.each(Object.keys(ROUTES))('by way of %s: one that breaks its reader is refused, the next is read', async (route) => {
    const [run, options] = ROUTES[route] ?? [undefined, {}];
    const ran = watched();
    const { tasks } = hub(run, options);
    const broken = tasks.run('hub/convert', convert('docx'), { priority: 'interactive', bytes: [FILES.docx.large()] });
    await expect(broken).rejects.toMatchObject({ name: 'TaskFailed', kind: 'Poison', message: saying(/more memory/) });
    const next = await tasks.run('hub/convert', convert('docx'), { priority: 'interactive', bytes: [FILES.docx.fine] });
    expect(new TextDecoder().decode(next.blobs[0]?.bytes)).toContain('Hello there');
    expect(next.ranOn).toBe('hub');
    expect(ran).toEqual([]);
  });

  it.each(['excel', 'pdf'] as const)('whichever it is (%s)', async (type) => {
    const ran = watched();
    const { tasks } = hub(undefined);
    await expect(tasks.run('hub/convert', convert(type), { bytes: [FILES[type].large()] })).rejects.toMatchObject({ kind: 'Poison' });
    // named as something else: its bytes say what it is
    const renamed = await tasks.run('hub/convert', { ...convert('html'), name: 'page.html' }, { bytes: [FILES[type].fine] });
    expect(renamed.ranOn).toBe('hub');
    const pictures = await tasks.run('hub/pdf-pictures', {}, { bytes: [FILES.pdf.fine] });
    expect(pictures.output).toEqual({ pages: 1, images: [null] });
    expect(ran).toEqual([]);
    // text still is read here
    expect((await tasks.run('hub/convert', convert('html'), { bytes: [new TextEncoder().encode('<p>Hi</p>')] })).ranOn).toBe('hub');
    expect(ran).toEqual(['hub/convert']);
  });

  it('and goes to a free worker first, however small', async () => {
    const { tasks, calls } = hub(() => Promise.resolve({ output: { declined: true }, blobs: [], worker: 'w' }));
    expect((await tasks.run('hub/convert', convert('docx'), { bytes: [FILES.docx.fine] })).ranOn).toBe('worker');
    expect(calls.broker).toBe(1);
  });

  it('a refusal of the reader\'s own is told in its words, and no process at all is a refusal too', async () => {
    const { tasks } = hub(undefined);
    await expect(tasks.run('hub/convert', convert('docx'), { bytes: [new TextEncoder().encode('no zip')] })).rejects.toMatchObject({ kind: 'DocumentError', message: saying(/isn't a Word document/) });
    const none = hub(undefined, { apart: hubFileProcess({ start: () => { throw new Error('not allowed'); } }) });
    const ran = watched();
    const hash = hashOf(FILES.docx.fine);
    for (let i = 0; i < 2; i += 1) {
      await expect(none.tasks.run('hub/convert', convert('docx'), { hashes: [hash], bytes: [FILES.docx.fine] })).rejects.toMatchObject({ kind: 'NoProcess', message: saying(/An admin can see why/) });
    }
    expect(ran).toEqual([]);
    expect(await none.tasks.deadLetters()).toEqual([]);
  });
});

describe('a file that broke its reader', () => {
  /** A reader that breaks until told not to, and counts. */
  function reader() {
    const at = { reads: 0, breaks: true };
    const apart = { close: () => undefined, run: () => { at.reads += 1; return at.breaks ? Promise.reject(new FileProcessError('broken')) : Promise.resolve({ output: { declined: true }, blobs: [] }); } };
    return { at, apart };
  }

  it('is not read again, by this hub or the next, until someone tries its dead letter again', async () => {
    const { at, apart } = reader();
    const first = hub(undefined, { apart });
    const { hash } = await first.content.put(FILES.pdf.fine);
    const ask = (tasks: HubTasks, hashes = [hash]) => tasks.run('hub/convert', convert('pdf'), { hashes, bytes: [FILES.pdf.fine], key: 'k' });
    await expect(ask(first.tasks)).rejects.toMatchObject({ kind: 'Poison' });
    await expect(ask(first.tasks)).rejects.toMatchObject({ kind: 'Poison', message: saying(/reader broke off/) });
    const next = hub(undefined, { apart }, first.ports);
    await expect(ask(next.tasks)).rejects.toMatchObject({ kind: 'Poison' });
    expect(at.reads).toBe(1);
    // a changed file is another file
    await expect(ask(next.tasks, [hashOf(FILES.docx.fine)])).rejects.toMatchObject({ kind: 'Poison' });
    expect(at.reads).toBe(2);
    at.breaks = false;
    const letters = await first.tasks.deadLetters();
    expect(letters).toEqual([expect.objectContaining({ kind: 'Poison', task: 'hub/convert', retryable: true })]);
    expect(await first.tasks.retryDead(letters[0]?.id ?? '')).toBe(true);
    await expect.poll(() => at.reads).toBe(3);
    expect((await ask(first.tasks)).output).toEqual({ declined: true });
  });
});
