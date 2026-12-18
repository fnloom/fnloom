/**
 * Changes to a workbook by A1 range, each giving the new workbook or a problem that tells the caller what to do: set a
 * block of cells, clear a range, fill a range from a block (formulas copied the way a spreadsheet copies them), insert
 * or delete rows and columns (every reference, format, width, height, chart, merge, rule, table, validation, note, link
 * and named range moved with them), format a range,
 * set column widths and frozen panes, define named ranges, add, rename and remove sheets, sort a range, and add or
 * remove charts. The engine evaluates afterwards; nothing here computes a formula.
 */
import {
  a1, areaSize, areaText, cellsOf, sheetChartProblem, colName, inArea, isFormula, MAX_COL, MAX_ROW, parseCell, parseRange, sheetRef, splitSheet, SheetChart,
  type Area, type CellFormat, type CellInput, type SheetData, type Workbook,
} from '../../shared/sheet.ts';
import { bordersOf, mergeAreas } from '../../shared/sheet-look.ts';
import { numberFormat, type CellBorder } from '../../shared/sheet-style.ts';
import type { Evaluated } from './engine.ts';
import { copyFormula, removeSheetInFormula, renameInFormula, shiftFormula, type Structure } from './refs.ts';

/** The most cells one change may write. */
export const MAX_CHANGE_CELLS = 20_000;

/** A change made, or why not. */
export type Changed = { readonly ok: true; readonly book: Workbook; readonly changed: number; readonly note?: string } | { readonly ok: false; readonly problem: string };

/** A sheet by name (the first when none is named), or why not. */
export function findSheet(book: Workbook, name: string | undefined): { index: number; sheet: SheetData } | string {
  if (name === undefined || name.trim() === '') {
    const first = book.sheets[0];
    return first === undefined ? 'The workbook has no sheets.' : { index: 0, sheet: first };
  }
  const index = book.sheets.findIndex((sheet) => sheet.name.toLowerCase() === name.trim().toLowerCase());
  const sheet = book.sheets[index];
  return sheet === undefined ? `There is no sheet "${name}": the sheets are ${book.sheets.map((each) => `"${each.name}"`).join(', ')}.` : { index, sheet };
}

/** A range on a sheet of the workbook (`Budget!A1:C9`, or `A1:C9` on `sheet` or the first sheet), or why not. */
export function findRange(book: Workbook, text: string, sheet?: string): { index: number; sheet: SheetData; area: Area } | string {
  const range = parseRange(text);
  if (range === undefined) { return `"${text}" is not a range: write a cell (B2), a block (A1:D10), whole columns (C:D) or rows (3:5), with a sheet when it isn't the first (Budget!A1:D10).`; }
  const found = findSheet(book, range.sheet ?? sheet);
  return typeof found === 'string' ? found : { ...found, area: range.area };
}

/** A copy of the workbook with one sheet replaced. */
function withSheet(book: Workbook, index: number, sheet: SheetData): Workbook {
  return { ...book, sheets: book.sheets.map((each, at) => (at === index ? sheet : each)) };
}

/** A cell's input from what a caller gave: null and '' clear it; a whole number written as text stays text only with `'`. */
function inputOf(value: CellInput | null): CellInput | undefined {
  if (value === null || value === '') { return undefined; }
  return value;
}

/**
 * Write a block of values from a cell: `values` are rows of cells (a number, true/false, text, or a formula starting
 * with `=`; null or '' clears a cell). A range given must be the block's size.
 */
