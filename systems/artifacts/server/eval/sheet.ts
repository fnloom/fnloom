/**
 * A sheet's cells or rows as an eval's items, and its answers put back into the sheet. What was read is remembered
 * with each item, so a cell the person changed while the models worked is seen before anything is saved over it. An
 * answer is always written as a value: text that looks like a formula or a number stays text.
 */
import { a1, areaSize, areaText, inArea, MAX_COL, MAX_ROW, parseRange, sheetRef, usedArea, type Area, type CellInput, type SheetData, type Workbook } from '../../shared/sheet.ts';
import { evaluate, findRange, type Changed, type Evaluated } from '../sheet/index.ts';
import { cellText } from '../sheet/slots.ts';
import { hashOf } from './memory.ts';
import type { Answer, Asked, Item } from './types.ts';

/** The most cells one call reads. */
export const MOST_CELLS = 200_000;
/** The most items one call asks about. */
export const MOST_ITEMS = 20_000;

/** Where an item's answers go, and what its cells were when they were read. */
export interface Place {
  /** The cells its answers go to, one for each field; none when nothing is saved. */
  readonly targets: readonly string[];
  /** Every cell it depends on (read, or written to) with what it showed, or held. */
  readonly read: ReadonlyArray<readonly [cell: string, text: string]>;
}

export interface SheetItems {
  readonly items: Item[];
  readonly places: ReadonlyMap<Item, Place>;
  readonly blank: number;
  readonly sheet: string;
  readonly per: 'cell' | 'row';
  /** The range the answers go to, with its sheet. */
  readonly target?: string;
}

/** What a sheet eval's args say about the cells. */
export interface SheetAsk { readonly range: string; readonly sheet?: string | undefined; readonly per?: 'cell' | 'row' | undefined; readonly saveTo?: string | undefined; readonly overwrite?: boolean | undefined }

type Problem = { readonly path: string; readonly message: string };

/** A range cut to the cells its sheet uses, where it names whole columns or rows. */
function clipped(area: Area, sheet: SheetData): Area {
  const used = usedArea(sheet) ?? { top: 1, left: 1, bottom: 1, right: 1 };
  return {
    top: area.bottom === MAX_ROW ? Math.max(area.top, used.top) : area.top, left: area.left,
    bottom: area.bottom === MAX_ROW ? Math.max(area.top, used.bottom) : area.bottom, right: area.right === MAX_COL ? Math.max(area.left, used.right) : area.right,
  };
}

const height = (area: Area): number => area.bottom - area.top + 1;
const width = (area: Area): number => area.right - area.left + 1;

/** What a cell shows now, as text. */
const shows = (evaluated: Evaluated, index: number, cell: string): string => evaluated.sheets[index]?.cells.get(cell)?.text ?? '';

/** What a cell holds as typed, as text ('' for nothing). */
const holds = (sheet: SheetData | undefined, cell: string): string => { const input = sheet?.cells[cell]; return input === undefined ? '' : JSON.stringify(input); };

/** The names of a table's columns: the sheet's first used row, when it is above the range and names every column. */
function headers(evaluated: Evaluated, index: number, area: Area): string[] | undefined {
  const sheet = evaluated.book.sheets[index];
  const top = sheet === undefined ? undefined : usedArea(sheet)?.top;
  if (top === undefined || top >= area.top) { return undefined; }
  const names = Array.from({ length: width(area) }, (_, at) => shows(evaluated, index, a1({ row: top, col: area.left + at })).trim());
  return names.some((name) => name === '' || /^[\d.,%$€£-]+$/.test(name)) ? undefined : names;
}

/** Where answers go for some cells, or why they can't go there. */
function targetOf(book: Workbook, ask: SheetAsk, area: Area, index: number, fields: number, named: boolean): { area: Area; index: number; per: 'cell' | 'row' } | Problem | undefined {
  if (ask.saveTo === undefined) { return undefined; }
  const wrong = (message: string): Problem => ({ path: 'saveTo', message });
  // a range that names no sheet is on the one the cells are on
  const found = findRange(book, ask.saveTo, parseRange(ask.saveTo)?.sheet ?? book.sheets[index]?.name);
  if (typeof found === 'string') { return wrong(found); }
  const rows = height(area);
  const { area: given } = found;
  const whole = given.bottom === MAX_ROW;
  const single = areaSize(given) === 1;
  const to: Area = { ...given, top: whole ? area.top : given.top, bottom: whole ? area.bottom : single ? given.top + rows - 1 : given.bottom, right: single ? given.left + fields - 1 : given.right };
  const sizes = `${String(rows)} rows by ${String(fields)} column${fields === 1 ? '' : 's'} (one answer for each row${named ? ', a column for each field in their order' : ''})${named || width(area) === 1 ? '' : `, or ${String(rows)} by ${String(width(area))} (one for each cell)`}`;
  if (to.bottom > MAX_ROW || to.right > MAX_COL) { return wrong('The answers would run off the sheet.'); }
  if (height(to) !== rows || (width(to) !== fields && (named || width(to) !== width(area)))) {
    return wrong(`${areaText(given)} is ${String(height(given))} rows by ${String(width(given))} columns, but ${areaText(area)} needs ${sizes}. Give a range of that size, or only its first cell for one answer for each row.`);
  }
  return { area: to, index: found.index, per: !named && width(to) === width(area) && width(area) > 1 ? 'cell' : 'row' };
}

