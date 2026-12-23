import { ResourceUri, SectionKey } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { ALICE, bytes, resourcesRig, statOf } from './testing.ts';

const who = { actor: ALICE };
const PAGE = '<html><body><main><h1>Guide</h1><p>Hello there.</p><h2>Usage</h2><p>Run it.</p></main></body></html>';
const CSV = `name,qty\n${Array.from({ length: 8 }, (_, i) => `row${i + 1},${i + 1}`).join('\n')}\n`;

async function rig() {
  // sections as written (one per heading): these tiny documents test reading, not shaping (`sectioners.test.ts`)
  const r = await resourcesRig({ maxRows: 5, sectionShape: { minChars: 0, maxChars: 100_000 } });
  const page = ResourceUri.parse('file://main/guide.html');
  const sheet = ResourceUri.parse('file://main/stock.csv');
  const bin = ResourceUri.parse('file://main/blob.bin');
  r.raw.serve({ stat: statOf(page, { format: 'html', mime: 'text/html' }), bytes: bytes(PAGE) });
  r.raw.serve({ stat: statOf(sheet, { format: 'csv', mime: 'text/csv' }), bytes: bytes(CSV) });
  r.raw.serve({ stat: statOf(bin, { mime: 'application/octet-stream' }), bytes: new Uint8Array([0, 1, 2, 3]) });
  return { ...r, page, sheet, bin };
}

/** The start of an Excel 97-2003 workbook. */
const XLS = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);