export function setCells(book: Workbook, at: string, values: ReadonlyArray<ReadonlyArray<CellInput | null>>, sheet?: string): Changed {
  const found = findRange(book, at, sheet);
  if (typeof found === 'string') { return { ok: false, problem: found }; }
  const height = values.length;
  const width = Math.max(0, ...values.map((row) => row.length));
  if (height === 0 || width === 0) { return { ok: false, problem: 'values is empty: give rows of cells, like [["Item", "Cost"], ["Rent", 1200]].' }; }
  const { area } = found;
  const single = area.top === area.bottom && area.left === area.right;
  if (!single && (area.bottom - area.top + 1 !== height || area.right - area.left + 1 !== width)) {
    return { ok: false, problem: `The range ${areaText(area)} is ${String(area.bottom - area.top + 1)} rows by ${String(area.right - area.left + 1)} columns but values is ${String(height)} by ${String(width)}: give just the first cell (${a1({ row: area.top, col: area.left })}), or a range the size of values.` };
  }
  if (area.top + height - 1 > MAX_ROW || area.left + width - 1 > MAX_COL) { return { ok: false, problem: 'The values run off the sheet.' }; }
  if (height * width > MAX_CHANGE_CELLS) { return { ok: false, problem: `That is ${String(height * width)} cells; set at most ${String(MAX_CHANGE_CELLS)} at a time.` }; }
  const cells = { ...found.sheet.cells };
  let changed = 0;
  values.forEach((row, r) => {
    row.forEach((value, c) => {
      const key = a1({ row: area.top + r, col: area.left + c });
      const input = inputOf(value);
      if (input === undefined) {
        if (key in cells) { Reflect.deleteProperty(cells, key); changed += 1; }
      } else if (cells[key] !== input) {
        cells[key] = input;
        changed += 1;
      }
    });
  });
  return { ok: true, book: withSheet(book, found.index, { ...found.sheet, cells }), changed };
}

/** A sheet with its empty look lists and records left out. */
export function tidyLooks(sheet: SheetData): SheetData {
  const lists = ['merges', 'hidden', 'rules', 'tables', 'validations'] as const;
  const records = ['heights', 'notes', 'links', 'styles'] as const;
  const empty = new Set<string>([
    ...lists.filter((key) => sheet[key]?.length === 0),
    ...records.filter((key) => { const record = sheet[key]; return record !== undefined && Object.keys(record).length === 0; }),
  ]);
  const next: SheetData = { ...sheet };
  for (const key of empty) { Reflect.deleteProperty(next, key); }
  return next;
}

/** Clear a range's cells (and with `formats`, the formats, merges, rules, tables, validations, notes and links wholly inside it). */
export function clearRange(book: Workbook, range: string, formats: boolean, sheet?: string): Changed {
  const found = findRange(book, range, sheet);
  if (typeof found === 'string') { return { ok: false, problem: found }; }
  const cells: Record<string, CellInput> = {};
  let changed = 0;
  for (const { key, cell, input } of cellsOf(found.sheet)) {
    if (inArea(cell, found.area)) { changed += 1; } else { cells[key] = input; }
  }
  let styles = found.sheet.styles;
  if (formats && styles !== undefined) {
    styles = Object.fromEntries(Object.entries(styles).filter(([key]) => {
      const inner = parseRange(key)?.area;
      return inner === undefined || !(inner.top >= found.area.top && inner.bottom <= found.area.bottom && inner.left >= found.area.left && inner.right <= found.area.right);
    }));
  }
  const next: SheetData = { ...found.sheet, cells, ...(styles === undefined ? {} : { styles }) };
  if (formats) {
    // the looks wholly inside the range go too: merges, rules, tables, validations, notes and links
    const inside = (range: string) => {
      const inner = parseRange(range)?.area;
      return inner !== undefined && inner.top >= found.area.top && inner.bottom <= found.area.bottom && inner.left >= found.area.left && inner.right <= found.area.right;
    };
    if (next.merges !== undefined) { next.merges = next.merges.filter((range) => !inside(range)); }
    if (next.rules !== undefined) { next.rules = next.rules.filter((entry) => !inside(entry.range)); }
    if (next.tables !== undefined) { next.tables = next.tables.filter((table) => !inside(table.range)); }
    if (next.validations !== undefined) { next.validations = next.validations.filter((validation) => !inside(validation.range)); }
    if (next.notes !== undefined) { next.notes = Object.fromEntries(Object.entries(next.notes).filter(([key]) => !inside(key))); }
    if (next.links !== undefined) { next.links = Object.fromEntries(Object.entries(next.links).filter(([key]) => !inside(key))); }
  }
  return { ok: true, book: withSheet(book, found.index, tidyLooks(next)), changed };
}

