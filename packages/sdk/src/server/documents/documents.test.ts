import type { ResourceVersion } from '@aeye/resources';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { createDocumentRegistry, DOCUMENT_LIMITS, DocumentError, type DocumentLimits } from './index.ts';
import { pdfFile, workbookFile, workbookOf } from './testing.ts';

/** A file's converted version, through the registry the hub and the systems use. */
async function convert(type: 'excel' | 'pdf', input: Uint8Array, limits: Partial<DocumentLimits> = {}, signal?: AbortSignal): Promise<ResourceVersion | undefined> {
  return createDocumentRegistry({ ...DOCUMENT_LIMITS, ...limits }).convertSource({ location: `file:///a.${type}`, name: 'a', type, input }, signal === undefined ? {} : { signal });
}

/** The tables of a workbook, as rows with the headers first. */
async function tables(input: Uint8Array, limits: Partial<DocumentLimits> = {}): Promise<Array<{ name: string | undefined; rows: string[][] }>> {
  const version = await convert('excel', input, limits);
  if (version?.kind !== 'table') { throw new Error('no tables'); }
  return version.tables.map((table) => ({ name: table.name, rows: [table.headers, ...table.rows] }));
}

/** The rows of a one-sheet workbook with these cells. */
async function rowsOf(rows: string, parts: { strings?: string; styles?: string; properties?: string } = {}): Promise<string[][]> {
  return (await tables(workbookOf({ sheets: [['Sheet', rows]], ...parts }))).flatMap((table) => table.rows);
}

/** What converting a file is refused with. */
async function refusal(type: 'excel' | 'pdf', input: Uint8Array, limits: Partial<DocumentLimits> = {}): Promise<string> {
  const error = await convert(type, input, limits).then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(DocumentError);
  return error instanceof Error ? error.message : '';
}

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

