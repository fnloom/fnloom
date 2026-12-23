/**
 * Files read in processes of their own: one that breaks its reader (out of memory in V8's own calls or outside its
 * heap, a crash, a hang) is refused in plain words and the next file is read; nothing is read where no process can be
 * started; and a process doesn't outlive the system that started it.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { strToU8 } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import { readImport, smallPage, useFileJobs } from './offload.ts';
import { ImportProcess, type ImportProcessOptions } from './process.ts';
import { readImportHere } from './read.ts';
import { longDocx, notesDocx, picturesDocx, structureDocx } from './test-fixtures/golden.ts';

const BREAKING = new URL('./test-fixtures/breaking-entry.ts', import.meta.url);
const RTF = strToU8('{\\rtf1\\ansi Still here.\\par}');

/** A matcher for text matching a pattern, typed as what it stands in for. */
const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);

let files: ImportProcess | undefined;
let stopped: string[] = [];
/** Which job each stop was told for. */
let jobs: string[] = [];
function use(options: Partial<ImportProcessOptions> = {}): void {
  [stopped, jobs] = [[], []];
  files = new ImportProcess({ entry: new URL('../main.ts', import.meta.url), onStopped: (why, job) => { stopped.push(why); jobs.push(job); }, ...options });
  useFileJobs(files);
}
afterEach(() => { useFileJobs(undefined); files?.close(); files = undefined; });

describe('a file read in a process of its own', () => {
  it('gives the tree this one would, with its pictures', async () => {
    use();
    const [pictures, notes] = [await picturesDocx(), await notesDocx()];
    expect(await Promise.all([readImport('a.docx', pictures), readImport('b.docx', notes)])).toEqual([await readImportHere('a.docx', pictures), await readImportHere('b.docx', notes)]);
    expect(stopped).toEqual([]);
  }, 180_000);

  it('answers a refusal as one, and draws a page\'s picture', async () => {
    use();
    await expect(readImport('a.docx', strToU8('no'))).rejects.toMatchObject({ name: 'ImportRefused', why: 'unreadable' });
    expect(await smallPage(strToU8('no picture'))).toBeUndefined();
  }, 180_000);

  it('is stopped when it takes longer than it may', async () => {
    use({ timeout: 1 });
    await expect(readImport('a.docx', await structureDocx())).rejects.toMatchObject({ name: 'ImportRefused', why: 'too-slow', message: matching(/stopped\.$/) });
    await expect(readImport('a.pdf', RTF)).rejects.toMatchObject({ why: 'too-slow', message: matching(/some of its pages/) });
  }, 180_000);

  it('is stopped when it takes too much memory', async () => {
    use({ heapMb: 128 });
    await expect(readImport('a.docx', await longDocx(300_000))).rejects.toMatchObject({ name: 'ImportRefused', why: 'memory' });
  }, 180_000);

  // the memory is outside the heap for `bytes`, and `length` asks for a text longer than V8 makes
  it.each([['json', 'memory'], ['heap', 'memory'], ['bytes', 'memory'], ['length', 'memory'], ['crash', 'unreadable'], ['exit', 'unreadable']])('that breaks it (%s) is refused, and the next is read', async (name, why) => {
    use({ entry: BREAKING, heapMb: 128, memoryMb: 1_024 });
    const [broken, next] = await Promise.allSettled([readImport(`${name}.rtf`, RTF), readImport('a.rtf', RTF)]);
    expect(broken).toMatchObject({ status: 'rejected', reason: { name: 'ImportRefused', why } });
    expect(next).toMatchObject({ status: 'fulfilled', value: { format: 'rtf' } });
  }, 180_000);

  it('that never ends is refused, and the next is read', async () => {
    use({ entry: BREAKING, timeout: 20_000 });
    const [broken, next] = await Promise.allSettled([readImport('hang.rtf', RTF), readImport('a.rtf', RTF)]);
    expect(broken).toMatchObject({ status: 'rejected', reason: { name: 'ImportRefused', why: 'too-slow' } });
    expect(next).toMatchObject({ status: 'fulfilled', value: { format: 'rtf' } });
    expect(stopped).toEqual(['it ran over 20000 ms']);
    expect(jobs).toEqual(['read']);
  }, 180_000);

  it('is not read at all where no process can be started', async () => {
    await expect(readImport('a.rtf', RTF)).rejects.toMatchObject({ why: 'no-process' });
    use({ start: () => { throw Object.assign(new Error('Access to this API has been restricted.'), { code: 'ERR_ACCESS_DENIED' }); } });
    await expect(readImport('a.rtf', RTF)).rejects.toMatchObject({ why: 'no-process' });
    use({ start: (_program, args, options) => spawn('no-such-program-here', args, options) });
    await expect(readImport('a.rtf', RTF)).rejects.toMatchObject({ why: 'no-process' });
    expect(stopped).toHaveLength(1);
    // an entry that can't start isn't the file's fault either
    use({ entry: new URL('./test-fixtures/no-such-entry.ts', import.meta.url) });
    await expect(readImport('a.rtf', RTF)).rejects.toMatchObject({ why: 'no-process' });
    expect(stopped).toEqual([matching(/couldn't be started: .*no-such-entry/)]);
  }, 180_000);

  it('ends with the system', async () => {
    use({ entry: BREAKING });
    const reading = readImport('hang.rtf', RTF);
    const waiting = readImport('a.rtf', RTF);
    setTimeout(() => { files?.close(); }, 500);
    expect((await Promise.allSettled([reading, waiting])).map((one) => one.status)).toEqual(['rejected', 'rejected']);

    // a system that is ended outright can't stop it: the process sees that itself
    const parent = spawn(process.execPath, [...process.execArgv, fileURLToPath(new URL('./test-fixtures/stopped-parent.ts', import.meta.url))], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
    const said: unknown = await once(parent.stdout, 'data');
    const child = Number(String(said));
    const alive = () => { try { process.kill(child, 0); return true; } catch { return false; } };
    expect(alive()).toBe(true);
    await new Promise((done) => setTimeout(done, 2_000));
    parent.kill('SIGKILL');
    await expect.poll(alive, { timeout: 10_000 }).toBe(false);
  }, 180_000);
});