/**
 * Fill a range from a block, the way dragging a spreadsheet's fill handle does: the block repeats across the range,
 * and each copied formula's relative references move with it (`=B2*C2` filled down gives `=B3*C3`); `$` parts stay.
 */
export function fillRange(book: Workbook, from: string, to: string, sheet?: string): Changed {
  const source = findRange(book, from, sheet);
  if (typeof source === 'string') { return { ok: false, problem: source }; }
  const target = findRange(book, to, splitSheet(to).sheet ?? source.sheet.name);
  if (typeof target === 'string') { return { ok: false, problem: target }; }
  if (target.index !== source.index) { return { ok: false, problem: 'Fill copies within one sheet: give `to` on the same sheet as `from`.' }; }
  if (areaSize(target.area) > MAX_CHANGE_CELLS) { return { ok: false, problem: `That fills ${String(areaSize(target.area))} cells; fill at most ${String(MAX_CHANGE_CELLS)} at a time.` }; }
  const block = source.area;
  const height = block.bottom - block.top + 1;
  const width = block.right - block.left + 1;
  const cells = { ...source.sheet.cells };
  let changed = 0;
  for (let row = target.area.top; row <= target.area.bottom; row += 1) {
    for (let col = target.area.left; col <= target.area.right; col += 1) {
      if (inArea({ row, col }, block)) { continue; }
      const fromRow = block.top + (((row - block.top) % height) + height) % height;
      const fromCol = block.left + (((col - block.left) % width) + width) % width;
      const input = source.sheet.cells[a1({ row: fromRow, col: fromCol })];
      const key = a1({ row, col });
      if (input === undefined) {
        if (key in cells) { Reflect.deleteProperty(cells, key); changed += 1; }
        continue;
      }
      cells[key] = isFormula(input) ? copyFormula(input, row - fromRow, col - fromCol) : input;
      changed += 1;
    }
  }
  return { ok: true, book: withSheet(book, source.index, { ...source.sheet, cells }), changed };
}

/** A range key after a structural change, or undefined when it is gone. */
function shiftKey(key: string, own: string, change: Structure): string | undefined {
  const shifted = shiftFormula(key, own, change);
  return shifted.includes('#REF!') ? undefined : shifted;
}

/** Insert (`count` > 0) or delete (`count` < 0) rows or columns on a sheet, moving everything that refers to them. */
export function restructure(book: Workbook, sheetName: string | undefined, axis: 'row' | 'col', at: number, count: number): Changed {
  const found = findSheet(book, sheetName);
  if (typeof found === 'string') { return { ok: false, problem: found }; }
  const limit = axis === 'row' ? MAX_ROW : MAX_COL;
  if (count === 0) { return { ok: false, problem: 'count is 0: nothing to insert or delete.' }; }
  if (at < 1 || at > limit || (count < 0 && at - count - 1 > limit)) { return { ok: false, problem: `${axis === 'row' ? 'Row' : 'Column'} ${axis === 'row' ? String(at) : colName(at)} is off the sheet.` }; }
  const change: Structure = { sheet: found.sheet.name, axis, at, count };
  const sheets = book.sheets.map((sheet, index): SheetData => {
    const own = sheet.name;
    const cells: Record<string, CellInput> = {};
    for (const { cell, input } of cellsOf(sheet)) {
      let place: { row: number; col: number } | undefined = cell;
      if (index === found.index) {
        const n = axis === 'row' ? cell.row : cell.col;
        const last = at - count - 1;
        const next = count > 0 ? (n >= at ? n + count : n) : n < at ? n : n > last ? n + count : undefined;
        place = next === undefined || next > limit ? undefined : axis === 'row' ? { row: next, col: cell.col } : { row: cell.row, col: next };
      }
      if (place === undefined) { continue; }
      cells[a1(place)] = isFormula(input) ? shiftFormula(input, own, change) : input;
    }
    const next: SheetData = { ...sheet, cells };
    delete next.shown;
    if (index === found.index) {
      if (sheet.styles !== undefined) {
        next.styles = Object.fromEntries(Object.entries(sheet.styles).flatMap(([key, format]) => {
          const moved = shiftKey(key, own, change);
          return moved === undefined ? [] : [[moved, format]];
        }));
      }
      if (sheet.widths !== undefined && axis === 'col') {
        next.widths = Object.fromEntries(Object.entries(sheet.widths).flatMap(([column, width]) => {
          const moved = shiftKey(`${column}:${column}`, own, change);
          return moved === undefined ? [] : [[moved.split(':')[0] ?? column, width]];
        }));
      }
      Object.assign(next, movedLooks(sheet, own, change));
    }
    // a list or link on another sheet that points at the changed rows or columns moves too
    if (sheet.validations !== undefined) { next.validations = (next.validations ?? sheet.validations).map((validation) => (typeof validation.list === 'string' ? { ...validation, list: shiftFormula(validation.list, own, change) } : validation)); }
    if (sheet.links !== undefined && index !== found.index) { next.links = Object.fromEntries(Object.entries(sheet.links).map(([key, link]) => [key, internalLink(link) ? shiftFormula(link, own, change) : link])); }
    if (sheet.charts !== undefined) {
      next.charts = sheet.charts.flatMap((chart) => {
        const moved = shiftKey(chart.range, own, change);
        return moved === undefined ? [] : [{ ...chart, range: moved }];
      });
    }
    return next;
  });
  const names = book.names === undefined ? undefined : Object.fromEntries(Object.entries(book.names).map(([name, ref]) => [name, shiftFormula(ref, '', change)]));
  const moved = Math.abs(count);
  const what = axis === 'row' ? (moved === 1 ? 'row' : 'rows') : (moved === 1 ? 'column' : 'columns');
  return { ok: true, book: { sheets: sheets.map(tidyLooks), ...(names === undefined ? {} : { names }) }, changed: moved, note: `${count > 0 ? 'Inserted' : 'Deleted'} ${String(moved)} ${what}; references, formats, widths, heights, charts, merges, rules, tables, validations, notes, links and named ranges moved with them.` };
}

