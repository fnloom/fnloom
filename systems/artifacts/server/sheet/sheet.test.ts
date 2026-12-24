/**
 * Sheets: A1 helpers and the source's own form (one row per line, read back the same), references rewritten Excel's
 * way on insert, delete, rename, remove and copy, IronCalc evaluating (values, shown text, errors by cell), every op,
 * the check (root errors first, followers gathered, circular references, names and charts), assertions, grids,
 * outlines, the widgets' table, search text, XLSX and CSV both ways, and a PNG of a range with its chart.
 */
import { describe, expect, it } from 'vitest';
import { readWidgetFence } from '../../shared/embeds.ts';
import {
  a1, areaText, cellLines, chartRange, colName, colNumber, emptyWorkbook, parseCell, parseRange, readWorkbook, sheetChartSpec, sheetRef, shownText, splitSheet,
  usedArea, writeWorkbook, type Workbook,
} from '../../shared/sheet.ts';
import type { Outside } from '../pipeline.ts';
import {
  addSheet, checkAssertions, checkSheet, clearRange, copyFormula, defineName, evaluate, evaluatedOf, fillRange, findRange, formatRange, fromCsv, fromXlsx,
  looksLikeCsv, makeSheetFile, normalizeSheet, outlineBook, parseCsv, rangeTable, rangeTypst, readGrid, removeSheet, renameSheet, restructure, setCells, setChart, setFrozen,
  setWidths, sheetText, shiftFormula, sortRange, sourceOf, toCsv, toXlsx,
} from './index.ts';
import { renameInFormula, removeSheetInFormula, refsOf } from './refs.ts';
import { rangesOf } from './engine.ts';

/** Matchers typed as what they stand in for. */
const containing = (text: string): unknown => expect.stringContaining(text);
const anyText: unknown = expect.any(String);

const BUDGET: Workbook = {
  sheets: [{
    name: 'Budget',
    cells: { A1: 'Item', B1: 'Cost', A2: 'Rent', B2: 1200, A3: 'Food', B3: 450.5, A4: 'Total', B4: '=SUM(B2:B3)' },
    styles: { 'A1:B1': { bold: true }, 'B2:B4': { format: '$#,##0.00' } },
    widths: { A: 140 },
  }],
  names: { Total: 'Budget!$B$4' },
};

/** A change that must work. */
function ok(changed: { ok: true; book: Workbook } | { ok: false; problem: string }): Workbook {
  if (!changed.ok) { throw new Error(changed.problem); }
  return changed.book;
}

/** A change that must fail, with its problem. */
function problem(changed: { ok: true } | { ok: false; problem: string }): string {
  return changed.ok ? '' : changed.problem;
}

