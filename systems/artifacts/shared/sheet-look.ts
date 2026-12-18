/**
 * What each cell of a sheet looks like, worked out from its source the same way on the server (the engine, the
 * picture of a range) and in the browser (the grid): table looks laid out as formats over their ranges, then the
 * sheet's formats in order, borders placed on each cell by where it sits in its range (outer, inner, top…); merged
 * cells, hidden rows and columns, row heights; and what a validated range accepts. Conditional formatting is not here:
 * it depends on evaluated values, so the hub works it out (`artifacts/sheet_looks`).
 */
import {
  a1, colName, inArea, MAX_COL, MAX_ROW, parseCell, parseRange, shownText, splitSheet, type Area, type SheetData, type Workbook,
} from './sheet.ts';
import { type BorderStyle, type CellBorder, type CellFormat, type SheetTable, type SheetValidation } from './sheet-style.ts';

/** One side of a cell's border. */
export interface Edge {
  readonly style: BorderStyle;
  readonly color: string;
}

/** A cell's look: its format's fields (borders as the sides this cell draws). */
export interface CellLook extends Omit<CellFormat, 'border'> {
  top?: Edge;
  right?: Edge;
  bottom?: Edge;
  left?: Edge;
}

/** One format laid over an area. */
export interface Layer {
  readonly area: Area;
  readonly format: CellFormat;
}

/** A table's colour when it names none. */
export const TABLE_COLOUR = '#2563eb';
/** The most rows a table's banding lays out. */
const MAX_BANDS = 5_000;

/** #abc as #aabbcc. */
export function longColour(colour: string): string {
  const hex = colour.slice(1);
  return `#${(hex.length === 3 ? hex.split('').map((char) => char + char).join('') : hex).toLowerCase()}`;
}

/** A colour mixed toward white (`amount` 0 keeps it, 1 is white). */
export function tint(colour: string, amount: number): string {
  const hex = longColour(colour).slice(1);
  const parts = [0, 2, 4].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
  return `#${parts.map((part) => Math.round(part + (255 - part) * amount).toString(16).padStart(2, '0')).join('')}`;
}

/** The formats a table's look lays over its range: header, bands, rules, totals. */
export function tableLayers(table: SheetTable): Layer[] {
  const area = parseRange(table.range)?.area;
  if (area === undefined || area.bottom === MAX_ROW || area.right === MAX_COL) { return []; }
  const colour = longColour(table.color ?? TABLE_COLOUR);
  const header: Area = { ...area, bottom: area.top };
  const last = table.totals === true && area.bottom > area.top + 1 ? area.bottom : undefined;
  const bodyBottom = last === undefined ? area.bottom : last - 1;
  const layers: Layer[] = [];
  const rows = (each: (row: number, index: number) => CellFormat | undefined) => {
    for (let row = area.top + 1; row <= Math.min(bodyBottom, area.top + MAX_BANDS); row += 1) {
      const format = each(row, row - area.top - 1);
      if (format !== undefined) { layers.push({ area: { ...area, top: row, bottom: row }, format }); }
    }
  };
  switch (table.look) {
    case 'none': break;
    case 'plain':
      layers.push({ area: header, format: { bold: true, border: { sides: 'bottom', style: 'thin', color: colour } } });
      break;
    case 'banded':
      layers.push({ area: header, format: { bold: true, fill: colour, color: '#ffffff' } });
      rows((_, index) => (index % 2 === 1 ? { fill: tint(colour, 0.85) } : undefined));
      break;
    case 'header':
      layers.push({ area, format: { border: { sides: 'all', style: 'thin', color: tint(colour, 0.55) } } });
      layers.push({ area: header, format: { bold: true, fill: colour, color: '#ffffff' } });
      break;
    case 'ledger':
      layers.push({ area: header, format: { bold: true, border: { sides: 'bottom', style: 'medium', color: colour } } });
      rows(() => ({ border: { sides: 'bottom', style: 'thin', color: tint(colour, 0.7) } }));
      break;
    case 'accent':
      layers.push({ area: header, format: { bold: true, color: colour, border: { sides: 'bottom', style: 'thick', color: colour } } });
      rows((_, index) => (index % 2 === 1 ? { fill: tint(colour, 0.9) } : undefined));
      break;
  }
  if (last !== undefined && table.look !== 'none') {
    layers.push({ area: { ...area, top: last, bottom: last }, format: { bold: true, border: { sides: 'top', style: table.look === 'ledger' ? 'double' : 'thin', color: colour } } });
  }
  return layers;
}

/** Every format of a sheet as layers in the order they apply: table looks first, then its formats. */
export function formatLayers(sheet: Pick<SheetData, 'styles' | 'tables'>): Layer[] {
  const layers: Layer[] = [];
  for (const table of sheet.tables ?? []) { layers.push(...tableLayers(table)); }
  for (const [range, format] of Object.entries(sheet.styles ?? {})) {
    const parsed = parseRange(range);
    if (parsed !== undefined && parsed.sheet === undefined) { layers.push({ area: parsed.area, format }); }
  }
  return layers;
}