/** Whether a link points into the workbook (not a web or mail address). */
function internalLink(link: string): boolean {
  return !/^(?:https?:|mailto:)/i.test(link.trim());
}

/** A record keyed by cell (or row number) with its keys moved by a structural change; keys whose cells went are dropped. */
function movedKeys<T>(record: Readonly<Record<string, T>>, key: (text: string) => string | undefined): Record<string, T> {
  return Object.fromEntries(Object.entries(record).flatMap(([text, value]) => {
    const moved = key(text);
    return moved === undefined ? [] : [[moved, value]];
  }));
}

/** A sheet's looks after its own rows or columns are inserted or deleted: each range moves (grows or shrinks) like a formula's. */
function movedLooks(sheet: SheetData, own: string, change: Structure): Partial<SheetData> {
  const out: Partial<SheetData> = {};
  const range = (key: string) => shiftKey(key, own, change);
  if (sheet.heights !== undefined) { out.heights = change.axis === 'row' ? movedKeys(sheet.heights, (row) => range(`${row}:${row}`)?.split(':')[0]) : sheet.heights; }
  if (sheet.merges !== undefined) { out.merges = sheet.merges.flatMap((merge) => { const moved = range(merge); return moved === undefined || !moved.includes(':') ? [] : [moved]; }); }
  if (sheet.hidden !== undefined) { out.hidden = sheet.hidden.flatMap((each) => range(each) ?? []); }
  if (sheet.rules !== undefined) {
    out.rules = sheet.rules.flatMap((entry) => {
      const moved = range(entry.range);
      if (moved === undefined) { return []; }
      return [{ range: moved, rule: entry.rule.kind === 'formula' ? { ...entry.rule, formula: shiftFormula(entry.rule.formula, own, change) } : entry.rule }];
    });
  }
  if (sheet.tables !== undefined) { out.tables = sheet.tables.flatMap((table) => { const moved = range(table.range); return moved === undefined ? [] : [{ ...table, range: moved }]; }); }
  if (sheet.validations !== undefined) { out.validations = sheet.validations.flatMap((validation) => { const moved = range(validation.range); return moved === undefined ? [] : [{ ...validation, range: moved }]; }); }
  if (sheet.notes !== undefined) { out.notes = movedKeys(sheet.notes, range); }
  if (sheet.links !== undefined) { out.links = Object.fromEntries(Object.entries(movedKeys(sheet.links, range)).map(([key, link]) => [key, internalLink(link) ? shiftFormula(link, own, change) : link])); }
  if (sheet.protect?.editable !== undefined) { out.protect = { editable: sheet.protect.editable.flatMap((each) => range(each) ?? []) }; }
  return out;
}

