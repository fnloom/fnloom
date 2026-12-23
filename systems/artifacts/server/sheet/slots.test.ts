/**
 * Sheet templates: typed cells, rows repeated with every formula, named range, chart, format, rule, table and dropdown
 * over them grown, rows kept or removed by a condition, slots in formulas, what the model fills left as written, and
 * values that try to be formulas or slots kept as text. The filled books are evaluated by the engine.
 */
import type { Json } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { readWorkbook, writeWorkbook, type SheetData, type Workbook } from '../../shared/sheet.ts';
import { MAX_REPEATS, slotTypes } from '../../shared/slots.ts';
import { checkSheet, evaluate } from './index.ts';
import { growRanges } from './refs.ts';
import { cellText, fillSheet, readSheetSlots } from './slots.ts';

const T = { name: 'text' };
const ROOT = slotTypes({
  name: 'obj',
  props: {
    client: { type: T }, due: { type: { name: 'date' } }, at: { type: { name: 'timestamp' } }, rate: { type: { name: 'num' } }, paid: { type: { name: 'optional', generic: { T: { name: 'bool' } } } }, total: { type: { name: 'artifacts/Money' } },
    q1: { type: { name: 'num' } },
    items: { type: { name: 'list', generic: { V: { name: 'obj', props: { name: { type: T }, qty: { type: { name: 'num' } }, price: { type: { name: 'artifacts/Money' } } } } } } },
  },
}).root;

const book = (sheet: Partial<SheetData>, more: Partial<Workbook> = {}): string => writeWorkbook({ sheets: [{ name: 'S', cells: {}, ...sheet }, ...(more.sheets ?? [])], ...(more.names === undefined ? {} : { names: more.names }) });
/** A source filled, read back. */
function filled(source: string, values: Json, partial = false): { sheet: SheetData; book: Workbook; unfilled: string[]; source: string; problems: number } {
  const out = fillSheet(source, ROOT, values, partial);
  const read = readWorkbook(out.source);
  const sheet = read.ok ? read.book.sheets[0] : undefined;
  if (!read.ok || sheet === undefined) { throw new Error('unreadable'); }
  return { sheet, book: read.book, unfilled: out.unfilled, source: out.source, problems: out.problems.length };
}
const ITEMS = [{ name: 'Design', qty: 2, price: 100 }, { name: 'Build', qty: 1, price: 50 }, { name: 'Test', qty: 3, price: 10 }];
const messages = (cells: SheetData['cells']): string[] => readSheetSlots(book({ cells }), ROOT).problems.map((problem) => `${problem.severity} ${problem.where ?? ''} ${problem.message}`);

