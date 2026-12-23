/**
 * Spreadsheets as sheets of ours: a workbook Excel saved (its table, rules, input limits, charts and names) and the same
 * one as OpenDocument, charts whose numbers don't stand as ours do, and files made to do harm.
 */
import { readFileSync } from 'node:fs';
import { strFromU8, strToU8, unzipSync } from 'fflate';
import { beforeAll, describe, expect, it } from 'vitest';
import { SHEET_CHARTS, type SheetData, type Workbook } from '../../shared/sheet.ts';
import { checkSheet, evaluate, rangeTable, sourceOf, toXlsx, xlsxNotes } from '../sheet/index.ts';
import { answerOf, treeBook, treeFile } from './files.ts';
import { odfFormula } from './ods.ts';
import { ImportRefused } from './limits.ts';
import { readImportHere } from './read.ts';
import { ReportBuilder } from './report.ts';
import { withCharts } from './sheet-charts.ts';
import { editPart, repack } from './test-fixtures/golden.ts';

const file = (name: string) => new Uint8Array(readFileSync(new URL(`./test-fixtures/${name}`, import.meta.url)));
const EXCEL = file('excel-budget.xlsx');

async function imported(name: string, bytes: Uint8Array): Promise<{ book: Workbook; report: ReturnType<typeof answerOf> }> {
  const tree = await readImportHere(name, bytes);
  return { book: treeBook(tree), report: answerOf(tree.report, 0) };
}
const sheetOf = (book: Workbook, name: string): SheetData => {
  const found = book.sheets.find((sheet) => sheet.name === name);
  if (found === undefined) { throw new Error(`no sheet ${name}`); }
  return found;
};

/** What both files hold, whichever program's format they are in. */
function expectBudget(book: Workbook): void {
  expect(book.sheets.map((sheet) => sheet.name)).toEqual(['Budget', 'Channels', 'Rates']);
  const budget = sheetOf(book, 'Budget');
  expect(budget.cells).toMatchObject({ A1: 'Harbor Coffee budget', B4: 12_000, D4: '=B4-C4', E4: '=C4/B4', F5: 'Over', C12: '=C10*TaxRate' });
  expect(budget.merges).toEqual(['A1:F1']);
  expect(budget.notes).toEqual({ B4: 'Agreed at the spring meeting' });
  expect(budget.links).toEqual({ A13: 'https://example.com/budget' });
  expect(budget.styles?.['E4:E9']).toEqual({ format: '0%' });
  expect(budget.validations).toContainEqual({ range: 'F4:F9', list: ['On track', 'Over', 'Under'] });
  expect(budget.charts?.map(({ title, range, type }) => [title, range, type])).toEqual([['Budget and actual', 'A3:C9', 'bar'], ['The trend', 'A3:C9', 'line']]);
  expect(sheetOf(book, 'Channels').charts?.map((chart) => chart.type)).toEqual(['pie', 'horizontal']);
  expect(book.names).toEqual({ TaxRate: 'Rates!$B$2' });
  const { cells } = evaluate(book).sheets[0] ?? {};
  expect(cells?.get('C12')?.text).toBe('$5,313');
  expect(cells?.get('B4')?.text).toBe('$12,000');
  expect(cells?.get('D5')?.text).toBe('-$900');
  expect(checkSheet(sourceOf(book)).problems).toEqual([]);
}