/** Borders laid over a range's borders: `none` takes them all away; a border on the same sides replaces the one there. */
function mergeBorders(before: CellFormat['border'], after: NonNullable<CellFormat['border']>): CellFormat['border'] {
  const next = bordersOf(after);
  if (next.some((each) => each.sides === 'none')) { return { sides: 'none' }; }
  const sides = new Set(next.map((each) => each.sides));
  const kept: CellBorder[] = bordersOf(before).filter((each) => each.sides !== 'none' && !sides.has(each.sides) && !(sides.has('all') && each.sides !== 'all'));
  const all = [...kept, ...next];
  return all.length === 1 ? all[0] : all;
}

/** Format a range: the given fields laid over what it had (`reset` first drops the formats wholly inside it). */
export function formatRange(book: Workbook, range: string, format: CellFormat, reset: boolean, sheet?: string): Changed {
  const found = findRange(book, range, sheet);
  if (typeof found === 'string') { return { ok: false, problem: found }; }
  const key = areaText(found.area);
  const styles: Record<string, CellFormat> = {};
  for (const [existing, look] of Object.entries(found.sheet.styles ?? {})) {
    const inner = parseRange(existing)?.area;
    const inside = inner !== undefined && inner.top >= found.area.top && inner.bottom <= found.area.bottom && inner.left >= found.area.left && inner.right <= found.area.right;
    if (reset && inside) { continue; }
    if (existing !== key) { styles[existing] = look; }
  }
  const before: CellFormat = reset ? {} : (found.sheet.styles?.[key] ?? {});
  const merged: CellFormat = { ...before, ...format, ...(format.format === undefined ? {} : { format: numberFormat(format.format) }) };
  if (format.border !== undefined && before.border !== undefined) { merged.border = mergeBorders(before.border, format.border); }
  if (Object.keys(merged).length > 0) { styles[key] = merged; }
  return { ok: true, book: withSheet(book, found.index, { ...found.sheet, styles }), changed: areaSize(found.area) };
}

/** Set the width of columns (in pixels; a range of columns like B:D or a cell range's columns). */
export function setWidths(book: Workbook, range: string, width: number, sheet?: string): Changed {
  const found = findRange(book, range, sheet);
  if (typeof found === 'string') { return { ok: false, problem: found }; }
  if (found.area.right - found.area.left > 200) { return { ok: false, problem: 'Set widths for at most 200 columns at a time.' }; }
  const widths = { ...found.sheet.widths };
  for (let col = found.area.left; col <= found.area.right; col += 1) { widths[colName(col)] = width; }
  return { ok: true, book: withSheet(book, found.index, { ...found.sheet, widths }), changed: found.area.right - found.area.left + 1 };
}

/** Freeze the top rows and left columns of a sheet (0 unfreezes). */
export function setFrozen(book: Workbook, sheetName: string | undefined, rows: number | undefined, cols: number | undefined): Changed {
  const found = findSheet(book, sheetName);
  if (typeof found === 'string') { return { ok: false, problem: found }; }
  const frozen = { ...found.sheet.frozen, ...(rows === undefined ? {} : { rows }), ...(cols === undefined ? {} : { cols }) };
  const next: SheetData = { ...found.sheet, frozen };
  if ((frozen.rows ?? 0) === 0 && (frozen.cols ?? 0) === 0) { delete next.frozen; }
  return { ok: true, book: withSheet(book, found.index, next), changed: 1 };
}

