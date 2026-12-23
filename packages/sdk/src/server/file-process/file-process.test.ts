/**
 * Files read in processes of their own: one that breaks its reader (out of memory in V8's own calls or outside its
 * heap, a crash, a hang) is refused in plain words and the next is read; nothing is read where no process can be
 * started; and a process doesn't outlive the one that started it.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { FrameReader, FrameTooBig, frameOf } from './frame.ts';
import { FILE_ROLE, FileProcess, fileRole, type FileProcessOptions } from './index.ts';

const ENTRY = new URL('./test-fixtures/breaking-entry.ts', import.meta.url);
/** A matcher for text matching a pattern, typed as what it stands in for. */
const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);

let files: FileProcess | undefined;
let stopped: string[] = [];
function use(options: Partial<FileProcessOptions> = {}): FileProcess {
  stopped = [];
  files = new FileProcess({ entry: ENTRY, onStopped: (why) => { stopped.push(why); }, ...options });
  return files;
}
afterEach(() => { files?.close(); files = undefined; });

describe('a file read in a process of its own', { timeout: 180_000 }, () => {
  it('is answered, bytes and all, each in its turn or some at once', async () => {
    const jobs = [{ text: 'one', bytes: new Uint8Array([1, 2]) }, { text: 'two' }, { text: 'three' }];
    for (const parallel of [1, 2]) {
      const reads = use({ parallel });
      expect(await Promise.all(jobs.map((job) => reads.run(job)))).toEqual(jobs);
    }
    expect(stopped).toEqual([]);
  });

  it('that its reader refuses is refused with the reader\'s words', async () => {
    await expect(use().run('refuse')).rejects.toMatchObject({ name: 'DocumentError', message: 'It is damaged.', kind: 'Damaged' });
    expect(stopped).toEqual([]);
  });

  it.each([['json', 'memory'], ['heap', 'memory'], ['bytes', 'memory'], ['length', 'memory'], ['deep', 'memory'], ['crash', 'broken'], ['exit', 'broken'], ['hang', 'too-slow']])('that breaks it (%s) is refused, and the next is read', async (job, why) => {
    // the next one has as long, and on a busy machine its process alone takes seconds to start
    const reads = use({ heapMb: 128, memoryMb: 1_024, ...(job === 'hang' ? { timeout: 20_000 } : {}) });
    const [broken, next] = await Promise.allSettled([reads.run(job), reads.run('fine')]);
    expect(broken).toMatchObject({ status: 'rejected', reason: { name: 'FileProcessError', why, broke: true } });
    expect(next).toMatchObject({ status: 'fulfilled', value: 'fine' });
  });

  it('is given and answers no more than it may', async () => {
    const reads = use({ jobSize: { json: 100, bytes: 100 }, answerSize: { json: 1_000, bytes: 10 } });
    expect(await reads.run({ bytes: new Uint8Array(5) })).toEqual({ bytes: new Uint8Array(5) });
    await expect(reads.run({ bytes: new Uint8Array(50) })).rejects.toMatchObject({ why: 'too-big' });
    await expect(reads.run('x'.repeat(500))).rejects.toMatchObject({ name: 'FileProcessError' });
  });

  it('is not read at all where no process can be started', async () => {
    const failing: Array<Partial<FileProcessOptions>> = [
      { start: () => { throw Object.assign(new Error('Access to this API has been restricted.'), { code: 'ERR_ACCESS_DENIED' }); } },
      { start: (_program, args, options) => spawn('no-such-program-here', args, options) },
      { entry: new URL('./test-fixtures/no-such-entry.ts', import.meta.url) },
    ];
    for (const options of failing) {
      await expect(use(options).run('fine')).rejects.toMatchObject({ why: 'no-process', broke: false });
      expect(stopped).toEqual([matching(/couldn't be started/)]);
    }
  });

  it('is stopped when nobody wants it any more, and ends with the process that asked', async () => {
    const wanted = new AbortController();
    const reads = use();
    setTimeout(() => { wanted.abort(); }, 500);
    await expect(reads.run('hang', wanted.signal)).rejects.toMatchObject({ why: 'stopped', broke: false });
    const both = [reads.run('hang'), reads.run('fine')];
    setTimeout(() => { reads.close(); }, 500);
    expect((await Promise.allSettled(both)).map((one) => one.status)).toEqual(['rejected', 'rejected']);

    // a process that is ended outright can't stop it: the one it started sees that itself
    const parent = spawn(process.execPath, [...process.execArgv, fileURLToPath(new URL('./test-fixtures/stopped-parent.ts', import.meta.url))], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
    const said: unknown = await once(parent.stdout, 'data');
    const child = Number(String(said));
    const alive = () => { try { process.kill(child, 0); return true; } catch { return false; } };
    expect(alive()).toBe(true);
    await new Promise((done) => setTimeout(done, 2_000));
    parent.kill('SIGKILL');
    await expect.poll(alive, { timeout: 10_000 }).toBe(false);
  });

  it('is only for a process started for one', () => {
    expect(fileRole(['node', 'main.ts'])).toBeUndefined();
    const settings = { parent: 1, time: 1, memoryMb: 1, job: { json: 1, bytes: 1 }, answer: { json: 1, bytes: 1 } };
    expect(fileRole(['node', 'main.ts', 'worker', FILE_ROLE, JSON.stringify(settings)])).toEqual(settings);
  });
});

describe('a frame', () => {
  const value = { ok: true, value: { text: 'é\n', files: [new Uint8Array([1, 2, 3]), Buffer.from([4])], none: new Uint8Array() } };

  it('comes back as it was, however it is cut', () => {
    const bytes = Buffer.concat(frameOf(value));
    for (const size of [1, 3, 7, bytes.length]) {
      const reader = new FrameReader({ json: 1_000, bytes: 100 });
      let got: { readonly value: unknown } | undefined;
      for (let at = 0; at < bytes.length; at += size) { expect(got).toBeUndefined(); got = reader.push(bytes.subarray(at, at + size)); }
      expect(got?.value).toEqual({ ok: true, value: { text: 'é\n', files: [new Uint8Array([1, 2, 3]), new Uint8Array([4])], none: new Uint8Array() } });
    }
  });

  it('larger than its reader takes is not read', () => {
    const [head, json] = frameOf(value);
    expect(() => new FrameReader({ json: 10, bytes: 100 }).push(head ?? new Uint8Array())).toThrow(FrameTooBig);
    expect(() => new FrameReader({ json: 1_000, bytes: 3 }).push(Buffer.concat([head ?? new Uint8Array(), json ?? new Uint8Array()]))).toThrow(FrameTooBig);
  });
});