describe('reading resources', () => {
  it('says why a file can\'t be read when converting it said so, every time it is asked', async () => {
    const r = await rig();
    const old = ResourceUri.parse('file://main/budget.xls');
    r.raw.serve({ stat: statOf(old, { format: 'excel', mime: 'application/vnd.ms-excel' }), bytes: XLS });
    const why = /Excel 97-2003 workbooks \(\.xls\) can't be read: .*save it as \.xlsx or CSV/;
    await expect(r.reader.read({ uri: old }, who)).rejects.toThrow(why);
    await expect(r.reader.read({ uri: old, form: 'table' }, who)).rejects.toThrow(why);
    await expect(r.forms.ensure(old, 'table', who)).rejects.toThrow(why);
    // a file nothing converts has nothing more to say
    await expect(r.reader.read({ uri: r.bin }, who)).rejects.toThrow(/not text\. It has no form/);
  });

  it('reads the primary form by default, with the forms there are', async () => {
    const r = await rig();
    const read = await r.reader.read({ uri: r.page }, who);
    expect(read).toMatchObject({ form: 'markdown', offset: 0, truncated: false, forms: ['markdown'], offers: [] });
    expect(read.text).toContain('## Usage');
    expect(read.total).toBe(read.text.length);
  });

  it('reads the raw text, a window of it, and one section', async () => {
    const r = await rig();
    const raw = await r.reader.read({ uri: r.page, form: 'raw' }, who);
    expect(raw.text).toBe(PAGE);
    const window = await r.reader.read({ uri: r.page, form: 'raw', offset: 6, maxChars: 6 }, who);
    expect(window).toMatchObject({ text: PAGE.slice(6, 12), offset: 6, total: PAGE.length, truncated: true });
    const usage = await r.reader.read({ uri: r.page, section: SectionKey.parse('Guide > Usage') }, who);
    expect(usage.text.startsWith('## Usage')).toBe(true);
    expect(usage.text).not.toContain('Hello');
    await expect(r.reader.read({ uri: r.page, section: SectionKey.parse('Nope') }, who)).rejects.toMatchObject({ status: 404 });
  });

  it('reads rows of a table, saying how many there really are', async () => {
    const r = await rig();
    const rows = await r.reader.read({ uri: r.sheet, rows: { table: '1', from: 1, to: 3 } }, who);
    expect(rows.form).toBe('table');
    expect(rows.text).toContain('row2');
    expect(rows.text).toContain('row3');
    expect(rows.text).not.toContain('row4');
    expect(rows).toMatchObject({ offset: 1, total: 8, truncated: true });
    await expect(r.reader.read({ uri: r.sheet, rows: { table: 'missing', from: 0, to: 1 } }, who)).rejects.toMatchObject({ status: 404 });
    await expect(r.reader.read({ uri: r.page, rows: { table: '1', from: 0, to: 1 } }, who)).rejects.toMatchObject({ status: 422 });
  });

  it('refuses rows past the ones it keeps instead of answering empty, and ends a range at what is kept', async () => {
    const r = await rig();
    // the rig keeps 5 of the sheet's 8 rows
    await expect(r.reader.read({ uri: r.sheet, rows: { table: '1', from: 6, to: 8 } }, who)).rejects.toMatchObject({ status: 422, code: 'ROWS_NOT_KEPT' });
    const edge = await r.reader.read({ uri: r.sheet, rows: { table: '1', from: 3, to: 8 } }, who);
    expect(edge.text).toContain('row5');
    expect(edge.text).not.toContain('row6');
    expect(edge).toMatchObject({ offset: 3, total: 8, truncated: true });
    // past the real end is an empty, whole read
    expect(await r.reader.read({ uri: r.sheet, rows: { table: '1', from: 9, to: 12 } }, who)).toMatchObject({ total: 8, truncated: false });
  });

  it('refuses the raw text of binary content, naming what can be read instead', async () => {
    const r = await rig();
    await expect(r.reader.read({ uri: r.bin }, who)).rejects.toMatchObject({ status: 422 });
    await expect(r.reader.read({ uri: r.bin }, who)).rejects.toThrow('not text');
  });

  it('reads the form a resource has when asked for one it lacks, saying so, instead of refusing', async () => {
    const r = await rig();
    // a spreadsheet asked for as `text`: its table is read, and the note names the forms it has
    const sheet = await r.reader.read({ uri: r.sheet, form: 'text' }, who);
    expect(sheet).toMatchObject({ form: 'table', forms: ['table'] });
    expect(sheet.text).toContain('row1');
    expect(sheet.note).toBe(`Read as table: ${r.sheet} has no text form. Its forms: table. Leave out form to read its primary form.`);
    // a page asked for as `pages`: its markdown
    const page = await r.reader.read({ uri: r.page, form: 'pages' }, who);
    const noPages: unknown = expect.stringContaining('has no pages form');
    expect(page).toMatchObject({ form: 'markdown', note: noPages });
    // the form it has, asked for, reads with no note
    expect((await r.reader.read({ uri: r.sheet, form: 'table' }, who)).note).toBeUndefined();
  });

  it('refuses a resource with no form to read, naming what can be done instead', async () => {
    const r = await rig();
    const sendIt: unknown = expect.stringContaining('hub/resource_send');
    await expect(r.reader.read({ uri: r.bin, form: 'markdown' }, who)).rejects.toMatchObject({ code: 'NO_FORM', message: sendIt });
    await expect(r.reader.read({ uri: r.bin }, who)).rejects.toThrow(/not text\. It has no form that reads as text yet\. Look at it with hub\/resource_send instead\./);
  });

  it('says what part a cut read holds, how much was left out and how to read the rest', async () => {
    const r = await rig();
    const window = await r.reader.read({ uri: r.page, form: 'raw', offset: 6, maxChars: 6 }, who);
    const rest = PAGE.length - 12;
    expect(window.partial).toBe(
      `Partial: characters 7–12 of ${PAGE.length} are here; ${6 + rest} characters were left out (6 before this part, ${rest} after it). `
        + `To get the rest, call hub/resource_read again with uri: "${r.page}", form: "raw" and offset: 12 (or read one section from hub/resource_outline). Don't state what the left-out part says.`,
    );
    // whole, nothing is said
    expect((await r.reader.read({ uri: r.page }, who)).partial).toBeUndefined();
    // rows: the next range to ask for
    const rows = await r.reader.read({ uri: r.sheet, rows: { table: '1', from: 0, to: 2 } }, who);
    expect(rows.partial).toContain('rows 1–2 of 8 are here; 6 rows were left out');
    expect(rows.partial).toContain('rows: { table: "1", from: 2, to: 4 }');
    // the whole table form of a sheet the hub keeps only the first rows of
    const whole = await r.reader.read({ uri: r.sheet }, who);
    const firstRows: unknown = expect.stringContaining('keeps only the first rows of');
    expect(whole).toMatchObject({ truncated: true, partial: firstRows });
    expect(whole.partial).toContain('(rows 1–5 of 8)');
  });

  it('outlines the primary form without the sections\' text', async () => {
    const r = await rig();
    const outline = await r.reader.outline(r.page, who);
    expect(outline.map((s) => [s.key, s.form])).toEqual([['Guide', 'markdown'], ['Guide > Usage', 'markdown']]);
    expect(outline.every((s) => s.embedText === undefined)).toBe(true);
    const whole = await r.reader.outline(ResourceUri.parse('file://main/blob.bin'), who).catch((error: unknown) => error);
    expect(whole).toBeInstanceOf(Error);
  });

  it('presigns downloads of the raw content and of a form as its text', async () => {
    const r = await rig();
    const raw = await r.reader.download(r.page, undefined, who);
    expect(raw).toMatchObject({ mime: 'text/html', size: PAGE.length });
    expect(raw.url).toContain('guide.html');
    const md = await r.reader.download(r.page, 'markdown', who);
    expect(md.mime).toBe('text/markdown');
    expect(md.url).toContain('guide.html.md');
  });
});