describe('a workbook Excel saved', () => {
  let read: Awaited<ReturnType<typeof imported>>;
  beforeAll(async () => { read = await imported('budget.xlsx', EXCEL); }, 60_000);

  it('becomes a sheet with its cells, formulas, formats, names, notes, links and charts', () => { expectBudget(read.book); });

  it('keeps its table, its rules by value, its input limits and its frozen rows', () => {
    const budget = sheetOf(read.book, 'Budget');
    expect(budget.tables).toEqual([{ range: 'A3:F10', look: 'banded', color: '#70ad47', totals: true, filter: true }]);
    expect(budget.rules?.map((one) => [one.range, one.rule.kind])).toEqual([['D4:D9', 'compare'], ['E4:E9', 'bar'], ['C4:C9', 'scale'], ['F4:F9', 'formula']]);
    expect(budget.validations).toContainEqual({ range: 'B4:B9', number: { min: 0, max: 50_000, whole: true }, message: 'Give a budget from 0 to 50,000' });
    expect(budget.frozen).toEqual({ rows: 3 });
  });

  it('says what it kept and what it could not', () => {
    expect(read.report.kept).toEqual(expect.arrayContaining(['4 conditional formats', '4 charts', '1 table', '16 formulas']));
    expect(read.report.approximated).toEqual(['1 hidden sheet: shown like the others (Rates)']);
    expect(read.report.dropped).toEqual([]);
  });

  it('names the formulas that come to something else here than Excel saved', async () => {
    const changed = repack(EXCEL, (parts) => { editPart(parts, 'xl/worksheets/sheet1.xml', (xml) => xml.replace(/(<c r="D4"[^>]*><f[^>]*>[^<]*<\/f><v>)[^<]*/, '$199')); });
    const { book, report } = await imported('budget.xlsx', changed);
    expect(sheetOf(book, 'Budget').cells['D4']).toBe('=B4-C4');
    expect(report.unsure).toEqual(['1 formula comes to something else here than in the file (Budget!D4). One that follows today\'s date does; compare it with the file.']);
    expect(read.report.unsure).toBeUndefined();
  });

  it('comes back from our own export with its cells, rules, limits and charts', async () => {
    const [before, after] = [sheetOf(read.book, 'Budget'), sheetOf((await imported('again.xlsx', toXlsx(read.book))).book, 'Budget')];
    for (const part of ['cells', 'merges', 'rules', 'validations', 'notes', 'links', 'frozen', 'widths', 'charts'] as const) { expect(after[part], part).toEqual(before[part]); }
  });
});

describe('an OpenDocument spreadsheet', () => {
  it('becomes the same sheet, with its rules by value listed as left out', async () => {
    const { book, report } = await imported('budget.ods', file('excel-budget.ods'));
    expectBudget(book);
    expect(report.dropped).toEqual(['1 conditional format: colours that follow the values (Budget)']);
  });

  it('keeps the value of a formula ours can\'t work out, frozen rows, and does not write out the rows it repeats to the end', async () => {
    const cells = '<table:table-row><table:table-cell table:formula="of:=NOSUCHFN([.B1])" office:value-type="float" office:value="7"><text:p>7</text:p></table:table-cell><table:table-cell office:value-type="date" office:date-value="2026-01-02T12:00:00"/></table:table-row>'
      + '<table:table-row table:number-rows-repeated="1048570"><table:table-cell table:number-columns-repeated="16384"/></table:table-row>';
    const setting = '<config:config-item-map-entry config:name="Budget"><config:config-item config:name="VerticalSplitMode">2</config:config-item><config:config-item config:name="VerticalSplitPosition">1</config:config-item></config:config-item-map-entry>';
    const changed = repack(file('excel-budget.ods'), (parts) => {
      editPart(parts, 'content.xml', (xml) => xml.replace(/(<table:table [^>]*table:name="Budget"[^>]*>)[\s\S]*?<\/table:table>/, `$1${cells}</table:table>`));
      parts['settings.xml'] = strToU8(`<office:document-settings xmlns:office="o" xmlns:config="c">${setting}</office:document-settings>`);
    });
    const { book, report } = await imported('a.ods', changed);
    const budget = sheetOf(book, 'Budget');
    expect(budget.cells).toEqual({ A1: 7, B1: 46_024.5 });
    expect(budget.frozen).toEqual({ rows: 1 });
    expect(report.approximated).toContain('1 formula: kept as its last value, which ours can\'t work out (Budget!A1)');
  });

  it('spells its formulas as ours', () => {
    expect(odfFormula('of:=SUM([.B2:.B5];1.5)')).toBe('=SUM(B2:B5,1.5)');
    expect(odfFormula('of:=[$\'Q 1\'.$A$1]&"a;[b]"')).toBe('=\'Q 1\'!$A$1&"a;[b]"');
    expect(odfFormula('of:=SUM({1;2|3;4})*$$Rate')).toBe('=SUM({1,2;3,4})*Rate');
    expect(odfFormula('of:=COM.MICROSOFT.IFS([.A1]>1;2)')).toBe('=IFS(A1>1,2)');
    expect(odfFormula('of:=[\'file:///secret.ods\'#$Sheet1.A1]')).toBeUndefined();
  });
});

