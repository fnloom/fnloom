/**
 * A sheet template filled with values. A cell that is exactly one slot gets a typed value (a number, a date as a date,
 * true/false), text around a slot stays text, and a slot in a formula is written as that formula's own literal; no
 * text value can become a formula. A row where `{{#each items}}` starts is repeated, with the rows down to the one where
 * `{{/each}}` is, one copy per item: rows are inserted the way `sheet_rows` does, so what is below moves, and every
 * range that ended on the block (sums, named ranges, charts, formats, rules, tables, dropdowns) grows with it. An
 * `{{#if}}` that starts in one cell and ends in another keeps or removes its rows; within one cell it is text.
 */
import type { Json } from '@fnloom/core';
import type { Problem } from '../../shared/types.ts';
import { a1, areaText, cellsOf, isFormula, MAX_ROW, parseCell, parseRange, readWorkbook, writeWorkbook, type CellInput, type SheetData, type Workbook } from '../../shared/sheet.ts';
import { sheetLooks } from '../../shared/sheet-look.ts';
import { expand, holds, readSlots, TooManyRepeats, MAX_REPEATS, textOf, valueAt, withDefaults, type Frame, type Scope, type SlotNode, type SlotType, type SlotUse } from '../../shared/slots.ts';
import type { Filled } from '../../shared/slot-fill.ts';
import { restructure, tidyLooks } from './ops.ts';
import { copyFormula, growRanges, mapRefs, shiftFormula } from './refs.ts';

/** What a sheet template's slots are, before any value: the paths used, the undeclared ones, and problems. */
export interface ReadSheetSlots {
  readonly used: Set<string>;
  readonly undeclared: Set<string>;
  readonly problems: Problem[];
}

/** Rows that repeat or that a condition keeps. */
interface Block {
  readonly kind: 'each' | 'if';
  readonly use: SlotUse;
  readonly top: number;
  readonly bottom: number;
}

