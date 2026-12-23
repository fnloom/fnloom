/**
 * Files read in processes of their own: one that breaks its reader (out of memory in V8's own calls or outside its
 * heap, a crash, a hang) is refused in plain words and the next file is read; nothing is read where no process can be
 * started; and a process doesn't outlive the system that started it.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { strToU8 } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import { FrameReader, FrameTooBig, frameOf } from './frame.ts';
import { readImport, smallPage, useFileJobs } from './offload.ts';
import { FileProcess, type FileProcessOptions } from './process.ts';
import { readImportHere } from './read.ts';
import { toXlsx } from '../sheet/index.ts';
import { editPart, longDocx, notesDocx, picturesDocx, repack, structureDocx } from './test-fixtures/golden.ts';

const BREAKING = new URL('./test-fixtures/breaking-entry.ts', import.meta.url);
const RTF = strToU8('{\\rtf1\\ansi Still here.\\par}');

const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`./test-fixtures/${name}`, import.meta.url)));

/** A matcher for text matching a pattern, typed as what it stands in for. */
const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);

let files: FileProcess | undefined;
let stopped: string[] = [];
function use(options: Partial<FileProcessOptions> = {}): void {
  stopped = [];
  files = new FileProcess({ entry: new URL('../main.ts', import.meta.url), onStopped: (why) => { stopped.push(why); }, ...options });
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

  it('gives a presentation and a spreadsheet as this one would', async () => {
    use();
    for (const name of ['powerpoint-review.pptx', 'powerpoint-review.odp', 'excel-budget.xlsx', 'excel-budget.ods']) { expect(await readImport(name, fixture(name)), name).toEqual(await readImportHere(name, fixture(name))); }
  }, 180_000);

  it('refuses a presentation and spreadsheets made to fill the memory, and reads the next', async () => {
    use({ heapMb: 128, memoryMb: 1_024 });
    const slides = repack(fixture('powerpoint-review.pptx'), (parts) => { editPart(parts, 'ppt/slides/slide2.xml', (xml) => xml.replace('</p:txBody>', `${'<a:p><a:r><a:t>x</a:t></a:r></a:p>'.repeat(400_000)}</p:txBody>`)); });
    // each cell twice as long as the one above: the formula engine's memory is its own, outside the heap
    const cells = Object.fromEntries(Array.from({ length: 40 }, (_unused, index) => [`A${String(index + 1)}`, index === 0 ? '=REPT("a",30000)' : `=A${String(index)}&A${String(index)}`]));
    const doubling = repack(toXlsx({ sheets: [{ name: 'S', cells: { A1: 1 } }] }), (parts) => {
      const rows = Object.entries(cells).map(([key, formula]) => `<row r="${key.slice(1)}"><c r="${key}" t="str"><f>${formula.slice(1).replace(/&/g, '&amp;')}</f></c></row>`).join('');
      editPart(parts, 'xl/worksheets/sheet1.xml', (xml) => xml.replace(/<sheetData[\s\S]*(?:<\/sheetData>|<sheetData\/>)/, `<sheetData>${rows}</sheetData>`));
    });
    const open = repack(fixture('excel-budget.ods'), (parts) => {
      const rows = Object.values(cells).map((formula) => `<table:table-row><table:table-cell table:formula="of:${formula.replace(/A\d+/g, (key) => `[.${key}]`).replace(/,/g, ';').replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"/></table:table-row>`).join('');
      editPart(parts, 'content.xml', (xml) => xml.replace(/(<table:table [^>]*table:name="Budget"[^>]*>)[\s\S]*?<\/table:table>/, `$1${rows}</table:table>`));
    });
    const [first, next, second, third, last] = await Promise.allSettled([readImport('a.pptx', slides), readImport('b.pptx', fixture('powerpoint-review.pptx')), readImport('a.xlsx', doubling), readImport('a.ods', open), readImport('b.xlsx', fixture('excel-budget.xlsx'))]);
    for (const broken of [first, second, third]) { expect(broken).toMatchObject({ status: 'rejected', reason: { name: 'ImportRefused', why: 'memory' } }); }
    expect(next).toMatchObject({ status: 'fulfilled', value: { format: 'pptx' } });
    expect(last).toMatchObject({ status: 'fulfilled', value: { format: 'xlsx' } });
  }, 180_000);

  // the memory is outside the heap for `bytes`, and `length` asks for a text longer than V8 makes
  it.each([['json', 'memory'], ['heap', 'memory'], ['bytes', 'memory'], ['length', 'memory'], ['crash', 'unreadable'], ['exit', 'unreadable']])('that breaks it (%s) is refused, and the next is read', async (name, why) => {
    use({ entry: BREAKING, heapMb: 128, memoryMb: 1_024 });
    const [broken, next] = await Promise.allSettled([readImport(`${name}.rtf`, RTF), readImport('a.rtf', RTF)]);
    expect(broken).toMatchObject({ status: 'rejected', reason: { name: 'ImportRefused', why } });
    expect(next).toMatchObject({ status: 'fulfilled', value: { format: 'rtf' } });
  }, 180_000);

  it('that never ends is refused, and the next is read', async () => {
    use({ entry: BREAKING, timeout: 5_000 });
    const [broken, next] = await Promise.allSettled([readImport('hang.rtf', RTF), readImport('a.rtf', RTF)]);
    expect(broken).toMatchObject({ status: 'rejected', reason: { name: 'ImportRefused', why: 'too-slow' } });
    expect(next).toMatchObject({ status: 'fulfilled', value: { format: 'rtf' } });
    expect(stopped).toEqual(['it ran over 5000 ms']);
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
    const [head, json, ...rest] = frameOf(value);
    expect(() => new FrameReader({ json: 10, bytes: 100 }).push(head ?? new Uint8Array())).toThrow(FrameTooBig);
    expect(rest).toHaveLength(3);
    expect(() => new FrameReader({ json: 1_000, bytes: 3 }).push(Buffer.concat([head ?? new Uint8Array(), json ?? new Uint8Array()]))).toThrow(FrameTooBig);
  });
});