/** Define (or with `ref` null, remove) a named range. */
export function defineName(book: Workbook, name: string, ref: string | null): Changed {
  if (!/^[A-Za-z_][A-Za-z0-9_.]{0,254}$/.test(name) || parseCell(name) !== undefined || /^(TRUE|FALSE)$/i.test(name)) {
    return { ok: false, problem: `"${name}" can't be a name: start with a letter or _, use letters, digits, _ and ., and don't look like a cell (Q1).` };
  }
  const names = { ...book.names };
  const existing = Object.keys(names).find((key) => key.toLowerCase() === name.toLowerCase());
  if (ref === null) {
    if (existing === undefined) { return { ok: false, problem: `There is no named range ${name}.` }; }
    Reflect.deleteProperty(names, existing);
    return { ok: true, book: { ...book, names }, changed: 1 };
  }
  const range = parseRange(ref);
  if (range === undefined) { return { ok: false, problem: `"${ref}" is not a range: a name refers to a cell or block like Budget!$B$12 or Budget!$A$2:$A$9.` }; }
  const owner = findSheet(book, range.sheet);
  if (typeof owner === 'string') { return { ok: false, problem: owner }; }
  const absolute = `${sheetRef(owner.sheet.name)}!${absoluteArea(range.area)}`;
  if (existing !== undefined) { Reflect.deleteProperty(names, existing); }
  names[name] = absolute;
  return { ok: true, book: { ...book, names }, changed: 1, note: `${name} refers to ${absolute}.` };
}

/** An area written with `$` on every part. */
function absoluteArea(area: Area): string {
  return areaText(area).split(':').map((part) => part.replace(/^([A-Z]*)(\d*)$/, (_, col: string, row: string) => `${col === '' ? '' : `$${col}`}${row === '' ? '' : `$${row}`}`)).join(':');
}

/** Add a sheet (after another, else at the end). */
export function addSheet(book: Workbook, name: string, after?: string): Changed {
  const clean = name.trim();
  const valid = clean !== '' && clean.length <= 31 && !/[\\/?*[\]:]/.test(clean) && !clean.startsWith('\'') && !clean.endsWith('\'');
  if (!valid) { return { ok: false, problem: `"${name}" can't name a sheet: at most 31 characters, none of \\ / ? * [ ] :.` }; }
  if (book.sheets.some((sheet) => sheet.name.toLowerCase() === clean.toLowerCase())) { return { ok: false, problem: `There is already a sheet named "${clean}".` }; }
  if (book.sheets.length >= 50) { return { ok: false, problem: 'A workbook holds at most 50 sheets.' }; }
  let index = book.sheets.length;
  if (after !== undefined) {
    const found = findSheet(book, after);
    if (typeof found === 'string') { return { ok: false, problem: found }; }
    index = found.index + 1;
  }
  const sheets = [...book.sheets];
  sheets.splice(index, 0, { name: clean, cells: {} });
  return { ok: true, book: { ...book, sheets }, changed: 1 };
}

/** Every formula, named range and chart of a workbook rewritten by `change`. */
function rewriteAll(book: Workbook, change: (formula: string) => string): Workbook {
  const sheets = book.sheets.map((sheet) => ({
    ...sheet,
    cells: Object.fromEntries(Object.entries(sheet.cells).map(([key, input]) => [key, isFormula(input) ? change(input) : input])),
    ...(sheet.charts === undefined ? {} : { charts: sheet.charts.map((chart) => ({ ...chart, range: change(chart.range) })) }),
    ...(sheet.validations === undefined ? {} : { validations: sheet.validations.map((validation) => (typeof validation.list === 'string' ? { ...validation, list: change(validation.list) } : validation)) }),
    ...(sheet.links === undefined ? {} : { links: Object.fromEntries(Object.entries(sheet.links).map(([key, link]) => [key, internalLink(link) ? change(link) : link])) }),
    ...(sheet.rules === undefined ? {} : { rules: sheet.rules.map((entry) => (entry.rule.kind === 'formula' ? { ...entry, rule: { ...entry.rule, formula: change(entry.rule.formula) } } : entry)) }),
  }));
  const names = book.names === undefined ? undefined : Object.fromEntries(Object.entries(book.names).map(([name, ref]) => [name, change(ref)]));
  return { sheets, ...(names === undefined ? {} : { names }) };
}