const outside = (widget: 'draws' | 'fails' = 'draws'): Outside => ({
  browserMermaid: () => Promise.resolve(undefined),
  widget: () => Promise.resolve(widget === 'draws' ? { svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200"><rect width="400" height="200" fill="#36c"/></svg>', width: 400, height: 200, title: 'Costs', readAt: 1 } : { problem: 'the widgets system is not installed' }),
  resource: () => Promise.resolve({ problem: 'none' }),
});

describe('sheet A1 helpers and the source', () => {
  it('reads and writes addresses and ranges', () => {
    expect(colName(1)).toBe('A');
    expect(colName(28)).toBe('AB');
    expect(colNumber('AB')).toBe(28);
    expect(parseCell('$B$12')).toEqual({ row: 12, col: 2 });
    expect(parseCell('B0')).toBeUndefined();
    expect(parseRange('Budget!B2:A1')).toEqual({ sheet: 'Budget', area: { top: 1, left: 1, bottom: 2, right: 2 } });
    expect(parseRange('\'My sheet\'!C:D')?.sheet).toBe('My sheet');
    expect(areaText(parseRange('C:D')?.area ?? { top: 0, left: 0, bottom: 0, right: 0 })).toBe('C:D');
    expect(areaText(parseRange('3:5')?.area ?? { top: 0, left: 0, bottom: 0, right: 0 })).toBe('3:5');
    expect(parseRange('A1:B2:C3')).toBeUndefined();
    expect(parseRange('nope')).toBeUndefined();
    expect(splitSheet('\'It\'\'s\'!A1')).toEqual({ sheet: 'It\'s', rest: 'A1' });
    expect(sheetRef('My sheet')).toBe('\'My sheet\'');
    expect(sheetRef('Budget')).toBe('Budget');
    expect(sheetRef('Q1')).toBe('\'Q1\'');
    expect(a1({ row: 3, col: 27 })).toBe('AA3');
    expect(chartRange('My sheet', 'A1:B3')).toBe('\'My sheet\'!A1:B3');
    expect(chartRange('Budget', 'Other!A1:B3')).toBe('Other!A1:B3');
    expect(usedArea({ cells: {} })).toBeUndefined();
  });

  it('writes one row of cells per line, reads it back the same, and places cells on their lines', () => {
    const text = writeWorkbook(BUDGET);
    expect(text).toContain('"A2": "Rent", "B2": 1200');
    const read = readWorkbook(text);
    expect(read.ok && read.book).toEqual(BUDGET);
    expect(cellLines(text).get('Budget!B4')).toBe(text.split('\n').findIndex((line) => line.includes('"B4"')) + 1);
    expect(readWorkbook('')).toEqual({ ok: true, book: emptyWorkbook() });
  });

  it('says why a source is not a workbook', () => {
    const bad = readWorkbook('{\n  "sheets": [\n    {"name": "A", "cells": {"A1": 1,}}\n  ]\n}');
    expect(bad).toMatchObject({ ok: false });
    expect(readWorkbook('{"sheets": []}')).toMatchObject({ ok: false, problem: containing('isn\'t a workbook') });
    expect(readWorkbook('{"sheets": [{"name": "A", "cells": {}}, {"name": "a", "cells": {}}]}')).toMatchObject({ ok: false, problem: containing('Two sheets') });
    expect(readWorkbook('{"sheets": [{"name": "A", "cells": {"$A$1": 1}}]}')).toMatchObject({ ok: false, problem: containing('not a cell address') });
    expect(shownText({ cells: { A1: '\'001', A2: true, A3: 2 } }, 'A1')).toBe('001');
    expect(shownText({ cells: { A2: true } }, 'A2')).toBe('TRUE');
    expect(shownText({ cells: {} }, 'Z9')).toBe('');
  });

  it('makes a sheet chart a widget spec over artifacts/sheet_table, and reads the sheet fence shorthand', () => {
    expect(sheetChartSpec('rec_1', 'Budget!A1:B3', 'pie', 'Costs')).toMatchObject({ source: 'artifacts/sheet_table', visuals: [{ visual: 'part', style: 'pie', bind: { itemName: ['c1'], value: ['c2'] } }, { visual: 'table' }], args: { id: { show: 'pinned', value: { literal: 'rec_1' } } } });
    expect(sheetChartSpec('rec_1', 'A1:D5', 'bar', 'Costs').visuals[0]?.bind).toEqual({ x: ['c1'], y: ['c2', 'c3', 'c4'] });
    expect(sheetChartSpec('rec_1', 'nope', 'bar', 'Costs').visuals[0]?.bind).toEqual({ x: ['c1'], y: ['c2'] });
    for (const type of ['bar', 'stacked', 'horizontal', 'line', 'area', 'doughnut'] as const) { expect(sheetChartSpec('rec_1', 'A1:B2', type, 'x').visuals[0]?.style).toBe(type === 'bar' ? 'bar' : type); }
    const fence = readWidgetFence('{"sheet": "rec_01JDOC0000000000000000000", "range": "Budget!A1:B3", "chart": "line", "title": "Costs"}');
    expect(fence.ok && 'spec' in fence.embed && fence.embed.spec.source).toBe('artifacts/sheet_table');
    expect(readWidgetFence('{"sheet": "nope", "range": "A1"}')).toMatchObject({ ok: false, problem: containing('sheet chart fence') });
  });
});

describe('references', () => {
  it('moves references on insert and delete, Excel\'s way', () => {
    const insert = { sheet: 'Budget', axis: 'row' as const, at: 3, count: 2 };
    expect(shiftFormula('=SUM(B2:B3)+B1', 'Budget', insert)).toBe('=SUM(B2:B5)+B1');
    expect(shiftFormula('=Other!B5', 'Budget', insert)).toBe('=Other!B5');
    expect(shiftFormula('=Budget!$B$4*2', 'Other', insert)).toBe('=Budget!$B$6*2');
    const remove = { sheet: 'Budget', axis: 'row' as const, at: 2, count: -1 };
    expect(shiftFormula('=SUM(B2:B3)', 'Budget', remove)).toBe('=SUM(B2:B2)');
    expect(shiftFormula('=B2+B5', 'Budget', remove)).toBe('=#REF!+B4');
    expect(shiftFormula('=SUM(B2:B2)', 'Budget', remove)).toBe('=SUM(#REF!)');
    expect(shiftFormula('=SUM(C:C)', 'Budget', remove)).toBe('=SUM(C:C)');
    expect(shiftFormula('="B2 stays"&B3', 'Budget', remove)).toBe('="B2 stays"&B2');
    const cols = { sheet: 'Budget', axis: 'col' as const, at: 2, count: 1 };
    expect(shiftFormula('=SUM(A1:C1)+LOG10(B1)', 'Budget', cols)).toBe('=SUM(A1:D1)+LOG10(C1)');
    expect(shiftFormula('=SUM(2:2)', 'Budget', cols)).toBe('=SUM(2:2)');
  });

  it('renames, removes and copies', () => {
    expect(renameInFormula('=Budget!A1+\'Budget\'!B2+A3', 'budget', 'My plan')).toBe('=\'My plan\'!A1+\'My plan\'!B2+A3');
    expect(removeSheetInFormula('=Gone!A1+A2', 'Gone')).toBe('=#REF!+A2');
    expect(copyFormula('=B2*$C$1+SUM(B:B)', 2, 1)).toBe('=C4*$C$1+SUM(C:C)');
    expect(copyFormula('=A1', -1, 0)).toBe('=#REF!');
    expect(copyFormula('=A1', 0, 0)).toBe('=A1');
    expect(refsOf('=SUM(B2:B3)+Other!C1+D:D', 'Budget')).toEqual([
      { sheet: 'Budget', top: 2, bottom: 3, left: 2, right: 2 },
      { sheet: 'Other', top: 1, bottom: 1, left: 3, right: 3 },
      { sheet: 'Budget', top: 1, bottom: 1_048_576, left: 4, right: 4 },
    ]);
  });
});

describe('the engine', () => {
  it('evaluates values, shown text and errors', () => {
    const evaluated = evaluate({ sheets: [{ name: 'S', cells: { A1: 2, A2: '=A1/0', A3: '\'007', A4: true, A5: '5%', A6: '=foo(1)' } }] });
    const cells = evaluated.sheets[0]?.cells;
    expect(cells?.get('A2')).toMatchObject({ error: '#DIV/0!' });
    expect(cells?.get('A3')).toMatchObject({ value: '007', text: '007' });
    expect(cells?.get('A4')?.value).toBe(true);
    expect(cells?.get('A5')).toMatchObject({ value: 0.05, text: '5%' });
    expect(evaluated.book.sheets[0]?.shown).toEqual({ A2: '#DIV/0!', A6: '#NAME?' });
    const budget = evaluate(BUDGET);
    expect(budget.sheets[0]?.cells.get('B4')).toMatchObject({ value: 1650.5, text: '$1,650.50' });
  });

  it('says what can\'t be built: a bad name, a bad or huge format range, a bad width key', () => {
    const evaluated = evaluate({
      sheets: [{ name: 'S', cells: { A1: 1 }, styles: { nope: { bold: true }, 'A1:Z5000': { bold: true }, 'C:C': { italic: true }, '2:2': { fill: '#eee' } }, widths: { '1': 20 }, frozen: { rows: 1, cols: 1 } }],
      names: { Bad: 'S!!A1' },
    });
    const messages = evaluated.problems.map((each) => each.message).join('\n');
    expect(messages).toContain('named range Bad');
    expect(messages).toContain('"nope"');
    expect(messages).toContain('covers 130000 cells');
    expect(messages).toContain('width key "1"');
  });

  it('writes XLSX with formulas and formats and reads it back', () => {
    const book: Workbook = { ...BUDGET, sheets: [...BUDGET.sheets, { name: 'Other', cells: { A1: '=Total*2', A2: '\'123' }, frozen: { rows: 1 }, styles: { A1: { italic: true, color: '#c00', fill: '#ffeeaa', align: 'center', wrap: true, underline: true } } }] };
    const bytes = toXlsx(book);
    expect(bytes.byteLength).toBeGreaterThan(1000);
    const back = fromXlsx(bytes);
    const [budget, other] = back.book.sheets;
    expect(budget?.cells).toMatchObject({ A1: 'Item', B2: 1200, B4: '=SUM(B2:B3)' });
    expect(budget?.styles?.['A1:B1']).toMatchObject({ bold: true });
    expect(Object.values(budget?.styles ?? {}).some((format) => format.format === '$#,##0.00')).toBe(true);
    expect(budget?.widths?.['A']).toBe(140);
    expect(other?.cells['A2']).toBe('\'123');
    expect(other?.frozen).toEqual({ rows: 1 });
    expect(other?.styles?.['A1']).toMatchObject({ italic: true, underline: true, align: 'center', wrap: true });
    expect(back.book.names).toEqual({ Total: 'Budget!$B$4' });
    expect(evaluate(back.book).sheets[1]?.cells.get('A1')?.value).toBe(3301);
  });

  it('gathers same-format cells into ranges', () => {
    const bold = { bold: true };
    expect(rangesOf([{ row: 1, col: 1, format: bold }, { row: 1, col: 2, format: bold }, { row: 2, col: 1, format: bold }, { row: 2, col: 2, format: bold }, { row: 4, col: 1, format: {} }])).toEqual({ 'A1:B2': bold });
  });

  it('reads and writes CSV', () => {
    expect(parseCsv('a;b\n"x;""y""";2\r\n')).toEqual([['a', 'b'], ['x;"y"', '2']]);
    expect(parseCsv('a\tb\nc\td')).toEqual([['a', 'b'], ['c', 'd']]);
    const book = fromCsv('Item,Cost\nRent,1200\n=cmd,-3\n');
    expect(book.sheets[0]?.cells).toEqual({ A1: 'Item', B1: 'Cost', A2: 'Rent', B2: 1200, A3: '\'=cmd', B3: -3 });
    expect(looksLikeCsv('Item,Cost\n1,2')).toBe(true);
    expect(looksLikeCsv('{"sheets": []}')).toBe(false);
    const csv = toCsv(evaluate({ sheets: [{ name: 'S', cells: { A1: 'a,b', B1: true, A2: '=1/0', C3: 3 } }] }), 'S');
    expect(csv).toBe('"a,b",TRUE,\r\n#DIV/0!,,\r\n,,3\r\n');
    expect(toCsv(evaluate(BUDGET), 'Nope')).toBe('');
  });
});

describe('sheet ops', () => {
  it('sets a block, clears cells, and refuses blocks that don\'t fit', () => {
    const book = ok(setCells(BUDGET, 'A5', [['Fun', 75], [null, '=B5*2']]));
    expect(book.sheets[0]?.cells).toMatchObject({ A5: 'Fun', B5: 75, B6: '=B5*2' });
    expect(ok(setCells(book, 'Budget!A5:B5', [['', null]])).sheets[0]?.cells['A5']).toBeUndefined();
    expect(problem(setCells(BUDGET, 'A1:C3', [[1]]))).toContain('values is 1 by 1');
    expect(problem(setCells(BUDGET, 'A1', []))).toContain('empty');
    expect(problem(setCells(BUDGET, 'Nope!A1', [[1]]))).toContain('no sheet "Nope"');
    expect(problem(setCells(BUDGET, 'zz', [[1]]))).toContain('not a range');
    const cleared = ok(clearRange(BUDGET, 'A1:B1', true));
    expect(cleared.sheets[0]?.cells['A1']).toBeUndefined();
    expect(cleared.sheets[0]?.styles?.['A1:B1']).toBeUndefined();
  });

  it('fills formulas the way a spreadsheet copies them', () => {
    const base = ok(setCells({ sheets: [{ name: 'S', cells: {} }] }, 'A1', [[1, 2, '=A1*B1*$A$1']]));
    const filled = ok(fillRange(base, 'A1:C1', 'A1:C3'));
    expect(filled.sheets[0]?.cells).toMatchObject({ A2: 1, C2: '=A2*B2*$A$1', C3: '=A3*B3*$A$1' });
    expect(problem(fillRange(base, 'A1', 'Other!A1:A2'))).toContain('no sheet');
  });

  it('inserts and deletes rows and columns with everything that refers to them', () => {
    const inserted = ok(restructure({ ...BUDGET, sheets: [{ ...BUDGET.sheets[0] ?? { name: 'Budget', cells: {} }, charts: [{ title: 'Costs', range: 'A1:B3', type: 'bar' }] }] }, 'Budget', 'row', 3, 2));
    const sheet = inserted.sheets[0];
    expect(sheet?.cells).toMatchObject({ A5: 'Food', B6: '=SUM(B2:B5)' });
    expect(sheet?.styles).toMatchObject({ 'B2:B6': { format: '$#,##0.00' } });
    expect(sheet?.charts?.[0]?.range).toBe('A1:B5');
    expect(inserted.names).toEqual({ Total: 'Budget!$B$6' });
    const deleted = ok(restructure(BUDGET, undefined, 'row', 2, -1));
    expect(deleted.sheets[0]?.cells).toMatchObject({ A2: 'Food', B3: '=SUM(B2:B2)' });
    expect(evaluate(deleted).sheets[0]?.cells.get('B3')?.value).toBe(450.5);
    const cols = ok(restructure(BUDGET, 'Budget', 'col', 1, 1));
    expect(cols.sheets[0]?.widths).toEqual({ B: 140 });
    expect(cols.sheets[0]?.cells['C4']).toBe('=SUM(C2:C3)');
    const gone = ok(restructure(BUDGET, 'Budget', 'col', 1, -1));
    expect(gone.sheets[0]?.widths).toEqual({});
    expect(problem(restructure(BUDGET, 'Budget', 'row', 0, 1))).toContain('off the sheet');
    expect(problem(restructure(BUDGET, 'Budget', 'row', 2, 0))).toContain('count is 0');
    expect(problem(restructure(BUDGET, 'Nope', 'row', 2, 1))).toContain('no sheet');
  });

  it('formats ranges, widths and frozen panes', () => {
    const formatted = ok(formatRange(BUDGET, 'B2:B4', { bold: true }, false));
    expect(formatted.sheets[0]?.styles?.['B2:B4']).toEqual({ format: '$#,##0.00', bold: true });
    const reset = ok(formatRange(BUDGET, 'A1:B4', { italic: true }, true));
    expect(reset.sheets[0]?.styles).toEqual({ 'A1:B4': { italic: true } });
    expect(ok(setWidths(BUDGET, 'B:C', 120)).sheets[0]?.widths).toEqual({ A: 140, B: 120, C: 120 });
    expect(problem(setWidths(BUDGET, 'A:IV', 10))).toContain('200 columns');
    const frozen = ok(setFrozen(BUDGET, 'Budget', 1, undefined));
    expect(frozen.sheets[0]?.frozen).toEqual({ rows: 1 });
    expect(ok(setFrozen(frozen, 'Budget', 0, 0)).sheets[0]?.frozen).toBeUndefined();
    expect(problem(formatRange(BUDGET, 'x', {}, false))).toContain('not a range');
  });

  it('defines and removes names', () => {
    const named = ok(defineName(BUDGET, 'Costs', 'B2:B3'));
    expect(named.names).toMatchObject({ Costs: 'Budget!$B$2:$B$3' });
    expect(ok(defineName(named, 'costs', null)).names).toEqual({ Total: 'Budget!$B$4' });
    expect(problem(defineName(BUDGET, 'Q1', 'B2'))).toContain('can\'t be a name');
    expect(problem(defineName(BUDGET, 'Nothing', null))).toContain('no named range');
    expect(problem(defineName(BUDGET, 'X', 'oops'))).toContain('not a range');
    expect(problem(defineName(BUDGET, 'X', 'Gone!A1'))).toContain('no sheet');
  });

  it('adds, renames and removes sheets', () => {
    const two = ok(addSheet(BUDGET, 'Summary'));
    const linked = ok(setCells(two, 'Summary!A1', [['=Budget!B4']]));
    const renamed = ok(renameSheet(linked, 'Budget', 'Spend plan'));
    expect(renamed.sheets[1]?.cells['A1']).toBe('=\'Spend plan\'!B4');
    expect(renamed.names).toEqual({ Total: '\'Spend plan\'!$B$4' });
    expect(evaluate(renamed).sheets[1]?.cells.get('A1')?.value).toBe(1650.5);
    const removed = ok(removeSheet(renamed, 'Spend plan'));
    expect(removed.sheets.map((sheet) => sheet.name)).toEqual(['Summary']);
    expect(removed.sheets[0]?.cells['A1']).toBe('=#REF!');
    expect(removed.names).toEqual({});
    expect(problem(addSheet(BUDGET, 'budget'))).toContain('already');
    expect(problem(addSheet(BUDGET, 'a/b'))).toContain('can\'t name');
    expect(ok(addSheet(two, 'Middle', 'Budget')).sheets.map((sheet) => sheet.name)).toEqual(['Budget', 'Middle', 'Summary']);
    expect(problem(removeSheet(BUDGET, 'Budget'))).toContain('at least one');
    expect(problem(renameSheet(two, 'Budget', 'summary'))).toContain('already');
  });

  it('sorts rows by evaluated values, keeping the header and moving formulas with their row', () => {
    const book = ok(setCells({ sheets: [{ name: 'S', cells: {} }] }, 'A1', [['Name', 'N', 'Twice'], ['b', 2, '=B2*2'], ['a', 3, '=B3*2'], ['c', null, '=B4*2']]));
    const sorted = ok(sortRange(book, evaluate(book), 'A1:C4', [{ column: 'B', descending: true }], true));
    expect(sorted.sheets[0]?.cells).toMatchObject({ A2: 'a', C2: '=B2*2', A3: 'b', A4: 'c' });
    const byName = ok(sortRange(book, evaluate(book), 'A2:C4', [{ column: 'A' }], false));
    expect(byName.sheets[0]?.cells['A2']).toBe('a');
    expect(problem(sortRange(book, evaluate(book), 'A1:C4', [{ column: 'Z' }], true))).toContain('"Z"');
    expect(problem(sortRange(book, evaluate(book), 'A:C', [{ column: 'A' }], true))).toContain('block');
  });

  it('adds, replaces and removes charts', () => {
    const charted = ok(setChart(BUDGET, 'Budget', { title: 'Costs', range: 'A1:B3', type: 'bar' }, false));
    expect(charted.sheets[0]?.charts).toEqual([{ title: 'Costs', range: 'A1:B3', type: 'bar' }]);
    expect(ok(setChart(charted, undefined, { title: 'costs', range: 'A1:B3', type: 'pie' }, false)).sheets[0]?.charts?.[0]?.type).toBe('pie');
    expect(ok(setChart(charted, 'Budget', { title: 'Costs', range: 'A1', type: 'bar' }, true)).sheets[0]?.charts).toBeUndefined();
    expect(problem(setChart(BUDGET, 'Budget', { title: 'X', range: 'A1', type: 'bar' }, true))).toContain('no chart');
    expect(problem(setChart(BUDGET, 'Budget', { title: 'X', range: 'A:B', type: 'bar' }, false))).toContain('block');
  });
});

describe('the sheet check and reads', () => {
  it('lists root errors with their cell and line, gathers followers, and names a circular loop', () => {
    const source = normalizeSheet(writeWorkbook({ sheets: [{ name: 'S', cells: { A1: '=1/0', A2: '=A1+1', A3: '=A4', A4: '=A3', A5: '=NOPE()', A6: 1 } }], names: { Bad: 'Missing!$A$1', Odd: 'zz' } }));
    const { problems } = checkSheet(source);
    const messages = problems.map((each) => each.message);
    expect(messages.find((text) => text.includes('S!A1'))).toContain('divides by zero');
    expect(problems.find((each) => each.where === 'S!A1')?.line).toBe(source.split('\n').findIndex((line) => line.includes('"A1": "=1/0"')) + 1);
    expect(messages.some((text) => text.includes('#NAME?'))).toBe(true);
    expect(messages.some((text) => text.startsWith('Circular reference: S!A3, S!A4'))).toBe(true);
    expect(messages.some((text) => text.includes('1 more cell shows an error only because it reads'))).toBe(true);
    expect(messages.some((text) => text.includes('named range Bad'))).toBe(true);
    expect(messages.some((text) => text.includes('named range Odd'))).toBe(true);
    expect(checkSheet('{"sheets": 1}').problems[0]).toMatchObject({ severity: 'error' });
    expect(checkSheet('').problems).toEqual([{ severity: 'warning', message: containing('empty') }]);
    const charted = writeWorkbook({ sheets: [{ name: 'S', cells: { A1: 1 }, charts: [{ title: 'C', range: 'Gone!A1:B2', type: 'bar' }] }] });
    expect(checkSheet(charted).problems[0]?.message).toContain('The chart "C"');
  });

  it('checks assertions', () => {
    const evaluated = evaluate(BUDGET);
    expect(checkAssertions(evaluated, [
      { cell: 'B4', equals: 1650.5 }, { cell: 'Budget!B4', between: [0, 100] }, { cell: 'A1', equals: 'Item' }, { cell: 'zz' }, { cell: 'B4', notError: true },
    ]).map((each) => each.ok)).toEqual([true, false, true, false, true]);
    expect(checkAssertions(evaluate({ sheets: [{ name: 'S', cells: { A1: '=1/0' } }] }), [{ cell: 'A1', notError: true }])[0]?.message).toContain('#DIV/0!');
    expect(checkAssertions(evaluated, [{ cell: 'B4', equals: 2 }])[0]?.message).toContain('not 2');
  });

  it('reads a grid of values, formulas or both, capped', () => {
    const evaluated = evaluate(BUDGET);
    const values = readGrid(evaluated, undefined, 'values');
    expect(values.ok && values.grid).toContain('| 4 | Total | $1,650.50 |');
    const both = readGrid(evaluated, 'B4', 'both');
    expect(both.ok && both.grid).toContain('=SUM(B2:B3) → $1,650.50');
    const formulas = readGrid(evaluated, 'A:B', 'formulas');
    expect(formulas.ok && formulas.range).toBe('A1:B4');
    const big = evaluate({ sheets: [{ name: 'S', cells: { A1: 1, A500: 2 } }] });
    const capped = readGrid(big, undefined, 'values');
    expect(capped.ok && capped.more).toContain('rows 201–500');
    expect(readGrid(evaluated, 'zz', 'values')).toMatchObject({ ok: false });
    expect(readGrid(evaluated, undefined, 'values', 'Nope')).toMatchObject({ ok: false });
  });

  it('outlines the workbook, gives the widgets a table, and gives search its text', () => {
    const book: Workbook = { ...BUDGET, sheets: [{ ...BUDGET.sheets[0] ?? { name: 'Budget', cells: {} }, charts: [{ title: 'Costs', range: 'A1:B3', type: 'bar' }], frozen: { rows: 1 } }] };
    const outline = outlineBook(evaluate(book));
    expect(outline.sheets[0]).toMatchObject({ name: 'Budget', used: 'A1:B4', formulas: 1, errors: 0, header: ['Item', 'Cost'], charts: [{ title: 'Costs' }], frozen: { rows: 1 } });
    expect(outline.names).toEqual([{ name: 'Total', ref: 'Budget!$B$4' }]);
    const table = rangeTable(evaluate(book), 'Budget!A1:B3', true);
    expect(table.ok && table.table.columns).toEqual([{ name: 'c1', label: 'Item', kind: 'text', nullable: false }, { name: 'c2', label: 'Cost', kind: 'number', nullable: false }]);
    expect(table.ok && table.table.rows).toEqual([['Rent', 1200], ['Food', 450.5]]);
    const plain = rangeTable(evaluate({ sheets: [{ name: 'S', cells: { A1: 1, A2: 2, B1: 'x', B2: 'x' } }] }), 'A:B', false);
    expect(plain.ok && plain.table.columns.map((column) => column.label)).toEqual(['A', 'B']);
    expect(rangeTable(evaluate(book), 'zz', true)).toMatchObject({ ok: false });
    expect(sheetText(book)).toContain('Item · Cost');
    expect(sheetText(book)).toContain('Rent');
    expect(sheetText(book)).toContain('Total');
  });
});

describe('sheet files', () => {
  it('normalizes sources (CSV becomes a workbook; a broken one is left for its check)', () => {
    const fromText = normalizeSheet('Item,Cost\nRent,1200');
    expect(fromText).toContain('"A2": "Rent", "B2": 1200');
    expect(normalizeSheet('{broken')).toBe('{broken');
    expect(normalizeSheet(writeWorkbook(BUDGET))).toContain('"shown"');
    expect(sourceOf(BUDGET)).toContain('"B4": "$1,650.50"');
    expect(evaluatedOf('{bad')).toMatchObject({ problem: anyText });
  });

  it('draws a number too wide for its column as #s and cuts off a word, not over the cell beside it', async () => {
    const book: Workbook = { sheets: [{ name: 'S', cells: { A1: 5, B1: 1234567, C1: 1234567, B2: 'Price' }, widths: { B: 20 } }] };
    const typst = rangeTypst(evaluate(book), 0, { top: 1, left: 1, bottom: 2, right: 3 });
    expect(typst.match(/repeat\[/g)).toHaveLength(1);
    expect(typst.match(/clip: true/g)).toHaveLength(1);
    expect(await makeSheetFile({ id: 'rec_1', title: 'S', source: writeWorkbook(book), format: 'png' }, outside())).toHaveProperty('bytes');
  });

  it('makes XLSX, CSV, JSON and a PNG of a range with its chart', async () => {
    const source = normalizeSheet(writeWorkbook({ ...BUDGET, sheets: [{ ...BUDGET.sheets[0] ?? { name: 'Budget', cells: {} }, charts: [{ title: 'Costs', range: 'A1:B3', type: 'bar' }] }, { name: 'Two', cells: { A1: 1 } }] }));
    const input = { id: 'rec_1', title: 'Budget', source };
    const xlsx = await makeSheetFile({ ...input, format: 'xlsx' }, outside());
    expect('bytes' in xlsx && xlsx.notes.join(' ')).not.toContain('Charts');
    const csv = await makeSheetFile({ ...input, format: 'csv' }, outside());
    expect('bytes' in csv && new TextDecoder().decode(csv.bytes)).toContain('Total,1650.5');
    expect('bytes' in csv && csv.notes[0]).toContain('one sheet');
    expect(await makeSheetFile({ ...input, format: 'csv', sheet: 'Nope' }, outside())).toMatchObject({ problem: anyText });
    const json = await makeSheetFile({ ...input, format: 'json' }, outside());
    expect('bytes' in json && json.mime).toBe('application/json');
    const png = await makeSheetFile({ ...input, format: 'png' }, outside());
    expect('bytes' in png && png.width).toBe(1200);
    expect('bytes' in png && png.height).toBeGreaterThan(200);
    const failed = await makeSheetFile({ ...input, format: 'png' }, outside('fails'));
    expect('bytes' in failed && failed.notes.join(' ')).toContain('couldn\'t be drawn');
    const range = await makeSheetFile({ ...input, format: 'png', range: 'A1:B2', width: 600 }, outside());
    expect('bytes' in range && range.width).toBe(600);
    const wide = await makeSheetFile({ id: 'rec_1', title: 'W', source: writeWorkbook({ sheets: [{ name: 'S', cells: { A1: 1, AZ200: 2 } }] }), format: 'png' }, outside());
    expect('bytes' in wide && wide.notes[0]).toContain('Only A1:Z80');
    expect(await makeSheetFile({ ...input, format: 'png', range: 'zz' }, outside())).toMatchObject({ problem: anyText });
    expect(await makeSheetFile({ ...input, format: 'pdf' }, outside())).toMatchObject({ problem: containing('xlsx, csv, json or png') });
    expect(await makeSheetFile({ ...input, source: '{bad', format: 'xlsx' }, outside())).toMatchObject({ problem: anyText });
    expect(findRange(BUDGET, 'B2')).toMatchObject({ index: 0 });
  });
});