describe('cells', () => {
  it('gives a cell that is one slot a typed value and its format, and text around a slot stays text', () => {
    const { sheet, book: made } = filled(book({
      cells: { A1: '{{client}}', A2: ' {{due}} ', A3: '{{rate}}', A4: '{{paid}}', A5: '{{total}}', A6: '{{money total "EUR"}}', A7: 'For {{client}}, {{money total}}', A8: '{{date due "D MMM"}}', A9: '{{at}}', A10: '{{number rate 2}}', A11: '{{upper client}}' },
      styles: { A3: { bold: true }, A5: { format: '0' } },
    }), { client: 'Acme', due: '2026-03-01', rate: 0.5, paid: true, total: 12.5, at: '2026-03-01T12:00:00Z' });
    expect(sheet.cells).toEqual({ A1: 'Acme', A2: 46082, A3: 0.5, A4: true, A5: 12.5, A6: 12.5, A7: 'For Acme, $12.50', A8: '\'1 Mar', A9: 46082.5, A10: 0.5, A11: 'ACME' });
    expect(sheet.styles).toMatchObject({ A2: { format: 'yyyy-mm-dd' }, A3: { bold: true }, A5: { format: '0' }, A6: { format: '"€"#,##0.00' }, A9: { format: 'yyyy-mm-dd hh:mm' }, A10: { format: '#,##0.00' } });
    const cells = evaluate(made).sheets[0]?.cells;
    expect([cells?.get('A2')?.text, cells?.get('A6')?.text, cells?.get('A10')?.text]).toEqual(['2026-03-01', '€12.50', '0.50']);
  });

  it('keeps hostile text as text: no formula, number, date or slot comes of a value', () => {
    for (const client of ['=1+1', '=HYPERLINK("http://e.test")', '+1', '-1', '@x', '00123', '1e5', 'TRUE', 'Jan 5', '2026-01-01', '\'q', '{{rate}}', '50%']) {
      const { sheet, book: made } = filled(book({ cells: { A1: '{{client}}', B1: '=A1&""' } }), { client, rate: 9 });
      expect(sheet.cells['A1']).toBe(`'${client}`);
      const cells = evaluate(made).sheets[0]?.cells;
      expect(cells?.get('A1')?.value).toBe(client);
      expect(cells?.get('B1')?.value).toBe(client);
    }
    expect(cellText('')).toBeUndefined();
    expect(cellText('Rent and food')).toBe('Rent and food');
  });

  it('writes a slot in a formula as a literal of it', () => {
    const { sheet, book: made } = filled(book({ cells: { A1: '="Hi {{client}}"', A2: '=IF({{client}}="x","a","b")', A3: '=10*{{rate}}', A4: '=YEAR({{due}})', A5: '=IF({{paid}},1,0)', A6: '=2*{{q1}}' } }), { client: 'a","b"&1&"', rate: -2, due: '2026-03-01', paid: false, q1: 4 });
    expect(sheet.cells).toMatchObject({ A2: '=IF("a"",""b""&1&""" ="x","a","b")'.replace('" =', '"='), A3: '=10*(-2)', A6: '=2*4' });
    const cells = evaluate(made).sheets[0]?.cells;
    expect(['A1', 'A2', 'A3', 'A4', 'A5'].map((key) => cells?.get(key)?.value)).toEqual(['Hi a","b"&1&"', 'b', -20, 2026, 0]);
  });

  it('fills notes and chart titles, and warns about a slot in a sheet\'s name', () => {
    const { sheet } = filled(book({ cells: { A1: 'x', B1: 'y', A2: 'a', B2: 1 }, notes: { A1: 'For {{client}}' }, charts: [{ title: '{{client}} costs', range: 'A1:B2', type: 'bar' }] }), { client: 'Acme' });
    expect(sheet.notes).toEqual({ A1: 'For Acme' });
    expect(sheet.charts?.[0]?.title).toBe('Acme costs');
    expect(readSheetSlots(writeWorkbook({ sheets: [{ name: 'B {{client}}', cells: {} }] }), ROOT).problems[0]?.message).toContain('name');
  });
});