/** A border as a list. */
export function bordersOf(border: CellFormat['border']): CellBorder[] {
  return border === undefined ? [] : Array.isArray(border) ? border : [border];
}

/** The sides a border draws on one cell of its area. */
export function sidesAt(border: CellBorder, area: Area, row: number, col: number): Array<'top' | 'right' | 'bottom' | 'left'> {
  const edge = { top: row === area.top, bottom: row === area.bottom, left: col === area.left, right: col === area.right };
  switch (border.sides) {
    case 'all': return ['top', 'right', 'bottom', 'left'];
    case 'outer': return (['top', 'right', 'bottom', 'left'] as const).filter((side) => edge[side]);
    case 'inner': return (['top', 'right', 'bottom', 'left'] as const).filter((side) => !edge[side]);
    case 'top': case 'bottom': case 'left': case 'right': return edge[border.sides] ? [border.sides] : [];
    case 'none': return [];
  }
}

/** Laid over a look: a format's fields, and its borders on the sides this cell draws. */
export function layLook(look: CellLook, layer: Layer, row: number, col: number): CellLook {
  const { border, ...fields } = layer.format;
  const next: CellLook = { ...look, ...fields };
  for (const each of bordersOf(border)) {
    if (each.sides === 'none') { delete next.top; delete next.right; delete next.bottom; delete next.left; continue; }
    const edge: Edge = { style: each.style ?? 'thin', color: longColour(each.color ?? '#000000') };
    for (const side of sidesAt(each, layer.area, row, col)) { next[side] = edge; }
  }
  return next;
}

/** A sheet's looks, worked out once: each cell's look by row and column. */
export function sheetLooks(sheet: Pick<SheetData, 'styles' | 'tables'>): (row: number, col: number) => CellLook {
  const layers = formatLayers(sheet);
  return (row, col) => {
    let look: CellLook = {};
    for (const layer of layers) {
      if (inArea({ row, col }, layer.area)) { look = layLook(look, layer, row, col); }
    }
    return look;
  };
}

/** A cell's look in one call (a sheet read once for many cells is quicker with `sheetLooks`). */
export function lookAt(sheet: Pick<SheetData, 'styles' | 'tables'>, row: number, col: number): CellLook {
  return sheetLooks(sheet)(row, col);
}

// ─── Merges, hidden rows and columns, heights ───

/** A sheet's merged areas (ranges that don't read are left out; the check names them). */
export function mergeAreas(sheet: Pick<SheetData, 'merges'>): Area[] {
  return (sheet.merges ?? []).flatMap((range) => {
    const parsed = parseRange(range);
    return parsed === undefined || parsed.sheet !== undefined ? [] : [parsed.area];
  });
}

/** The merge a cell is in, and whether it is the merge's first cell (the one that shows). */
export function mergeAt(merges: readonly Area[], row: number, col: number): { area: Area; first: boolean } | undefined {
  const area = merges.find((each) => inArea({ row, col }, each));
  return area === undefined ? undefined : { area, first: area.top === row && area.left === col };
}

/** Whether two areas share a cell. */
export function overlaps(x: Area, y: Area): boolean {
  return x.top <= y.bottom && y.top <= x.bottom && x.left <= y.right && y.left <= x.right;
}

/** A sheet's hidden rows and columns. */
export function hiddenOf(sheet: Pick<SheetData, 'hidden'>): { rows: Set<number>; cols: Set<number> } {
  const rows = new Set<number>();
  const cols = new Set<number>();
  for (const range of sheet.hidden ?? []) {
    const area = parseRange(range)?.area;
    if (area === undefined) { continue; }
    if (area.top === 1 && area.bottom === MAX_ROW) { for (let col = area.left; col <= Math.min(area.right, area.left + 1000); col += 1) { cols.add(col); } }
    else if (area.left === 1 && area.right === MAX_COL) { for (let row = area.top; row <= Math.min(area.bottom, area.top + 10_000); row += 1) { rows.add(row); } }
  }
  return { rows, cols };
}

/** Rows or columns (by number) as ranges of runs (`5:7`, `C:D`). */
export function runsOf(numbers: Iterable<number>, axis: 'row' | 'col'): string[] {
  const ranges: string[] = [];
  let start: number | undefined;
  let last = -1;
  const push = () => {
    if (start !== undefined) { ranges.push(axis === 'row' ? `${String(start)}:${String(last)}` : `${colName(start)}:${colName(last)}`); }
  };
  for (const n of [...numbers].sort((x, y) => x - y)) {
    if (start !== undefined && n === last + 1) { last = n; continue; }
    push();
    start = n;
    last = n;
  }
  push();
  return ranges;
}

/** A row's height in pixels, when the sheet sets one. */
export function heightOf(sheet: Pick<SheetData, 'heights'>, row: number): number | undefined {
  return sheet.heights?.[String(row)];
}