describe('workbooks', () => {
  it('give a table per block of rows of each sheet, as the library did', async () => {
    const book = workbookFile({ 'R & D': [['name', 'score'], ['ada', 3], ['bob', 5.5], [], [], ['total', true]], Empty: [], Weather: [['city', 'rain'], ['Leeds', 120]] });
    expect(await convert('excel', book)).toEqual({
      kind: 'table', converter: 'workbook-tables', from: 'excel', metadata: { sheets: ['R & D', 'Empty', 'Weather'] },
      tables: [
        { name: 'R & D', sheetName: 'R & D', sheetIndex: 0, headers: ['name', 'score'], rows: [['ada', '3'], ['bob', '5.5']] },
        { name: 'R & D - Table 2', sheetName: 'R & D', sheetIndex: 0, headers: ['total', 'TRUE'], rows: [] },
        { name: 'Weather', sheetName: 'Weather', sheetIndex: 2, headers: ['city', 'rain'], rows: [['Leeds', '120']] },
      ],
    });
  });

  it('keep `__proto__` and `constructor` as plain text, wherever a file puts them, and change no object', async () => {
    const names = ['__proto__', 'constructor', 'prototype', 'toString'];
    const book = workbookOf({
      sheets: names.map((name) => [name, `<row r="1"><c r="A1" t="inlineStr"><is><t>${name}</t></is></c><c r="__proto__" t="s"><v>0</v></c><c r="C1" t="s"><v>__proto__</v></c></row><row r="__proto__"><c t="__proto__" s="__proto__"><v>polluted</v></c></row>`]),
      strings: '<si><t>__proto__</t></si>',
      styles: '<numFmts><numFmt numFmtId="__proto__" formatCode="__proto__"/></numFmts><cellXfs><xf numFmtId="__proto__"/></cellXfs>',
    });
    const files = zipSync({ ...unzipSync(book), ['xl/__proto__']: strToU8('polluted'), ['constructor/prototype/polluted']: strToU8('1') });
    const made = await tables(files);
    expect(made.map((table) => table.name)).toEqual(names);
    expect(made[0]?.rows).toEqual([['__proto__', '__proto__'], ['polluted']]);
    expect(Object.getOwnPropertyNames(Object.prototype)).not.toContain('polluted');
    expect(Object.hasOwn(Object.prototype, '__proto__')).toBe(true);
    expect({}).toEqual({});
    expect(Reflect.get({}, 'polluted')).toBeUndefined();
  });

  it('show numbers and dates as the workbook does', async () => {
    const formats = [0, 4, 9, 10, 14, 22, 44, 164, 165, 166, 167];
    const styles = [
      '<numFmts><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/><numFmt numFmtId="165" formatCode="&quot;€&quot;#,##0.00;[Red]\\(#,##0.00\\)"/>',
      `<numFmt numFmtId="166" formatCode="not &quot;a format"/><numFmt numFmtId="167" formatCode="${'0'.repeat(300)}"/></numFmts>`,
      '<cellStyleXfs><xf numFmtId="9"/></cellStyleXfs>', `<cellXfs>${formats.map((id) => `<xf numFmtId="${id}"/>`).join('')}</cellXfs>`,
    ].join('');
    const cell = (style: number, value: number | string): string => `<c s="${style}"><v>${value}</v></c>`;
    expect(await rowsOf([
      `<row>${cell(0, 0.30000000000000004)}${cell(1, 1234.5)}${cell(2, 0.25)}${cell(3, 0.256)}${cell(4, 45123)}${cell(5, 45123.75)}</row>`,
      `<row>${cell(6, 1234.5)}${cell(7, 45123)}${cell(8, -5)}${cell(9, 7)}${cell(10, 7)}${cell(4, -3)}</row>`,
      `<row>${cell(99, '1E-3')}${cell(0, 'n/a')}<c t="d" s="7"><v>2023-07-16T12:00:00</v></c><c t="d"><v>2023-07-16</v></c><c t="d"><v>soon</v></c></row>`,
    ].join(''), { styles })).toEqual([
      ['0.3', '1,234.50', '25%', '25.60%', '7/16/23', '7/16/23 18:00'],
      [' $1,234.50 ', '2023-07-16', '(5.00)', '7', '7', '-3'],
      ['0.001', 'n/a', '2023-07-16', '7/16/23', 'soon'],
    ]);
    expect(await rowsOf('<row><c s="0"><v>43661</v></c><c s="1"><v>1</v></c></row>', { styles: '<cellXfs><xf numFmtId="14"/><xf numFmtId="1"/></cellXfs>', properties: 'date1904="1"' })).toEqual([['7/16/23', '1']]);
  });

  it('read text however a program writes it', async () => {
    const strings = '<si><t>plain</t></si><si><r><t>rich </t></r><r><rPr><b/></rPr><t xml:space="preserve">text</t></r><rPh sb="0" eb="1"><t>hint</t></rPh></si><si/><si><t>a &amp;&#x20;&#66;&lt;&nope;_x000D_</t></si>';
    expect(await rowsOf([
      // a prefix on every name, no references, a comment, CDATA, and a `>` in an attribute
      '<x:row><x:c t="s"><x:v>0</x:v></x:c><x:c t="s" note="a>b"><x:v>1</x:v></x:c><!-- <c><v>9</v></c> --><x:c t="s"><x:v>3</x:v></x:c><x:c t="str"><x:f>A1&amp;"x"</x:f><x:v><![CDATA[<b>]]></x:v></x:c></x:row>',
      '<row r="2"><c r="A2" t="b"><v>0</v></c><c r="B2" t="e"><v>#DIV/0!</v></c><c r="D2" t=\'s\'><v>99</v></c><c r="E2"/><c r="F2" t="inlineStr"><is><r><t>in</t></r><r><t>line</t></r></is></c></row>',
    ].join(''), { strings })).toEqual([['plain', 'rich text', 'a & B<&nope;\r', '<b>'], ['FALSE', '', '', '', '', 'inline']]);
  });

  it('start at the first column used, in row order, with a cell that names no place in a sheet after the one before it', async () => {
    expect(await rowsOf('<row r="7"><c r="D7"><v>3</v></c><c r="ZZZ7"><v>4</v></c></row><row r="5"><c r="C5"><v>1</v></c><c r="D5"><v>2</v></c></row><row r="6"/><row r="9999999"><c><v>5</v></c></row>'))
      .toEqual([['1', '2'], ['', '3', '4']]);
  });

  it('are refused past their limits, before their size is spent', async () => {
    const big = zipSync({ ...unzipSync(workbookFile({ A: [['a']] })), 'xl/worksheets/sheet1.xml': new Uint8Array(5_000_000).fill(0x20) });
    expect(big.length).toBeLessThan(20_000);
    expect(await refusal('excel', big, { unpacked: 1_000_000 })).toMatch(/unpacks to more than 1 MB/);
    expect(await refusal('excel', workbookFile({ A: Array.from({ length: 20 }, () => [1, 2, 3]) }), { cells: 50 })).toMatch(/more than 50 cells/);
    // one far cell a row: few cells written, millions of them made
    const wide = Array.from({ length: 100 }, (_, i) => `<row r="${i + 1}"><c r="XFD${i + 1}"><v>1</v></c><c r="A${i + 1}"><v>1</v></c></row>`).join('');
    expect(await refusal('excel', workbookOf({ sheets: [['A', wide]] }), { cells: 100_000 })).toMatch(/more than 100,000 cells/);
    // one long string shown in every cell
    const repeated = workbookOf({ sheets: [['A', `<row>${'<c t="s"><v>0</v></c>'.repeat(1_000)}</row>`]], strings: `<si><t>${'x'.repeat(10_000)}</t></si>` });
    expect(await refusal('excel', repeated, { chars: 1_000_000 })).toMatch(/more than 1,000,000 characters/);
    expect(await refusal('excel', workbookFile({ A: [['a']] }), { time: 0 })).toMatch(/longer than 0 seconds/);
    await expect(convert('excel', workbookFile({ A: [['a']] }), {}, AbortSignal.abort(new Error('stopped')))).rejects.toThrow('stopped');
  });

  it('take time that grows with their size, whatever is in them', async () => {
    // the shapes backtracking expressions are slow on: unclosed tags, comments and quotes, and long runs of spaces
    for (const hostile of ['<c '.repeat(300_000), '<!--'.repeat(300_000), `<c r="${'"'.repeat(1)}`.repeat(200_000), `<c ${' '.repeat(1_000_000)}`, '&#'.repeat(500_000), '<t _x_x'.repeat(200_000)]) {
      const started = performance.now();
      await convert('excel', workbookOf({ sheets: [['A', hostile]], strings: hostile, styles: hostile }));
      expect(performance.now() - started).toBeLessThan(4_000);
    }
  });

  it('that this can\'t read say what they are and what to do', async () => {
    const ole = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
    expect(await refusal('excel', new Uint8Array([...ole, ...new Uint8Array(600)]))).toMatch(/^Excel 97-2003 workbooks \(\.xls\) can't be read: .*save it as \.xlsx or CSV/);
    expect(await refusal('excel', new Uint8Array([...ole, ...Buffer.from('EncryptedPackage', 'utf16le')]))).toMatch(/protected with a password/);
    expect(await refusal('excel', zipSync({ 'xl/workbook.bin': new Uint8Array(4) }))).toMatch(/\.xlsb/);
    expect(await refusal('excel', zipSync({ mimetype: strToU8('application/vnd.oasis.opendocument.spreadsheet'), 'content.xml': new Uint8Array(4) }))).toMatch(/\.ods/);
    expect(await refusal('excel', zipSync({ 'a.txt': new Uint8Array(4) }))).toMatch(/isn't an Excel workbook/);
    expect(await refusal('excel', workbookFile({ A: [['a']] }).subarray(0, 300))).toMatch(/damaged/);
    expect(await refusal('excel', new Uint8Array([1, 0, 2, 0]))).toMatch(/isn't an Excel workbook/);
    expect(await refusal('excel', text('<?xml version="1.0"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"/>'))).toMatch(/2003 XML/);
  });

  it('that are really CSV or an html page, as many programs export, read as the tables in them', async () => {
    expect(await tables(text('name;qty\nbolt;4\n'))).toEqual([{ name: 'Sheet1', rows: [['name', 'qty'], ['bolt', '4']] }]);
    expect(await tables(new Uint8Array(Buffer.from('\ufeffname\tqty\r\nbolt\t4\r\n', 'utf16le')))).toEqual([{ name: 'Sheet1', rows: [['name', 'qty'], ['bolt', '4']] }]);
    expect(await tables(text('<html><body><p>Report</p><table><tr><th>name</th><th>qty</th></tr><tr><td>bolt &amp;\n nut</td><td>4</td></tr></table></body></html>')))
      .toEqual([{ name: 'Sheet1', rows: [['name', 'qty'], ['bolt & nut', '4']] }]);
  });
});

describe('pdfs', () => {
  it('give the text of each page, line by line, and their title', async () => {
    expect(await convert('pdf', pdfFile([['Quarterly report', 'Sales (net) rose 4%.'], [], ['The end']], 'Report'))).toEqual({
      kind: 'pages', converter: 'pdf-pages', from: 'pdf', title: 'Report', metadata: { pageCount: 3 }, pages: ['Quarterly report\nSales (net) rose 4%.', '', 'The end'],
    });
    expect(await convert('pdf', pdfFile([['Hi']]))).not.toHaveProperty('title');
  });

  it('leave the bytes they are read from as they were', async () => {
    const file = pdfFile([['Hi']]);
    const before = Buffer.from(file).toString('latin1');
    await convert('pdf', file);
    expect(Buffer.from(file).toString('latin1')).toBe(before);
  });

  it('that can\'t be read, or are past their limits, say why', async () => {
    expect(await refusal('pdf', text('not a pdf'))).toMatch(/^It is damaged, or isn't a pdf/);
    expect(await refusal('pdf', pdfFile([['a'], ['b'], ['c']]), { pages: 2 })).toMatch(/more than 2 pages/);
    expect(await refusal('pdf', pdfFile([['a long enough line']]), { chars: 5 })).toMatch(/more than 5 characters/);
    expect(await refusal('pdf', pdfFile([['a']]), { time: 0 })).toMatch(/longer than 0 seconds/);
    await expect(convert('pdf', pdfFile([['a']]), {}, AbortSignal.abort(new Error('stopped')))).rejects.toThrow('stopped');
  });
});