const TAGS = /\{\{\s*(#each\s+[^{}]*|#if\s+[^{}]*|else|\/each|\/if)\s*\}\}/g;

/** The block tags of a cell that reach past it: every #each and /each, and an #if or /if whose other half is elsewhere. */
function rowTags(text: string): Array<{ at: number; raw: string; tag: string }> {
  const out: Array<{ at: number; raw: string; tag: string }> = [];
  const open: number[] = [];
  for (const match of text.matchAll(TAGS)) {
    const tag = (match[1] ?? '').trim();
    if (tag === 'else') { continue; }
    if (tag === '/if' && open.length > 0) { out.splice(open.pop() ?? 0, 1); continue; }
    if (tag.startsWith('#if')) { open.push(out.length); }
    out.push({ at: match.index, raw: match[0], tag });
  }
  return out;
}

/** A sheet with its row blocks found and their tags taken out of the cells. */
interface Blocks {
  readonly sheet: SheetData;
  readonly blocks: Block[];
  readonly problems: Problem[];
  readonly undeclared: Set<string>;
}

/** Find a sheet's row blocks. A block whose path isn't declared, or that doesn't pair, keeps its tags as text. */
function findBlocks(sheet: SheetData, root: SlotType): Blocks {
  const cells = { ...sheet.cells };
  const blocks: Block[] = [];
  const problems: Problem[] = [];
  const undeclared = new Set<string>();
  const strip = (key: string, raw: string): void => {
    const text = cells[key];
    if (typeof text !== 'string') { return; }
    const left = text.replace(raw, () => '').trim();
    if (left === '') { Reflect.deleteProperty(cells, key); } else { cells[key] = left; }
  };
  let open: { tag: string; raw: string; key: string; row: number; use: SlotUse | undefined; kind: 'each' | 'if' } | undefined;
  const wrong = (key: string, message: string): void => { problems.push({ severity: 'error', message, where: `${sheet.name}!${key}` }); };
  for (const { key, cell, input } of cellsOf(sheet)) {
    if (typeof input !== 'string' || !input.includes('{{')) { continue; }
    for (const { raw, tag } of rowTags(input)) {
      if (tag.startsWith('#')) {
        if (open !== undefined) { wrong(key, `${raw} is inside ${open.raw} (${open.key}): a sheet's rows repeat one level deep, so close that one first.`); continue; }
        const kind = tag.startsWith('#each') ? 'each' : 'if';
        const read = readSlots(`${raw}{{/${kind}}}`, [{ type: root, path: '' }]);
        const node = read.nodes[0];
        for (const path of read.undeclared) { undeclared.add(path); }
        problems.push(...read.problems.map(({ line: _line, ...problem }) => ({ ...problem, where: `${sheet.name}!${key}` })));
        open = { tag, raw, key, row: cell.row, kind, use: node !== undefined && node.kind !== 'text' && read.problems.length === 0 ? node.use : undefined };
        continue;
      }
      if (open === undefined || tag !== `/${open.kind}`) { wrong(key, `${raw} closes nothing: ${open === undefined ? 'no block is open before it' : `the block open is ${open.raw} from ${open.key}`}.`); continue; }
      if (open.use !== undefined) {
        strip(open.key, open.raw);
        strip(key, raw);
        const last = blocks.at(-1);
        if (last !== undefined && last.bottom >= open.row) { wrong(key, `Two blocks share row ${String(open.row)}: give each its own rows.`); } else { blocks.push({ kind: open.kind, use: open.use, top: open.row, bottom: cell.row }); }
      }
      open = undefined;
    }
  }
  if (open !== undefined) { wrong(open.key, `${open.raw} is never closed: put {{/${open.kind}}} in the last cell of the rows it is for.`); }
  return { sheet: { ...sheet, cells }, blocks, problems, undeclared };
}

/** The types a cell's slots are read against: the template's, and in a repeat its item's. */
function scopesOf(root: SlotType, block: Block | undefined): Scope[] {
  const item = block?.kind === 'each' ? block.use.type.item : undefined;
  return [{ type: root, path: '' }, ...(item === undefined || block === undefined ? [] : [{ type: item, path: `${block.use.path}[]` }])];
}

/** The texts of a sheet beside its cells that take slots: its notes and its charts' titles. */
function texts(sheet: SheetData): Array<{ where: string; text: string }> {
  return [
    ...Object.entries(sheet.notes ?? {}).map(([key, text]) => ({ where: `${sheet.name}!${key}`, text })),
    ...(sheet.charts ?? []).map((chart) => ({ where: `${sheet.name}: ${chart.title}`, text: chart.title })),
  ];
}

/** What slots a sheet's source uses and what is wrong with them. */
export function readSheetSlots(source: string, root: SlotType): ReadSheetSlots {
  const out: ReadSheetSlots = { used: new Set(), undeclared: new Set(), problems: [] };
  const book = readWorkbook(source);
  if (!book.ok) { return out; }
  const read = (text: string, scopes: readonly Scope[], where: string): void => {
    const found = readSlots(text, scopes);
    for (const path of found.used) { out.used.add(path); }
    const fresh = found.problems.filter((problem) => problem.severity === 'error' || [...found.undeclared].some((path) => !out.undeclared.has(path)));
    for (const path of found.undeclared) { out.undeclared.add(path); }
    out.problems.push(...fresh.map(({ line: _line, ...problem }) => ({ ...problem, where })));
  };
  for (const sheet of book.book.sheets) {
    const found = findBlocks(sheet, root);
    out.problems.push(...found.problems);
    for (const path of found.undeclared) { out.undeclared.add(path); }
    for (const block of found.blocks) { out.used.add(block.use.path); }
    for (const { key, cell, input } of cellsOf(found.sheet)) {
      if (typeof input === 'string' && input.includes('{{')) { read(input, scopesOf(root, found.blocks.find((block) => cell.row >= block.top && cell.row <= block.bottom)), `${sheet.name}!${key}`); }
    }
    for (const { where, text } of texts(sheet)) { if (text.includes('{{')) { read(text, [{ type: root, path: '' }], where); } }
    if (/\{\{/.test(sheet.name)) { out.problems.push({ severity: 'warning', message: `The sheet's name "${sheet.name}" stays as it is: slots go in cells, notes and chart titles.`, where: sheet.name }); }
  }
  return out;
}

/** Text a cell keeps as text: `'` in front when typing it would give a formula, a number, a date or true/false. */
export function cellText(text: string): CellInput | undefined {
  if (text === '') { return undefined; }
  const plain = /^\p{L}/u.test(text) && !/^(?:true|false)$/i.test(text) && !/^\p{L}{3,9}[. -]*\d/u.test(text);
  return plain ? text : `'${text}`;
}

const DAY = 86_400_000;
/** A date or time as a sheet's serial number, or undefined when it isn't one. */
function serial(value: string): number | undefined {
  const at = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value);
  return Number.isNaN(at) ? undefined : (at - Date.UTC(1899, 11, 30)) / DAY;
}

/** A value as a literal in a formula. */
function literal(use: SlotUse, value: Json | undefined): string {
  if (use.format === undefined && typeof value === 'number') { return value < 0 ? `(${String(value)})` : String(value); }
  if (typeof value === 'boolean') { return value ? 'TRUE' : 'FALSE'; }
  if (use.format === undefined && typeof value === 'string' && (use.type.kind === 'date' || use.type.kind === 'timestamp')) { const at = serial(value); if (at !== undefined) { return String(at); } }
  return `"${textOf(use, value).replace(/"/g, '""')}"`;
}

/** A cell filled: what it holds then, undefined for nothing. */
function fillCell(input: string, nodes: readonly SlotNode[], frames: readonly Frame[], partial: boolean, unfilled: Set<string>): CellInput | undefined {
  const [only] = nodes;
  const typed: boolean = isFormula(input);
  if (nodes.length === 1 && only?.kind === 'slot' && !typed) {
    const { use } = only;
    const value = valueAt(use, frames);
    if (value !== undefined && (use.format === undefined || use.format === 'money' || use.format === 'number' || (use.format === 'date' && use.arg === undefined))) {
      if (typeof value === 'number' || typeof value === 'boolean') { return value; }
      if (typeof value === 'string' && (use.type.kind === 'date' || use.type.kind === 'timestamp')) { const at = serial(value); if (at !== undefined) { return at; } }
    }
  }
  const segments = expand(nodes, frames, partial, unfilled);
  if (!typed) {
    const text = segments.map((segment) => ('text' in segment ? segment.text : textOf(segment.use, segment.value))).join('');
    // what the template's author typed stays as typed when no value is in it
    return segments.every((segment) => 'text' in segment) ? (text === '' ? undefined : text) : cellText(input.startsWith('\'') ? text.slice(1) : text);
  }
  let formula = '';
  for (const segment of segments) {
    if ('text' in segment) { formula += segment.text; continue; }
    const quoted = (formula.match(/"/g)?.length ?? 0) % 2 === 1;
    formula += quoted ? textOf(segment.use, segment.value).replace(/"/g, '""') : literal(segment.use, segment.value);
  }
  return formula;
}

/** A cell's text without the spaces around it (a formula as it is), so a slot on its own is on its own. */
function tidy(input: string): string {
  return input.startsWith('=') ? input : input.trim();
}

/** The number format a cell that is one date or money slot gets, when nothing formats it yet. */
function formatFor(nodes: readonly SlotNode[]): string | undefined {
  const [only] = nodes;
  if (nodes.length !== 1 || only?.kind !== 'slot') { return undefined; }
  const { type, format, arg } = only.use;
  if (type.kind === 'date' && (format === undefined || (format === 'date' && arg === undefined))) { return 'yyyy-mm-dd'; }
  if (type.kind === 'timestamp' && (format === undefined || (format === 'date' && arg === undefined))) { return 'yyyy-mm-dd hh:mm'; }
  if (format === 'number') { return arg === undefined || arg === '0' ? '#,##0' : `#,##0.${'0'.repeat(Number(arg))}`; }
  if (format === 'money' || (type.kind === 'money' && format === undefined)) {
    const sign = new Intl.NumberFormat('en-US', { style: 'currency', currency: arg ?? 'USD' }).formatToParts(0).find((part) => part.type === 'currency')?.value ?? '$';
    return sign === '$' ? '$#,##0.00' : `"${sign.trim()}"#,##0.00`;
  }
  return undefined;
}

/** A sheet with a number format on the cells whose slot is a date or money and that have none. */
function withFormats(sheet: SheetData, nodesOf: ReadonlyMap<string, readonly SlotNode[]>): SheetData {
  const look = sheetLooks(sheet);
  const styles = { ...sheet.styles };
  for (const [key, nodes] of nodesOf) {
    const format = formatFor(nodes);
    const cell = parseCell(key);
    if (format !== undefined && cell !== undefined && look(cell.row, cell.col).format === undefined) { styles[key] = { ...styles[key], format }; }
  }
  return { ...sheet, styles };
}

/** Where each range of a look goes once its block of `height` rows ending at `end` has `count` copies. */
function placed(range: string, block: { top: number; end: number; count: number }, grows: boolean): string[] {
  const area = parseRange(range)?.area;
  const height = block.end - block.top + 1;
  const extra = (block.count - 1) * height;
  if (area === undefined || area.bottom === MAX_ROW || extra === 0) { return [range]; }
  const inside = area.top >= block.top && area.bottom <= block.end;
  if (area.bottom === block.end && (!inside || height === 1) && grows) { return [areaText({ ...area, bottom: area.bottom + extra })]; }
  if (!inside) { return [range]; }
  return Array.from({ length: block.count }, (_, at) => areaText({ ...area, top: area.top + at * height, bottom: area.bottom + at * height }));
}

/** A sheet's looks after its block is repeated: ranges to the block's end grow, the ones within it are copied to each item's rows. */
function repeatLooks(sheet: SheetData, block: { top: number; end: number; count: number }): SheetData {
  const next: SheetData = { ...sheet };
  const grow = (range: string): string[] => placed(range, block, true);
  const copy = (range: string): string[] => placed(range, block, false);
  if (sheet.styles !== undefined) { next.styles = Object.fromEntries(Object.entries(sheet.styles).flatMap(([range, format]) => grow(range).map((key) => [key, format]))); }
  if (sheet.merges !== undefined) { next.merges = sheet.merges.flatMap(copy); }
  if (sheet.rules !== undefined) { next.rules = sheet.rules.flatMap((entry) => grow(entry.range).map((range) => ({ ...entry, range }))); }
  if (sheet.tables !== undefined) { next.tables = sheet.tables.flatMap((table) => grow(table.range).map((range) => ({ ...table, range }))); }
  if (sheet.validations !== undefined) { next.validations = sheet.validations.flatMap((validation) => grow(validation.range).map((range) => ({ ...validation, range }))); }
  if (sheet.notes !== undefined) { next.notes = Object.fromEntries(Object.entries(sheet.notes).flatMap(([key, note]) => copy(key).map((at) => [at, note]))); }
  if (sheet.links !== undefined) { next.links = Object.fromEntries(Object.entries(sheet.links).flatMap(([key, link]) => copy(key).map((at) => [at, link]))); }
  if (sheet.heights !== undefined) { next.heights = Object.fromEntries(Object.entries(sheet.heights).flatMap(([row, height]) => copy(`${row}:${row}`).map((at) => [at.split(':')[0] ?? row, height]))); }
  if (sheet.protect?.editable !== undefined) { next.protect = { ...sheet.protect, editable: sheet.protect.editable.flatMap(grow) }; }
  return next;
}

/** One sheet of the book changed. */
function withSheet(book: Workbook, index: number, change: (sheet: SheetData) => SheetData): Workbook {
  return { ...book, sheets: book.sheets.map((sheet, at) => (at === index ? change(sheet) : sheet)) };
}

/** Repeat a block's rows for its items and fill them. */
function repeat(book: Workbook, index: number, block: Block, items: readonly Json[], frame: Frame, root: SlotType, partial: boolean, unfilled: Set<string>): Workbook {
  const sheet = book.sheets[index];
  if (sheet === undefined) { return book; }
  const { name } = sheet;
  const rows = cellsOf(sheet).filter(({ cell }) => cell.row >= block.top && cell.row <= block.bottom).map((one) => ({
    ...one, nodes: typeof one.input === 'string' ? readSlots(tidy(one.input), scopesOf(root, block)).nodes : undefined,
  }));
  const height = block.bottom - block.top + 1;
  const count = Math.max(1, items.length);
  const extra = (count - 1) * height;
  let next = withSheet(book, index, (one) => {
    const formatted = withFormats(one, new Map(rows.flatMap((row) => (row.nodes === undefined ? [] : [[row.key, row.nodes] as const]))));
    const cells = { ...formatted.cells };
    // the block's own cells are written back per item, so inserting rows never rewrites their slots
    for (const { key } of rows) { Reflect.deleteProperty(cells, key); }
    return { ...formatted, cells };
  });
  if (extra > 0) {
    const inserted = restructure(next, name, 'row', block.bottom + 1, extra);
    if (!inserted.ok) { return next; }
    const grown = { sheet: name, end: block.bottom, by: extra };
    const { book: spread } = inserted;
    next = {
      sheets: spread.sheets.map((one, at) => {
        const looks = at === index ? repeatLooks(one, { top: block.top, end: block.bottom, count }) : one;
        return {
          ...looks,
          cells: Object.fromEntries(Object.entries(one.cells).map(([key, input]) => [key, isFormula(input) ? growRanges(input, one.name, grown) : input])),
          ...(looks.charts === undefined ? {} : { charts: looks.charts.map((chart) => ({ ...chart, range: growRanges(chart.range, one.name, grown) })) }),
          ...(looks.validations === undefined ? {} : { validations: looks.validations.map((validation) => (typeof validation.list === 'string' ? { ...validation, list: growRanges(validation.list, one.name, grown) } : validation)) }),
        };
      }),
      ...(spread.names === undefined ? {} : { names: Object.fromEntries(Object.entries(spread.names).map(([key, ref]) => [key, growRanges(ref, '', grown)])) }),
    };
  }
  return withSheet(next, index, (one) => {
    const cells: Record<string, CellInput> = { ...one.cells };
    for (const [at, item] of items.entries()) {
      for (const { cell, input, nodes } of rows) {
        const down = at * height;
        let filled: CellInput | undefined = nodes === undefined || typeof input !== 'string' ? input : fillCell(input, nodes, [frame, { value: item, index: at }], partial, unfilled);
        if (filled !== undefined && typeof input === 'string' && isFormula(input) && typeof filled === 'string') {
          if (extra > 0) { filled = growRanges(shiftFormula(filled, name, { sheet: name, axis: 'row', at: block.bottom + 1, count: extra }), name, { sheet: name, end: block.bottom, by: extra }, true); }
          filled = copyFormula(filled, down, 0);
        }
        if (filled !== undefined) { cells[a1({ row: cell.row + down, col: cell.col })] = filled; }
      }
    }
    return { ...one, cells };
  });
}

/** Whether a row holds nothing. */
function empty(sheet: SheetData, row: number): boolean {
  return cellsOf(sheet).every(({ cell }) => cell.row !== row);
}

/** Whether a formula or name is broken by a value's rows going: for the note a removed block leaves. */
function readsRows(book: Workbook, sheet: string, top: number, bottom: number): boolean {
  let reads = false;
  for (const one of book.sheets) {
    for (const { cell, input } of cellsOf(one)) {
      if (!isFormula(input) || (one.name === sheet && cell.row >= top && cell.row <= bottom)) { continue; }
      mapRefs(input, (ref) => {
        const own = (ref.sheet ?? one.name).toLowerCase() === sheet.toLowerCase();
        const low = Math.min(ref.ends[0].row?.n ?? 0, ref.ends[1].row?.n ?? 0);
        const high = Math.max(ref.ends[0].row?.n ?? 0, ref.ends[1].row?.n ?? 0);
        if (own && low >= top && high <= bottom) { reads = true; }
        return ref;
      });
    }
  }
  return reads;
}

/** Fill a sheet's source with values. Its source comes back as it was when it doesn't read as a workbook. */
export function fillSheet(source: string, root: SlotType, values: Json, partial = false): Filled {
  const read = readWorkbook(source);
  if (!read.ok) { return { source, unfilled: [], problems: [{ severity: 'error', message: read.problem }] }; }
  const unfilled = new Set<string>();
  const problems: Problem[] = [];
  const frame: Frame = { value: withDefaults(root, values) ?? {}, index: 0 };
  let repeats = 0;
  let book: Workbook = { ...read.book, sheets: read.book.sheets.map(({ shown: _shown, ...sheet }) => sheet) };
  for (const index of book.sheets.keys()) {
    // as it is now: rows an earlier sheet's blocks added have moved this one's references
    const original = book.sheets[index];
    if (original === undefined) { continue; }
    const found = findBlocks(original, root);
    // a repeat or condition with no value stays as written, tags and all, for the model to fill
    const waiting = partial ? found.blocks.filter((block) => valueAt(block.use, [frame]) === undefined) : [];
    for (const block of waiting) { unfilled.add(block.use.path); }
    const waits = (row: number): boolean => waiting.some((block) => row >= block.top && row <= block.bottom);
    const blocks = found.blocks.filter((block) => !waiting.includes(block));
    const scopes = scopesOf(root, undefined);
    const own = new Map<string, readonly SlotNode[]>();
    const cells: Record<string, CellInput> = {};
    for (const { key, cell, input } of cellsOf(found.sheet)) {
      const inEach = blocks.some((block) => block.kind === 'each' && cell.row >= block.top && cell.row <= block.bottom);
      if (waits(cell.row)) { continue; }
      if (inEach || typeof input !== 'string' || !input.includes('{{')) { cells[key] = input; continue; }
      const { nodes } = readSlots(tidy(input), scopes);
      own.set(key, nodes);
      const filled = fillCell(input, nodes, [frame], partial, unfilled);
      if (filled !== undefined) { cells[key] = filled; }
    }
    for (const { key, cell, input } of cellsOf(original)) { if (waits(cell.row)) { cells[key] = input; } }
    const text = (value: string): string => {
      if (!value.includes('{{')) { return value; }
      return expand(readSlots(value, scopes).nodes, [frame], partial, unfilled).map((segment) => ('text' in segment ? segment.text : textOf(segment.use, segment.value))).join('');
    };
    book = withSheet(book, index, (sheet) => ({
      ...withFormats({ ...sheet, cells }, own),
      ...(sheet.notes === undefined ? {} : { notes: Object.fromEntries(Object.entries(sheet.notes).map(([key, note]) => [key, text(note).slice(0, 2000) || ' '])) }),
      ...(sheet.charts === undefined ? {} : { charts: sheet.charts.map((chart) => ({ ...chart, title: text(chart.title).slice(0, 120) || 'Chart' })) }),
    }));
    // from the bottom up, so a block's rows are where they were found when its turn comes
    for (const block of [...blocks].reverse()) {
      const value = valueAt(block.use, [frame]);
      if (block.kind === 'if' && !holds(value)) {
        if (readsRows(book, original.name, block.top, block.bottom)) { problems.push({ severity: 'warning', message: `${block.use.raw} leaves out rows ${String(block.top)} to ${String(block.bottom)}, which a formula elsewhere reads: have it read a range that starts above them.`, where: `${original.name}!A${String(block.top)}` }); }
        const cut = restructure(book, original.name, 'row', block.top, block.top - block.bottom - 1);
        if (cut.ok) { book = cut.book; }
        continue;
      }
      // a row that held only the block's tag goes; a repeat with no items keeps one empty row, so a sum over it still reads
      const { top } = block;
      let { bottom } = block;
      for (const row of [bottom, top]) {
        const sheet = book.sheets[index];
        if (top === bottom || sheet === undefined || !empty(sheet, row)) { continue; }
        const cut = restructure(book, original.name, 'row', row, -1);
        if (!cut.ok) { continue; }
        book = cut.book;
        bottom -= 1;
      }
      if (block.kind === 'if') { continue; }
      const items = Array.isArray(value) ? value : [];
      repeats += items.length;
      if (repeats > MAX_REPEATS) { throw new TooManyRepeats(); }
      book = repeat(book, index, { ...block, top, bottom }, items, frame, root, partial, unfilled);
    }
  }
  return { source: writeWorkbook({ ...book, sheets: book.sheets.map(tidyLooks) }), unfilled: [...unfilled], problems };
}