/** The items of a sheet's range and where their answers go, or what is wrong with the args. */
export function sheetItems(evaluated: Evaluated, ask: SheetAsk, asked: Pick<Asked, 'fields'>, named: boolean): SheetItems | Problem {
  const { book } = evaluated;
  const found = findRange(book, ask.range, ask.sheet);
  if (typeof found === 'string') { return { path: 'range', message: found }; }
  const { index, sheet } = found;
  const area = clipped(found.area, sheet);
  if (areaSize(area) > MOST_CELLS) { return { path: 'range', message: `${areaText(area)} is ${String(areaSize(area))} cells; read at most ${String(MOST_CELLS)} in one call.` }; }
  const to = targetOf(book, ask, area, index, asked.fields.length, named);
  if (to !== undefined && 'message' in to) { return to; }
  const per = to?.per ?? ask.per ?? 'row';
  const names = headers(evaluated, index, area);
  const target = to === undefined ? undefined : book.sheets[to.index];
  if (to !== undefined && ask.overwrite !== true) {
    const full = Object.keys(target?.cells ?? {}).filter((key) => { const range = parseRange(key); return range !== undefined && inArea({ row: range.area.top, col: range.area.left }, to.area); });
    if (full.length > 0) {
      return { path: 'saveTo', message: `${areaText(to.area)} already holds something in ${String(full.length)} cell${full.length === 1 ? '' : 's'} (${full.slice(0, 5).join(', ')}${full.length > 5 ? ', …' : ''}): save to empty cells, or give overwrite: true when the person wants those replaced.` };
    }
  }
  const items: Item[] = [];
  const places = new Map<Item, Place>();
  let blank = 0;
  const add = (at: string, cells: readonly string[], text: string, targets: readonly string[]): void => {
    if (cells.every((cell) => shows(evaluated, index, cell).trim() === '')) { blank += 1; return; }
    const item = { at, text, key: hashOf(text) };
    items.push(item);
    places.set(item, { targets, read: [...cells.map((cell) => [cell, shows(evaluated, index, cell)] as const)] });
  };
  for (let row = area.top; row <= area.bottom; row += 1) {
    const cells = Array.from({ length: width(area) }, (_, at) => a1({ row, col: area.left + at }));
    if (per === 'cell') {
      cells.forEach((cell, at) => { add(cell, [cell], shows(evaluated, index, cell), to === undefined ? [] : [a1({ row: to.area.top + row - area.top, col: to.area.left + at })]); });
      continue;
    }
    const text = cells.length === 1 ? shows(evaluated, index, cells[0] ?? '')
      : cells.flatMap((cell, at) => { const shown = shows(evaluated, index, cell); return shown.trim() === '' ? [] : [`${names?.[at] ?? `Column ${cell.replace(/\d+$/, '')}`}: ${shown}`]; }).join('\n');
    add(cells.length === 1 ? cells[0] ?? '' : `row ${String(row)}`, cells, text, to === undefined ? [] : asked.fields.map((_field, at) => a1({ row: to.area.top + row - area.top, col: to.area.left + at })));
  }
  if (items.length > MOST_ITEMS) { return { path: 'range', message: `That is ${String(items.length)} ${per}s; ask about at most ${String(MOST_ITEMS)} in one call.` }; }
  return { items, places, blank, sheet: sheet.name, per, ...(to === undefined ? {} : { target: `${sheetRef(target?.name ?? sheet.name)}!${areaText(to.area)}` }) };
}

/** Whether text is a plain number as a sheet writes it. */
const NUMBER = /^-?(?:0|[1-9]\d{0,14})(?:\.\d{1,10})?$/;

/** An answer as a cell holds it: a plain number as one, anything else as text, never a formula. */
export function answerCell(value: string | number): CellInput | undefined {
  if (typeof value === 'number') { return value; }
  const text = value.trim();
  return NUMBER.test(text) ? Number(text) : cellText(text);
}

/** The answers written into the sheet as it is now, and the items whose cells changed since they were read. */
export function writeAnswers(book: Workbook, was: Workbook, plan: SheetItems, asked: Asked, answers: ReadonlyMap<Item, Answer>): Changed & { readonly moved?: string[]; readonly saved?: number } {
  const [from, to] = [findRange(book, 'A1', plan.sheet), findRange(book, plan.target ?? 'A1')];
  if (typeof from === 'string') { return { ok: false, problem: from }; }
  if (typeof to === 'string') { return { ok: false, problem: to }; }
  const now = evaluate(book);
  const before = was.sheets.find((sheet) => sheet.name === to.sheet.name);
  const cells = { ...to.sheet.cells };
  const moved: string[] = [];
  let [changed, saved] = [0, 0];
  for (const [item, answer] of answers) {
    const place = plan.places.get(item);
    if (place === undefined) { continue; }
    if (place.read.some(([cell, text]) => shows(now, from.index, cell) !== text) || place.targets.some((cell) => holds(before, cell) !== holds(to.sheet, cell))) { moved.push(item.at); continue; }
    saved += 1;
    asked.fields.forEach((field, at) => {
      const cell = place.targets[at];
      const value = answer.values[field.name];
      const input = value === undefined ? undefined : answerCell(value);
      if (cell === undefined || input === undefined || cells[cell] === input) { return; }
      cells[cell] = input;
      changed += 1;
    });
  }
  return { ok: true, changed, moved, saved, book: { ...book, sheets: book.sheets.map((sheet, at) => (at === to.index ? { ...sheet, cells } : sheet)) } };
}