// ─── Validation ───

/** The validation that applies to a cell (the last one listed over it). */
export function validationAt(sheet: Pick<SheetData, 'validations'>, row: number, col: number): SheetValidation | undefined {
  let found: SheetValidation | undefined;
  for (const validation of sheet.validations ?? []) {
    const area = parseRange(validation.range)?.area;
    if (area !== undefined && inArea({ row, col }, area)) { found = validation; }
  }
  return found;
}

/** The items a list validation offers: its own, or what the cells of its range show (`own` is the sheet it is on). */
export function listItems(book: Workbook, own: string, validation: SheetValidation): string[] {
  if (validation.list === undefined) { return []; }
  if (Array.isArray(validation.list)) { return validation.list; }
  const text = validation.list.replace(/^=/, '');
  const range = parseRange(text);
  if (range === undefined) { return []; }
  const name = range.sheet ?? splitSheet(text).sheet ?? own;
  const sheet = book.sheets.find((each) => each.name.toLowerCase() === name.toLowerCase());
  if (sheet === undefined) { return []; }
  const items: string[] = [];
  const area = range.area;
  for (let row = area.top; row <= Math.min(area.bottom, area.top + 500); row += 1) {
    for (let col = area.left; col <= Math.min(area.right, area.left + 50); col += 1) {
      const shown = shownText(sheet, a1({ row, col }));
      if (shown !== '') { items.push(shown); }
    }
  }
  return items;
}

/** A date (yyyy-mm-dd) as a spreadsheet's day number, or undefined. */
export function dateSerial(text: string): number | undefined {
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text.trim());
  if (match === null) { return undefined; }
  const time = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Number.isNaN(time) ? undefined : Math.round((time - Date.UTC(1899, 11, 30)) / 86_400_000);
}

/** A day number as yyyy-mm-dd. */
export function serialDate(serial: number): string {
  return new Date(Date.UTC(1899, 11, 30) + Math.round(serial) * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Why a value breaks a validation, or undefined when it keeps it (an empty cell always does). `value` is the cell's
 * value (a date as its day number or as yyyy-mm-dd text); `items` the list's items.
 */
export function breaks(validation: SheetValidation, value: string | number | boolean | null | undefined, items: readonly string[]): string | undefined {
  if (value === null || value === undefined || value === '') { return undefined; }
  const say = (fallback: string) => validation.message ?? fallback;
  if (validation.list !== undefined) {
    const text = typeof value === 'boolean' ? (value ? 'TRUE' : 'FALSE') : String(value);
    return items.some((item) => item.toLowerCase() === text.toLowerCase()) ? undefined : say(`Pick one of: ${items.slice(0, 12).join(', ')}${items.length > 12 ? ', …' : ''}.`);
  }
  if (validation.number !== undefined) {
    const { min, max, whole } = validation.number;
    const limits = `${whole === true ? 'a whole number' : 'a number'}${min === undefined ? '' : ` from ${String(min)}`}${max === undefined ? '' : ` ${min === undefined ? 'up to' : 'to'} ${String(max)}`}`;
    if (typeof value !== 'number') { return say(`Enter ${limits}.`); }
    if ((whole === true && !Number.isInteger(value)) || (min !== undefined && value < min) || (max !== undefined && value > max)) { return say(`Enter ${limits}.`); }
    return undefined;
  }
  if (validation.date !== undefined) {
    const serial = typeof value === 'number' ? value : typeof value === 'string' ? dateSerial(value) : undefined;
    const after = validation.date.after === undefined ? undefined : dateSerial(validation.date.after);
    const before = validation.date.before === undefined ? undefined : dateSerial(validation.date.before);
    const limits = `a date (yyyy-mm-dd)${after === undefined ? '' : ` on or after ${validation.date.after ?? ''}`}${before === undefined ? '' : `${after === undefined ? '' : ' and'} on or before ${validation.date.before ?? ''}`}`;
    if (serial === undefined) { return say(`Enter ${limits}.`); }
    if ((after !== undefined && serial < after) || (before !== undefined && serial > before)) { return say(`Enter ${limits}.`); }
  }
  return undefined;
}

// ─── Notes and links ───

/** Where a link goes: a web or mail address, or a place in the workbook. */
export function linkTarget(link: string): { kind: 'external'; url: string } | { kind: 'internal'; sheet?: string; cell: string } | undefined {
  const text = link.trim();
  if (/^(?:https?:\/\/|mailto:)\S+$/i.test(text)) { return { kind: 'external', url: text }; }
  const { sheet, rest } = splitSheet(text.replace(/^#/, ''));
  const cell = parseRange(rest);
  if (cell === undefined) { return undefined; }
  return { kind: 'internal', ...(sheet === undefined ? {} : { sheet }), cell: rest.toUpperCase().replace(/\$/g, '') };
}

/** Whether a key is a cell address (A1, not $A$1). */
export function isCellAddress(key: string): boolean {
  return parseCell(key) !== undefined && !key.includes('$');
}