/** Rename a sheet; every reference to it follows. */
export function renameSheet(book: Workbook, from: string, to: string): Changed {
  const found = findSheet(book, from);
  if (typeof found === 'string') { return { ok: false, problem: found }; }
  const clean = to.trim();
  if (book.sheets.some((sheet, index) => index !== found.index && sheet.name.toLowerCase() === clean.toLowerCase())) { return { ok: false, problem: `There is already a sheet named "${clean}".` }; }
  const checked = addSheet({ sheets: [{ name: 'x', cells: {} }] }, clean);
  if (!checked.ok) { return checked; }
  const renamed = rewriteAll(book, (formula) => renameInFormula(formula, found.sheet.name, clean));
  return { ok: true, book: withSheet(renamed, found.index, { ...(renamed.sheets[found.index] ?? found.sheet), name: clean }), changed: 1, note: `References to ${found.sheet.name} now say ${clean}.` };
}

/** Remove a sheet; references to it become #REF! (the check lists them). */
export function removeSheet(book: Workbook, name: string): Changed {
  const found = findSheet(book, name);
  if (typeof found === 'string') { return { ok: false, problem: found }; }
  if (book.sheets.length === 1) { return { ok: false, problem: 'A workbook keeps at least one sheet: clear its cells instead.' }; }
  const rewritten = rewriteAll(book, (formula) => removeSheetInFormula(formula, found.sheet.name));
  const names = rewritten.names === undefined ? undefined : Object.fromEntries(Object.entries(rewritten.names).filter(([, ref]) => !ref.includes('#REF!')));
  const sheets = rewritten.sheets.filter((_, index) => index !== found.index).map((sheet) => (sheet.charts === undefined ? sheet : { ...sheet, charts: sheet.charts.filter((chart) => !chart.range.includes('#REF!')) }));
  return { ok: true, book: { sheets, ...(names === undefined ? {} : { names }) }, changed: 1 };
}

/** How sorted values compare: numbers before text before true/false; empty cells always last. */
function compare(x: number | string | boolean | null | undefined, y: number | string | boolean | null | undefined): number {
  const empty = (value: unknown) => value === null || value === undefined || value === '';
  if (empty(x) || empty(y)) { return empty(x) === empty(y) ? 0 : empty(x) ? 1 : -1; }
  const rank = (value: unknown) => (typeof value === 'number' ? 0 : typeof value === 'string' ? 1 : 2);
  if (rank(x) !== rank(y)) { return rank(x) - rank(y); }
  if (typeof x === 'number' && typeof y === 'number') { return x - y; }
  return String(x).localeCompare(String(y), 'en', { sensitivity: 'base', numeric: true });
}

/**
 * Sort a range's rows by columns' values (evaluated values, so formulas sort by their results); with `header` its first
 * row stays. Formulas in moved rows are copied to their new row, like a spreadsheet's sort.
 */