describe('charts in our own export', () => {
  const cells = { A1: 'Month', B1: 'Plan & <more>', C1: 'Actual', D1: 'Note', A2: 'January', B2: 5, C2: '=B2*2', D2: 'x', A3: 'February', B3: 7, C3: '=B3*2', D3: 'y', A4: 'March', B4: 6, C4: 9 };
  const book = (charts: SheetData['charts']): Workbook => ({ sheets: [{ name: 'Year\'s plan', cells, styles: { 'B2:C3': { format: '$#,##0' } }, notes: { B2: 'A note' }, ...(charts === undefined ? {} : { charts }) }] });
  const parts = (bytes: Uint8Array) => Object.fromEntries(Object.entries(unzipSync(bytes)).map(([name, held]) => [name, strFromU8(held)]));

  it('come back in their kinds, with their ranges, titles, colours, axes and labels', async () => {
    const plain = SHEET_CHARTS.filter((type) => !['waterfall', 'pareto', 'labels'].includes(type));
    const charts = plain.map((type) => ({ title: `As <${type}>`, range: type === 'pie' || type === 'doughnut' ? 'A1:B4' : 'A1:C4', type }));
    const styled = { title: 'Weights', range: 'A1:C4', type: 'bar' as const, colors: ['#2f6fdf', '#f2a33a'], legend: 'top' as const, axis: { title: 'Weight', format: '{value} kg', min: 0, max: 20 }, labels: true };
    const { book: back, report } = await imported('a.xlsx', toXlsx(book([...charts, styled])));
    const found = sheetOf(back, 'Year\'s plan').charts ?? [];
    expect(found.slice(0, -1).map(({ title, range, type }) => ({ title, range, type }))).toEqual(charts);
    expect(found.slice(0, -1).every((chart) => chart.colors === undefined && chart.axis === undefined)).toBe(true);
    expect(found.at(-1)).toEqual(styled);
    expect(report.approximated).toEqual([]);
  });

  it('follow the sheet\'s cells and hold what they say now, beside its notes', () => {
    const files = parts(toXlsx(book([{ title: 'Plan', range: 'A1:D3', type: 'bar' }, { title: 'Trend', range: 'A:C', type: 'line' }])));
    const chart = files['xl/charts/chart1.xml'] ?? '';
    expect(chart).toContain('<c:f>\'Year\'s plan\'!$C$2:$C$3</c:f>'.replace('Year\'s', 'Year\'\'s'));
    expect(chart).toContain('<c:pt idx="1"><c:v>14</c:v></c:pt>');
    expect(chart).toContain('<c:v>Plan &amp; &lt;more&gt;</c:v>');
    expect(chart).toContain('sourceLinked="1"');
    // the column of words is no series
    expect(chart).not.toContain('$D$2');
    expect(files['xl/charts/chart2.xml']).toContain('$B$2:$B$4');
    const sheet = files['xl/worksheets/sheet1.xml'] ?? '';
    expect(sheet.indexOf('<drawing ')).toBeGreaterThan(0);
    expect(sheet.indexOf('<drawing ')).toBeLessThan(sheet.indexOf('<legacyDrawing '));
    expect(files['[Content_Types].xml']).toContain('/xl/charts/chart2.xml');
  });

  it('are plain columns for a waterfall and a pareto, which the export says, and left out where there is nothing to draw', () => {
    const made = book([{ title: 'Steps', range: 'A1:C3', type: 'waterfall' }, { title: 'Words', range: 'D1:D3', type: 'bar' }]);
    const files = parts(toXlsx(made));
    expect(files['xl/charts/chart1.xml']).toContain('<c:barDir val="col"/>');
    expect(files['xl/charts/chart2.xml']).toBeUndefined();
    expect(xlsxNotes(made).join(' ')).toContain('"Steps"');
    expect(Object.keys(parts(toXlsx(book(undefined)))).some((name) => name.includes('chart'))).toBe(false);
  });
});

describe('charts of a spreadsheet', () => {
  const book: Workbook = { sheets: [{ name: 'S', cells: { A1: 'Year', B1: 'x', C1: 'Sales', A2: 2021, B2: 1, C2: 5, A3: 2022, B3: 2, C3: 8 } }] };
  const series = { nameRef: 'S!$C$1', labelsRef: 'S!$A$2:$A$3', valuesRef: 'S!$C$2:$C$3', labels: [], values: [] };

  it('over cells that don\'t stand as ours do are gathered by formulas, so they follow the sheet', () => {
    const made = withCharts(book, [{ sheet: 'S', chart: { type: 'bar', title: 'Sales', style: {}, series: [series] } }], new ReportBuilder());
    expect(sheetOf(made, 'S').charts).toEqual([{ title: 'Sales', range: '\'Chart data\'!A1:B3', type: 'bar' }]);
    expect(sheetOf(made, 'Chart data').cells).toEqual({ A1: 'Sales', B1: '=S!C1', A2: '=S!A2', B2: '=S!C2', A3: '=S!A3', B3: '=S!C3' });
  });

  it('take the years and dates of their first column as words', () => {
    const table = rangeTable(evaluate(book), 'S!A1:C3', true, true);
    expect(table.ok && [table.table.columns[0]?.kind, table.table.rows]).toEqual(['text', [['2021', 1, 5], ['2022', 2, 8]]]);
    expect(rangeTable(evaluate(book), 'S!A1:C3', true)).toMatchObject({ ok: true, table: { columns: [{ kind: 'integer' }, {}, {}] } });
  });

  it('of a kind we have none of, or with no numbers, are said to be left out', () => {
    const report = new ReportBuilder();
    withCharts(book, [{ sheet: 'S', chart: { style: {}, series: [] } }, { sheet: 'S', chart: { type: 'bar', style: {}, series: [{ labels: [], values: [] }] } }], report);
    expect(answerOf(report.done(), 0).dropped).toEqual(['1 chart: of a kind we have none of (S)', '1 chart: its numbers are not in the file (S)']);
  });
});

