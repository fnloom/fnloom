/**
 * Reading a workbook the way a model reads it best: a grid of a range as a Markdown table with column letters and row
 * numbers (values as shown, formulas, or both), an outline of the workbook (each sheet's used range, header row,
 * formulas, errors, charts; the named ranges), a range as a table for the widgets system to draw charts from, and
 * the text search reads.
 */
import type { ResultTable } from '@fnloom/core';
import { a1, areaText, cellsOf, colName, isFormula, MAX_COL, MAX_ROW, shownText, tableColumn, usedArea, type Area, type SheetData, type Workbook } from '../../shared/sheet.ts';
import type { Evaluated } from './engine.ts';
import { findRange, findSheet } from './ops.ts';

/** How a grid shows its cells. */
export type GridShow = 'values' | 'formulas' | 'both';

/** The most rows and cells a grid read shows. */
export const GRID_ROWS = 200;
export const GRID_CELLS = 3_000;

/** A cell's text made safe inside a Markdown table. */
function cellText(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/** A range read as a grid, or why not. */
export type Grid = { readonly ok: true; readonly sheet: string; readonly range: string; readonly grid: string; readonly more?: string; readonly errors: number } | { readonly ok: false; readonly problem: string };

/** A range (the sheet's used area by default) as a Markdown table: column letters across, row numbers down. */
export function readGrid(evaluated: Evaluated, range: string | undefined, show: GridShow, sheetName?: string): Grid {
  const book = evaluated.book;
  let index: number;
  let area: Area;
  if (range === undefined) {
    const found = findSheet(book, sheetName);
    if (typeof found === 'string') { return { ok: false, problem: found }; }
    index = found.index;
    area = usedArea(found.sheet) ?? { top: 1, left: 1, bottom: 1, right: 1 };
  } else {
    const found = findRange(book, range, sheetName);
    if (typeof found === 'string') { return { ok: false, problem: found }; }
    index = found.index;
    const used = usedArea(found.sheet) ?? { top: 1, left: 1, bottom: 1, right: 1 };
    // whole rows or columns stop at the used area
    area = {
      top: found.area.top, left: found.area.left,
      bottom: found.area.bottom === MAX_ROW ? Math.max(found.area.top, used.bottom) : found.area.bottom,
      right: found.area.right === MAX_COL ? Math.max(found.area.left, used.right) : found.area.right,
    };
  }
  const sheet = book.sheets[index];
  const results = evaluated.sheets[index]?.cells;
  if (sheet === undefined) { return { ok: false, problem: 'The sheet is gone.' }; }
  const width = area.right - area.left + 1;
  const rows = Math.min(area.bottom - area.top + 1, GRID_ROWS, Math.max(1, Math.floor(GRID_CELLS / width)));
  const right = Math.min(area.right, area.left + Math.max(0, Math.floor(GRID_CELLS / Math.max(1, rows))) - 1);
  const shownArea: Area = { ...area, bottom: area.top + rows - 1, right };
  const header = ['', ...Array.from({ length: right - area.left + 1 }, (_, at) => colName(area.left + at))];
  const lines = [`| ${header.join(' | ')} |`, `|${header.map(() => '---').join('|')}|`];
  let errors = 0;
  for (let row = shownArea.top; row <= shownArea.bottom; row += 1) {
    const texts: string[] = [String(row)];
    for (let col = shownArea.left; col <= shownArea.right; col += 1) {
      const key = a1({ row, col });
      const input = sheet.cells[key];
      const result = results?.get(key);
      if (result?.error !== undefined) { errors += 1; }
      const value = result?.text ?? shownText(sheet, key);
      let text = value;
      if (show === 'formulas') { text = input === undefined ? '' : String(input); }
      if (show === 'both' && input !== undefined && isFormula(input)) { text = `${input} → ${value}`; }
      texts.push(cellText(text));
    }
    lines.push(`| ${texts.join(' | ')} |`);
  }
  const more: string[] = [];
  if (shownArea.bottom < area.bottom) { more.push(`rows ${String(shownArea.bottom + 1)}–${String(area.bottom)}`); }
  if (shownArea.right < area.right) { more.push(`columns ${colName(shownArea.right + 1)}–${colName(area.right)}`); }
  return {
    ok: true, sheet: sheet.name, range: areaText(shownArea), grid: lines.join('\n'), errors,
    ...(more.length === 0 ? {} : { more: `Not shown: ${more.join(' and ')}; read them with a smaller range.` }),
  };
}

/** One sheet in the outline. */
export interface SheetOutline {
  readonly name: string;
  readonly used: string;
  readonly cells: number;
  readonly formulas: number;
  readonly errors: number;
  readonly header: string[];
  readonly charts: Array<{ title: string; type: string; range: string }>;
  readonly frozen?: { rows?: number | undefined; cols?: number | undefined } | undefined;
  readonly looks?: string;
}

/** What else a sheet has, in words (merged cells, hidden rows and columns, rules, tables, validations, notes, links, protection). */
export function looksOf(sheet: SheetData): string | undefined {
  const count = (n: number, one: string, many: string) => (n === 0 ? [] : [`${String(n)} ${n === 1 ? one : many}`]);
  const parts = [
    ...(sheet.merges === undefined || sheet.merges.length === 0 ? [] : [`merged ${sheet.merges.slice(0, 6).join(', ')}${sheet.merges.length > 6 ? ', …' : ''}`]),
    ...(sheet.hidden === undefined || sheet.hidden.length === 0 ? [] : [`hidden ${sheet.hidden.join(', ')}`]),
    ...count(sheet.rules?.length ?? 0, 'rule', 'rules'),
    ...(sheet.tables ?? []).map((table) => `a ${table.look} table on ${table.range}${table.filter === true ? ' with filters' : ''}`),
    ...(sheet.validations ?? []).map((validation) => `${validation.list !== undefined ? 'a dropdown' : validation.number !== undefined ? 'a number rule' : 'a date rule'} on ${validation.range}`),
    ...count(Object.keys(sheet.notes ?? {}).length, 'note', 'notes'),
    ...count(Object.keys(sheet.links ?? {}).length, 'link', 'links'),
    ...(sheet.gridlines === false ? ['no gridlines'] : []),
    ...(sheet.protect === undefined ? [] : [`protected${sheet.protect.editable === undefined ? '' : ` (editable ${sheet.protect.editable.join(', ')})`}`]),
  ];
  return parts.length === 0 ? undefined : parts.join('; ');
}

/** The workbook at a glance: each sheet's used range, its first row's text, its formulas and errors, charts; the named ranges. */
export function outlineBook(evaluated: Evaluated): { sheets: SheetOutline[]; names: Array<{ name: string; ref: string }> } {
  const sheets = evaluated.book.sheets.map((sheet, index): SheetOutline => {
    const used = usedArea(sheet);
    const results = evaluated.sheets[index]?.cells;
    const header: string[] = [];
    if (used !== undefined) {
      for (let col = used.left; col <= Math.min(used.right, used.left + 25); col += 1) { header.push(shownText(sheet, a1({ row: used.top, col }))); }
    }
    return {
      name: sheet.name, used: used === undefined ? '' : areaText(used), cells: Object.keys(sheet.cells).length,
      formulas: Object.values(sheet.cells).filter((input) => isFormula(input)).length,
      errors: [...(results?.values() ?? [])].filter((result) => result.error !== undefined).length,
      header, charts: (sheet.charts ?? []).map((chart) => ({ title: chart.title, type: chart.type, range: chart.range })),
      ...(sheet.frozen === undefined ? {} : { frozen: sheet.frozen }),
      ...((looks) => (looks === undefined ? {} : { looks }))(looksOf(sheet)),
    };
  });
  return { sheets, names: Object.entries(evaluated.book.names ?? {}).map(([name, ref]) => ({ name, ref })) };
}

/** A range as a table: its first row names the columns; number columns hold numbers. For charts drawn by widgets. */
export function rangeTable(evaluated: Evaluated, range: string, header: boolean, categories = false): { ok: true; table: ResultTable } | { ok: false; problem: string } {
  const found = findRange(evaluated.book, range);
  if (typeof found === 'string') { return { ok: false, problem: found }; }
  const used = usedArea(found.sheet);
  const area: Area = {
    ...found.area,
    bottom: found.area.bottom === MAX_ROW ? (used?.bottom ?? 1) : found.area.bottom,
    right: found.area.right === MAX_COL ? (used?.right ?? 1) : found.area.right,
  };
  const results = evaluated.sheets[found.index]?.cells;
  const valueAt = (row: number, col: number) => {
    const result = results?.get(a1({ row, col }));
    if (result === undefined || result.error !== undefined) { return null; }
    // years and dates that name a chart's categories are words, as the cells show them
    return categories && col === area.left && row > area.top && typeof result.value === 'number' ? result.text : result.value;
  };
  // columns are named by place (c1, c2, …) so a chart binds them from the range alone; the header is the label
  const names: string[] = [];
  const labels: string[] = [];
  for (let col = area.left; col <= area.right; col += 1) {
    const raw = header ? String(valueAt(area.top, col) ?? '').trim() : '';
    names.push(tableColumn(col - area.left));
    labels.push(raw === '' ? colName(col) : raw);
  }
  const rows: Array<Array<string | number | boolean | null>> = [];
  for (let row = header ? area.top + 1 : area.top; row <= Math.min(area.bottom, area.top + 5000); row += 1) {
    const values: Array<string | number | boolean | null> = [];
    for (let col = area.left; col <= area.right; col += 1) { values.push(valueAt(row, col)); }
    if (values.some((value) => value !== null && value !== '')) { rows.push(values); }
  }
  const columns = names.map((name, index) => {
    const values = rows.map((row) => row[index]).filter((value) => value !== null && value !== undefined && value !== '');
    const numbers = values.length > 0 && values.every((value) => typeof value === 'number');
    const whole = numbers && values.every((value) => Number.isInteger(value));
    const kind: 'integer' | 'number' | 'boolean' | 'text' = numbers ? (whole ? 'integer' : 'number') : values.length > 0 && values.every((value) => typeof value === 'boolean') ? 'boolean' : 'text';
    return { name, label: labels[index] ?? name, kind, nullable: values.length < rows.length };
  });
  // text in a number column (a stray label) is left out of the column's numbers
  const typed = rows.map((row) => row.map((value, index) => {
    const kind = columns[index]?.kind;
    if (kind === 'text') { return value === null ? null : String(value); }
    return value;
  }));
  return { ok: true, table: { columns, rows: typed, offset: 0, total: typed.length, truncated: false, sort: [] } };
}

/** What search reads of a workbook: sheet names, each sheet's first row, then every text cell once, and named ranges. */
export function sheetText(book: Workbook): string {
  const parts: string[] = [];
  for (const sheet of book.sheets) {
    parts.push(sheet.name);
    const used = usedArea(sheet);
    const seen = new Set<string>();
    if (used !== undefined) {
      const header: string[] = [];
      for (let col = used.left; col <= used.right; col += 1) { header.push(shownText(sheet, a1({ row: used.top, col }))); }
      parts.push(header.filter((text) => text !== '').join(' · '));
    }
    const words: string[] = [];
    for (const { input } of cellsOf(sheet)) {
      if (typeof input !== 'string' || input.startsWith('=')) { continue; }
      const text = input.replace(/^'/, '').trim();
      if (text === '' || seen.has(text)) { continue; }
      seen.add(text);
      words.push(text);
      if (words.join(' ').length > 20_000) { break; }
    }
    parts.push(words.join(' · '));
    for (const chart of sheet.charts ?? []) { parts.push(chart.title); }
  }
  parts.push(...Object.keys(book.names ?? {}));
  return parts.filter((part) => part !== '').join('\n');
}