describe('reading pictures through the forms a model makes', () => {
  /** A PNG's signature and IHDR chunk: 640 by 480. */
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 2, 0x80, 0, 0, 1, 0xe0]);

  it('refuses a picture’s raw text, naming the forms a model can make; reads and downloads one once asked for', async () => {
    const r = await rig();
    const image = ResourceUri.parse('file://main/cat.png');
    r.raw.serve({ stat: statOf(image, { format: 'image', mime: 'image/png' }), bytes: PNG });
    await expect(r.reader.read({ uri: image }, who)).rejects.toThrow(/not text\. It has no form that reads as text yet\. A model can make description or ocr with hub\/resource_convert\./);
    const described = await r.reader.read({ uri: image, form: 'description' }, who);
    expect(described).toMatchObject({ form: 'description', text: 'description of cat.png' });
    // asked for its raw text now, it reads the form it has, saying so
    const raw = await r.reader.read({ uri: image, form: 'raw' }, who);
    expect(raw).toMatchObject({ form: 'description', text: 'description of cat.png' });
    expect(raw.note).toBe(`Read as description: ${image} is not text. Its forms: description. Leave out form to read its primary form.`);
    const download = await r.reader.download(image, 'description', who);
    expect(download).toMatchObject({ mime: 'text/plain; charset=utf-8', size: 'description of cat.png'.length });
    expect(download.url).toContain('files.test');
    expect(r.models.calls.map((call) => call.kind)).toEqual(['description']);
  });
});

describe('sections the index cut', () => {
  it('outlines and reads by the sections the index cut at this version, in their form', async () => {
    const r = await rig();
    const record = (await r.forms.forms(r.page, who)).record;
    const markdown = (await r.reader.read({ uri: r.page }, who)).text;
    // the index cut the page's markdown into one section, its whole text
    await r.store.table('sections').put({ key: SectionKey.parse('All of it'), path: ['All of it'], title: 'All of it', start: 0, end: markdown.length, form: 'markdown', uri: r.page, version: record.stat.version, hash: 'h' });
    // and the raw text into another, which a markdown read never takes
    await r.store.table('sections').put({ key: SectionKey.parse('Raw'), path: ['Raw'], title: 'Raw', start: 0, end: 5, uri: r.page, version: record.stat.version, hash: 'r' });
    await r.store.table('resources').put({ ...(await r.store.table('resources').get(r.page) ?? record), indexedVersion: record.stat.version });
    expect((await r.reader.outline(r.page, who)).map((section) => section.key)).toEqual(['All of it']);
    expect((await r.reader.read({ uri: r.page, section: SectionKey.parse('All of it') }, who)).text).toBe(markdown);
  });
});
