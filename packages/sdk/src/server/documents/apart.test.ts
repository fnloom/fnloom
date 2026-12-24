/**
 * A registry given `apart` reads packed files in a process of their own: the same versions and texts as here, a refusal
 * in the reader's words, and one that takes more memory than it may ends that process alone, with the next file read.
 */
import { zipSync } from 'fflate';
import { afterAll, describe, expect, it } from 'vitest';
import { FileProcess, type FileJobs } from '../file-process/index.ts';
import { createDocumentRegistry, DOCUMENT_LIMITS, readsApart } from './index.ts';
import { pdfFile, wordFile, workbookFile } from './testing.ts';

const ENTRY = new URL('./test-fixtures/reading-entry.ts', import.meta.url);
const files = new FileProcess({ entry: ENTRY, parallel: 3 });
const small = new FileProcess({ entry: ENTRY, heapMb: 96 });
afterAll(() => { files.close(); small.close(); });

const LINE = 'A line of ordinary text, long enough to be a sentence in a report.';
const FILES = {
  docx: { fine: wordFile(['First line', 'Second line']), large: () => wordFile(Array.from({ length: 60_000 }, (_, i) => `${i} ${LINE}`)) },
  excel: { fine: workbookFile({ A: [['name', 'qty'], ['bolt', 4]] }), large: () => workbookFile({ A: Array.from({ length: 150_000 }, (_, i) => [i, LINE, `${i} ${LINE}`]) }) },
  pdf: { fine: pdfFile([['First page'], ['Second page']]), large: () => pdfFile(Array.from({ length: 40 }, (_, p) => Array.from({ length: 8_000 }, (_line, i) => `${p} ${i} ${LINE}`))) },
};
const TYPES = ['docx', 'excel', 'pdf'] as const;
const source = (type: string, input: Uint8Array) => ({ location: `file:///C:/a.${type}`, name: `a.${type}`, type, input, metadata: { from: 'here' } });

describe('packed files read apart', { timeout: 180_000 }, () => {
  it.each(TYPES)('give what they would here (%s)', async (type) => {
    const [here, apart] = [createDocumentRegistry(), createDocumentRegistry(undefined, { apart: files })];
    const file = source(type, FILES[type].fine);
    expect(await apart.convertSource(file)).toEqual(await here.convertSource(file));
    const { resource } = await apart.parse(file);
    expect(resource).toMatchObject({ type, metadata: { from: 'here' } });
    expect(resource.parts.map((part) => part.text)).toEqual((await here.parse(file)).resource.parts.map((part) => part.text));
  });

  it.each(TYPES)('that take more memory than they may are refused, and the next is read (%s)', async (type) => {
    const registry = createDocumentRegistry(undefined, { apart: small });
    await expect(registry.convertSource(source(type, FILES[type].large()))).rejects.toMatchObject({ name: 'FileProcessError', why: 'memory' });
    expect(await registry.convertSource(source(type, FILES[type].fine))).toBeDefined();
  });

  it('that can\'t be read are refused in the reader\'s words', async () => {
    const registry = createDocumentRegistry(undefined, { apart: files });
    await expect(registry.convertSource(source('docx', new TextEncoder().encode('plain text')))).rejects.toMatchObject({ name: 'DocumentError' });
    const aborted = AbortSignal.abort(new Error('stopped'));
    await expect(registry.convertSource(source('pdf', FILES.pdf.fine), { signal: aborted })).rejects.toThrow('stopped');
  });

  it('are told by their type or their bytes; text is read here', async () => {
    const asked: unknown[] = [];
    const jobs: FileJobs = { run: (job) => { asked.push(job); return Promise.resolve(undefined); } };
    const registry = createDocumentRegistry(undefined, { apart: jobs });
    expect(await registry.convertSource(source('html', new TextEncoder().encode('<p>Hello</p>')))).toMatchObject({ kind: 'markdown' });
    expect(asked).toEqual([]);
    // a workbook named as a page
    expect(await registry.convertSource(source('html', FILES.excel.fine))).toBeUndefined();
    await expect(registry.parse(source('pdf', FILES.pdf.fine))).rejects.toThrow('nothing that can be read');
    expect(asked).toHaveLength(2);
    expect(['docx', 'zip', 'pptx', 'excel'].map((type) => readsApart(type))).toEqual([true, true, true, true]);
    const yaml = (text: string) => readsApart('yaml', new TextEncoder().encode(text));
    expect([yaml('a: 1\nb: [2, 3]\n'), yaml('a: "2 * 3"\n'), yaml('a: &x 1\nb: *x\n'), yaml('- [*x, 1]\n')]).toEqual([false, false, true, true]);
  });
});

describe('a word document', () => {
  const read = (input: Uint8Array, limits: Partial<typeof DOCUMENT_LIMITS> = {}) => createDocumentRegistry({ ...DOCUMENT_LIMITS, ...limits }).convertSource(source('docx', input));

  it('is read within its limits, and says why when it isn\'t', async () => {
    const file = FILES.docx.fine;
    expect(await read(file)).toMatchObject({ kind: 'markdown', text: 'First line\n\nSecond line' });
    await expect(read(file, { unpacked: 100 })).rejects.toThrow(/^It unpacks to more than/);
    await expect(read(file, { tags: 5 })).rejects.toThrow(/too long or too heavily formatted/);
    await expect(read(file, { time: 0 })).rejects.toThrow(/longer than 0 seconds/);
    await expect(read(file.subarray(0, 200))).rejects.toThrow(/damaged/);
  });

  it('never unpacks past the sizes it says', async () => {
    const long = new TextEncoder().encode(LINE.repeat(10_000));
    const zip = Buffer.from(zipSync({ 'word/document.xml': long }));
    // the size each of its two headers says, made smaller
    for (let at = zip.indexOf('PK'); at >= 0; at = zip.indexOf('PK', at + 1)) {
      const size = zip.readUInt16LE(at + 2) === 0x0403 ? at + 22 : zip.readUInt16LE(at + 2) === 0x0201 ? at + 24 : undefined;
      if (size !== undefined) { zip.writeUInt32LE(100, size); }
    }
    const { checkedDocx } = await import('./docx.ts');
    const { DocumentBudget } = await import('./limits.ts');
    let made = 0;
    try { made = checkedDocx(new Uint8Array(zip), new DocumentBudget(DOCUMENT_LIMITS)).length; } catch { /* refused is as good */ }
    expect(made).toBeLessThan(1_000);
  });
});