describe('a hostile spreadsheet', () => {
  const refused = (name: string, bytes: Uint8Array, limits = {}) => readImportHere(name, bytes, { limits }).then(() => 'read', (error: unknown) => error instanceof ImportRefused ? error.why : String(error));
  const entities = (xml: string) => xml.replace(/^<\?xml[^>]*\?>/, '<?xml version="1.0"?><!DOCTYPE d [<!ENTITY a "aaaaaaaaaa"><!ENTITY x SYSTEM "file:///etc/passwd">]>');

  it('is refused for entities, for too much in it, and when its parts are missing', async () => {
    expect(await refused('a.xlsx', repack(EXCEL, (parts) => { editPart(parts, 'xl/worksheets/sheet1.xml', entities); }))).toBe('unreadable');
    expect(await refused('a.xlsx', repack(EXCEL, (parts) => { parts['xl/worksheets/sheet2.xml'] = new Uint8Array(60_000_000); }), { unpackedBytes: 50_000_000 })).toMatch(/^(?:too-big|unreadable)$/);
    expect(await refused('a.xlsx', EXCEL, { elements: 100 })).toBe('too-big');
    expect(await refused('a.ods', file('excel-budget.ods'), { elements: 100 })).toBe('too-big');
    expect(await refused('a.ods', file('excel-budget.ods'), { tableCells: 10 })).toBe('too-big');
    expect(await refused('a.xlsx', repack(EXCEL, (parts) => { editPart(parts, 'xl/worksheets/sheet1.xml', () => '<worksheet'); }))).toBe('unreadable');
  });

  it('has its macros, other workbooks and outside pictures left out, and said to be', async () => {
    const { book, report } = await imported('a.xlsm', repack(EXCEL, (parts) => {
      parts['xl/vbaProject.bin'] = strToU8('macros');
      parts['xl/externalLinks/externalLink1.xml'] = strToU8('<externalLink/>');
      editPart(parts, 'xl/drawings/drawing1.xml', (xml) => xml.replace('</xdr:wsDr>', '<xdr:twoCellAnchor><xdr:pic><a:blip r:link="rId9"/></xdr:pic></xdr:twoCellAnchor></xdr:wsDr>'));
      editPart(parts, 'xl/drawings/_rels/drawing1.xml.rels', (xml) => xml.replace('</Relationships>', '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="http://127.0.0.1:9/track.png" TargetMode="External"/></Relationships>'));
    }));
    expectBudget(book);
    expect(report.dropped).toEqual(['1 picture: a sheet has none (Budget)', '1 set of macros: never run', '1 link: to other workbooks']);
    expect(sourceOf(book)).not.toContain('track.png');
  });

  it('is read by what it is, and an old or binary one says what to do', async () => {
    const template = repack(EXCEL, (parts) => { editPart(parts, '[Content_Types].xml', (xml) => xml.replace('sheet.main+xml', 'template.main+xml')); });
    expectBudget((await imported('budget.xltx', template)).book);
    const ole = new Uint8Array(512);
    ole.set([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]);
    await expect(readImportHere('old.xls', ole)).rejects.toThrow(/save it as \.xlsx/);
    await expect(readImportHere('a.xlsb', repack(EXCEL, (parts) => { parts['xl/workbook.bin'] = new Uint8Array(4); delete parts['xl/workbook.xml']; }))).rejects.toThrow(/\.xlsb/);
    expect(['a.xltx', 'a.ods', 'a.ots', 'a.xlsm'].map((name) => treeFile(name, '')?.kind)).toEqual(['sheet', 'sheet', 'sheet', 'sheet']);
  });
});