describe('repeated rows', () => {
  const INVOICE = book({
    cells: {
      A1: 'Item', B1: 'Qty', C1: 'Price', D1: 'Sum', E1: 'Share', F1: 'So far',
      A2: '{{#each items}}{{name}}', B2: '{{qty}}', C2: '{{price}}', D2: '=B2*C2', E2: '=D2/SUM(D$2:D$2)', F2: '=SUM(D$2:D2){{/each}}',
      A3: 'Total', D3: '=SUM(D2:D2)', E3: '=AVERAGE(S!C2:C2)', A5: '{{client}}', D5: '=D3*(1+B5)', B5: '{{rate}}',
    },
    styles: { 'A1:F1': { bold: true }, 'A2:F2': { fill: '#eeeeee' }, D2: { format: '0.0' }, 'D2:D3': { italic: true }, 'C:C': { align: 'right' } },
    rules: [{ range: 'D2:D2', rule: { kind: 'bar' } }], tables: [{ range: 'A1:F3', look: 'banded', totals: true }], validations: [{ range: 'B2', number: { min: 0 } }],
    charts: [{ title: 'Sums', range: 'A1:D2', type: 'bar' }], heights: { 2: 30 }, notes: { A2: 'Line' }, protect: { editable: ['B2:C2'] },
  }, { sheets: [{ name: 'Other', cells: { A1: '=SUM(S!D2:D2)', A2: '=S!D3' }, charts: [{ title: 'Q', range: 'S!A1:B2', type: 'pie' }] }], names: { Sums: 'S!$D$2:$D$2', Grand: 'S!$D$3' } });

  it('inserts a row per item and grows everything over them', () => {
    const { sheet, book: made, source } = filled(INVOICE, { items: ITEMS, client: 'Acme', rate: 0.1 });
    expect(sheet.cells).toMatchObject({ A2: 'Design', B2: 2, A4: 'Test', B4: 3, D4: '=B4*C4', E3: '=D3/SUM(D$2:D$4)', F4: '=SUM(D$2:D4)', A5: 'Total', D5: '=SUM(D2:D4)', E5: '=AVERAGE(S!C2:C4)', A7: 'Acme', D7: '=D5*(1+B7)', B7: 0.1 });
    expect(sheet.styles).toMatchObject({ 'A2:F4': { fill: '#eeeeee' }, 'D2:D4': { format: '0.0' }, 'D2:D5': { italic: true }, 'C:C': { align: 'right' }, 'C2:C4': { format: '$#,##0.00' } });
    expect(sheet).toMatchObject({
      rules: [{ range: 'D2:D4' }], tables: [{ range: 'A1:F5' }], validations: [{ range: 'B2:B4' }], charts: [{ range: 'A1:D4' }], heights: { 2: 30, 3: 30, 4: 30 }, notes: { A2: 'Line', A3: 'Line', A4: 'Line' }, protect: { editable: ['B2:C4'] },
    });
    expect(made.names).toEqual({ Sums: 'S!$D$2:$D$4', Grand: 'S!$D$5' });
    expect(made.sheets[1]).toMatchObject({ cells: { A1: '=SUM(S!D2:D4)', A2: '=S!D5' }, charts: [{ range: 'S!A1:B4' }] });
    const results = evaluate(made);
    expect([results.sheets[0]?.cells.get('D5')?.value, results.sheets[0]?.cells.get('F4')?.value, results.sheets[1]?.cells.get('A1')?.value]).toEqual([280, 280, 280]);
    expect(results.sheets[0]?.cells.get('D7')?.value).toBeCloseTo(308);
    expect(checkSheet(source).problems.filter((problem) => problem.severity === 'error')).toEqual([]);
  });

  it('keeps one empty row for no items, so sums over it still read', () => {
    const { sheet, book: made } = filled(INVOICE, { items: [], client: 'Acme', rate: 0 });
    expect(Object.keys(sheet.cells).filter((key) => key.endsWith('2'))).toEqual([]);
    expect(evaluate(made).sheets[0]?.cells.get('D3')?.value).toBe(0);
  });

  it('takes rows that hold only the tags away, and repeats several rows as one block', () => {
    const { sheet } = filled(book({
      cells: { A1: 'Items', A2: '{{#each items}}', A3: '{{@number}}. {{name}}', B3: '{{qty}}', A4: 'price', B4: '{{price}}', A5: '{{/each}}', A6: 'Sum', B6: '=SUM(B2:B5)' },
      styles: { A3: { bold: true }, 'B3:B4': { italic: true } }, merges: ['A4:C4'], links: { A3: 'https://a.test' },
    }), { items: ITEMS.slice(0, 2) });
    expect(sheet.cells).toEqual({ A1: 'Items', A2: '\'1. Design', B2: 2, A3: 'price', B3: 100, A4: '\'2. Build', B4: 1, A5: 'price', B5: 50, A6: 'Sum', B6: '=SUM(B2:B5)' });
    expect(sheet.styles).toMatchObject({ A2: { bold: true }, A4: { bold: true }, 'B2:B3': { italic: true }, 'B4:B5': { italic: true } });
    expect(sheet.merges).toEqual(['A3:C3', 'A5:C5']);
    expect(Object.keys(sheet.links ?? {})).toEqual(['A2', 'A4']);
  });

  it('repeats two blocks on one sheet', () => {
    const { sheet } = filled(book({ cells: { A1: '{{#each items}}{{name}}{{/each}}', A2: '-', A3: '{{#each items}}{{qty}}{{/each}}', A4: '=SUM(A3:A3)' } }), { items: ITEMS.slice(0, 2) });
    expect(sheet.cells).toEqual({ A1: 'Design', A2: 'Build', A3: '-', A4: 2, A5: 1, A6: '=SUM(A4:A5)' });
  });

  it('keeps or removes the rows of a condition', () => {
    const source = book({ cells: { A1: 10, A2: '{{#if paid}}Paid', B2: '=A1{{/if}}', A3: 'End', B3: '=SUM(A1:A2)', C3: '{{#if paid}}yes{{else}}no{{/if}}' } });
    expect(filled(source, { paid: true }).sheet.cells).toEqual({ A1: 10, A2: 'Paid', B2: '=A1', A3: 'End', B3: '=SUM(A1:A2)', C3: 'yes' });
    expect(filled(source, { paid: false }).sheet.cells).toEqual({ A1: 10, A2: 'End', B2: '=SUM(A1:A1)', C2: 'no' });
    expect(filled(book({ cells: { A2: '{{#if paid}}x{{/if}}{{#if paid}}', B2: 'y{{/if}}', A3: '=B2' } }), {}).problems).toBe(1);
  });

  it('leaves what has no value as written for the model', () => {
    const { sheet, unfilled } = filled(INVOICE, { client: 'Acme' }, true);
    expect(unfilled.sort()).toEqual(['items', 'rate']);
    expect(sheet.cells).toMatchObject({ A2: '{{#each items}}{{name}}', D2: '=B2*C2', F2: '=SUM(D$2:D2){{/each}}', A5: 'Acme', B5: '{{rate}}' });
  });

  it('says what a sheet\'s blocks can\'t do, and caps repeats', () => {
    expect(messages({ A1: '{{#each items}}', A2: '{{#each items}}x{{/each}}' }).join('\n')).toContain('one level deep');
    expect(messages({ A1: '{{/each}}' })[0]).toContain('closes nothing');
    expect(messages({ A1: '{{#each items}}{{name}}' })[0]).toContain('never closed');
    expect(messages({ A1: '{{#each client}}{{/each}}' })[0]).toContain('not a list');
    expect(messages({ A1: '{{#each rows}}{{/each}}', A2: '{{nope}}' })).toEqual([expect.stringMatching(/^warning S!A1 .*rows/), expect.stringMatching(/^warning S!A2 .*nope/)]);
    expect(messages({ A1: '{{#each items}}{{name}}{{/each}}', B1: '{{#each items}}{{qty}}{{/each}}' })[0]).toContain('share row 1');
    expect([...readSheetSlots(INVOICE, ROOT).used].sort()).toEqual(['client', 'items', 'items[].name', 'items[].price', 'items[].qty', 'rate']);
    expect(() => filled(INVOICE, { items: Array.from({ length: MAX_REPEATS + 1 }, () => ({ name: 'x', qty: 1, price: 1 })) })).toThrow(/more than/);
    expect(fillSheet('nope', ROOT, {}).problems[0]?.severity).toBe('error');
  });
});

describe('growRanges', () => {
  it('grows only a range that ends on the row', () => {
    const grown = { sheet: 'S', end: 2, by: 3 };
    expect(growRanges('=SUM(A2:A2)+A2+SUM(A1:B3)+SUM(T!A2:A2)+SUM(B$2:A1)&"A2:A2"', 'S', grown)).toBe('=SUM(A2:A5)+A2+SUM(A1:B3)+SUM(T!A2:A2)+SUM(B$5:A1)&"A2:A2"');
    expect(growRanges('=SUM(A2:A2)+SUM(A$2:A$2)', 'S', grown, true)).toBe('=SUM(A2:A2)+SUM(A$2:A$5)');
  });
});