export function sortRange(book: Workbook, evaluated: Evaluated, range: string, by: ReadonlyArray<{ column: string; descending?: boolean | undefined }>, header: boolean, sheet?: string): Changed {
  const found = findRange(book, range, sheet);
  if (typeof found === 'string') { return { ok: false, problem: found }; }
  const area = found.area;
  if (area.bottom === MAX_ROW || area.right === MAX_COL) { return { ok: false, problem: 'Sort a block of cells (A1:D20), not whole rows or columns.' }; }
  const keys = by.map((key) => ({ col: parseRange(`${key.column}:${key.column}`)?.area.left, descending: key.descending === true, name: key.column }));
  const bad = keys.find((key) => key.col === undefined || key.col < area.left || key.col > area.right);
  if (bad !== undefined) { return { ok: false, problem: `Sort by column letters inside ${areaText(area)}; "${bad.name}" is not one.` }; }
  const first = header ? area.top + 1 : area.top;
  const across = mergeAreas(found.sheet).find((merge) => merge.bottom > merge.top && merge.top <= area.bottom && merge.bottom >= first && merge.left <= area.right && merge.right >= area.left);
  if (across !== undefined) { return { ok: false, problem: `The merged ${areaText(across)} spans rows of ${areaText(area)}: unmerge it first (artifacts/sheet_layout unmerge), then sort.` }; }
  const results = evaluated.sheets[found.index]?.cells;
  const rows: number[] = [];
  for (let row = first; row <= area.bottom; row += 1) { rows.push(row); }
  const valueAt = (row: number, col: number) => results?.get(a1({ row, col }))?.value;
  const sorted = [...rows].sort((x, y) => {
    for (const key of keys) {
      const col = key.col ?? area.left;
      const order = compare(valueAt(x, col), valueAt(y, col));
      if (order !== 0) {
        const blank = valueAt(x, col) === null || valueAt(x, col) === undefined || valueAt(y, col) === null || valueAt(y, col) === undefined;
        return key.descending && !blank ? -order : order;
      }
    }
    return x - y;
  });
  const cells = { ...found.sheet.cells };
  for (let row = first; row <= area.bottom; row += 1) {
    for (let col = area.left; col <= area.right; col += 1) { Reflect.deleteProperty(cells, a1({ row, col })); }
  }
  let changed = 0;
  // notes and links move with their rows, like the cells they are on
  const bodyArea: Area = { ...area, top: first };
  const moving = (record: Readonly<Record<string, string>> | undefined) => (record === undefined ? undefined : Object.fromEntries(Object.entries(record).filter(([key]) => { const cell = parseCell(key); return cell === undefined || !inArea(cell, bodyArea); })));
  const notes = moving(found.sheet.notes);
  const links = moving(found.sheet.links);
  sorted.forEach((from, index) => {
    const to = first + index;
    if (from !== to) { changed += 1; }
    for (let col = area.left; col <= area.right; col += 1) {
      const input = found.sheet.cells[a1({ row: from, col })];
      if (input !== undefined) { cells[a1({ row: to, col })] = isFormula(input) ? copyFormula(input, to - from, 0) : input; }
      const note = found.sheet.notes?.[a1({ row: from, col })];
      if (note !== undefined && notes !== undefined) { notes[a1({ row: to, col })] = note; }
      const link = found.sheet.links?.[a1({ row: from, col })];
      if (link !== undefined && links !== undefined) { links[a1({ row: to, col })] = link; }
    }
  });
  const next: SheetData = { ...found.sheet, cells, ...(notes === undefined ? {} : { notes }), ...(links === undefined ? {} : { links }) };
  return { ok: true, book: withSheet(book, found.index, next), changed, note: `Sorted ${String(rows.length)} rows of ${areaText(area)}.` };
}

/** Add a chart to a sheet, or replace the one with its title; with `remove`, take the titled one away. */
export function setChart(book: Workbook, sheetName: string | undefined, chart: SheetChart, remove: boolean): Changed {
  const found = findSheet(book, sheetName);
  if (typeof found === 'string') { return { ok: false, problem: found }; }
  const charts = [...(found.sheet.charts ?? [])];
  const index = charts.findIndex((each) => each.title.toLowerCase() === chart.title.toLowerCase());
  if (remove) {
    if (index < 0) { return { ok: false, problem: `${found.sheet.name} has no chart titled "${chart.title}"${charts.length === 0 ? '' : `: its charts are ${charts.map((each) => `"${each.title}"`).join(', ')}`}.` }; }
    charts.splice(index, 1);
  } else {
    const range = findRange(book, chart.range, found.sheet.name);
    if (typeof range === 'string') { return { ok: false, problem: range }; }
    if (range.area.bottom === MAX_ROW || range.area.right === MAX_COL) { return { ok: false, problem: 'A chart reads a block of cells with its header row (A1:C13), not whole rows or columns.' }; }
    const unfit = sheetChartProblem(chart, range.area);
    if (unfit !== undefined) { return { ok: false, problem: unfit }; }
    const parsed = SheetChart.parse({ ...chart, range: `${range.index === found.index ? '' : `${sheetRef(range.sheet.name)}!`}${areaText(range.area)}` });
    if (index < 0) { charts.push(parsed); } else { charts[index] = parsed; }
  }
  const next: SheetData = { ...found.sheet, charts };
  if (charts.length === 0) { delete next.charts; }
  return { ok: true, book: withSheet(book, found.index, next), changed: 1 };
}

/** Every formula's text references, for tests and the outline: how many formulas a sheet has. */
export function formulaCount(sheet: SheetData): number {
  return Object.values(sheet.cells).filter((input) => isFormula(input)).length;
}
