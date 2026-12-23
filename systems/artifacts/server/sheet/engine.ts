/**
 * The formula engine: IronCalc (`@ironcalc/nodejs`, MIT/Apache-2.0, a native addon; the system is hub-run, so it may
 * load one). Our JSON cell model is the source; each call builds an IronCalc model from it (sheets, named ranges,
 * cells as typed, formats and table looks, widths, heights, hidden rows and columns, frozen panes, gridlines, links),
 * evaluates it, and reads back what every cell shows and every cell's error. XLSX goes through IronCalc too, which reads
 * and writes files by path only: each conversion uses a folder of its own under the machine's temp folder, removed
 * after. Conditional formatting is added on IronCalc's user model (`rules.ts`); what IronCalc doesn't write (merges,
 * validation, notes, filters, protection, the tab's colour, indents) is added to the file after (`xlsx-extras.ts`)
 * and read back from it on import.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Model, UserModel, type BorderStyle as IronBorder, type CellStyle } from '@ironcalc/nodejs';
import {
  a1, areaSize, areaText, cellsOf, colName, colNumber, isFormula, MAX_COL, MAX_ROW, parseCell, parseRange, sheetRef, type Area, type CellFormat,
  type CellInput, type SheetData, type Workbook,
} from '../../shared/sheet.ts';
import { bordersOf, formatLayers, hiddenOf, layLook, linkTarget, mergeAreas, runsOf, sheetLooks, type CellLook, type Layer } from '../../shared/sheet-look.ts';
import { numberFormat, type CellBorder } from '../../shared/sheet-style.ts';
import { ReportBuilder, reportResults, type Result } from '../import/report.ts';
import { excelIconSets, readRules, withRules, type ResolveColour } from './rules.ts';
import { chartNotes, chartParts } from './xlsx-charts.ts';
import { addExtras, MAX_UNLOCKED_CELLS, readExtras, type SheetExtras } from './xlsx-extras.ts';

/** IronCalc's cell type for an error value. */
const ERROR_TYPE = 16;
/** The most cells one format range may cover cell by cell (whole rows and columns are styled as rows and columns). */
export const MAX_STYLED_CELLS = 100_000;

/** What a cell holds after evaluating. */
export interface CellResult {
  readonly input: CellInput;
  readonly value: number | string | boolean | null;
  /** What it shows (its number format applied). */
  readonly text: string;
  /** Its error (`#DIV/0!`), when it shows one. */
  readonly error?: string;
}

/** A problem building the model (a name that doesn't read, a format range too big). */
export interface BuildProblem {
  readonly sheet?: string;
  readonly where?: string;
  readonly message: string;
}

/** A workbook evaluated: each sheet's cells by A1, and the workbook again with what each cell shows. */
export interface Evaluated {
  readonly book: Workbook;
  readonly sheets: ReadonlyArray<{ readonly name: string; readonly cells: ReadonlyMap<string, CellResult> }>;
  readonly problems: BuildProblem[];
}

/** An IronCalc model with every sheet, name, cell and format of a workbook. */
export function buildModel(book: Workbook, problems: BuildProblem[] = []): Model {
  const model = new Model('Workbook', 'en', 'UTC', 'en');
  book.sheets.forEach((sheet, index) => {
    if (index === 0) { model.renameSheet(0, sheet.name); } else { model.addSheet(sheet.name); }
  });
  for (const [name, ref] of Object.entries(book.names ?? {})) {
    try {
      model.newDefinedName(name, null, ref.startsWith('=') ? ref.slice(1) : ref);
    } catch (error) {
      problems.push({ where: name, message: `The named range ${name} (${ref}) can't be defined: ${messageOf(error)}.` });
    }
  }
  book.sheets.forEach((sheet, index) => {
    for (const { cell, input } of cellsOf(sheet)) {
      try {
        setInput(model, index, cell.row, cell.col, input);
      } catch (error) {
        problems.push({ sheet: sheet.name, where: `${sheet.name}!${a1(cell)}`, message: `${a1(cell)} can't be set: ${messageOf(error)}.` });
      }
    }
    applyLook(model, index, sheet, problems);
  });
  return model;
}

/** What went wrong, in words. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Put what was typed into a cell: numbers and true/false as they are, `'text` as text, the rest as a person types it. */
function setInput(model: Model, sheet: number, row: number, col: number, input: CellInput): void {
  if (typeof input === 'number') { model.updateCellWithNumber(sheet, row, col, input); return; }
  if (typeof input === 'boolean') { model.updateCellWithBool(sheet, row, col, input); return; }
  if (input.startsWith('\'')) { model.updateCellWithText(sheet, row, col, input.slice(1)); return; }
  model.setUserInput(sheet, row, col, input);
}

/** A column's width when the sheet sets none, in pixels (the picture of a range and the XLSX). */
export const PLAIN_WIDTH = 90;
/** The font each of our fonts is written as in the XLSX. */
export const XLSX_FONTS: Readonly<Record<'sans' | 'serif' | 'mono', string>> = { sans: 'Calibri', serif: 'Cambria', mono: 'Consolas' };

/** IronCalc's border style for ours (it has no plain dashed line). */
function ironBorder(style: CellBorder['style']): IronBorder {
  return style === 'dashed' ? 'mediumdashed' : style ?? 'thin';
}

/** IronCalc's style with one layer laid over it, at one cell of the layer (borders go on the sides this cell draws). */
function styled(base: CellStyle, layer: Layer, row: number, col: number): CellStyle {
  const look: CellLook = layLook({}, layer, row, col);
  const font = { ...base.font };
  if (look.bold !== undefined) { font.b = look.bold; }
  if (look.italic !== undefined) { font.i = look.italic; }
  if (look.underline !== undefined) { font.u = look.underline; }
  if (look.strike !== undefined) { font.strike = look.strike; }
  if (look.size !== undefined) { font.sz = look.size; }
  if (look.font !== undefined) { font.name = XLSX_FONTS[look.font]; }
  if (look.color !== undefined) { font.color = longHex(look.color); }
  const next: CellStyle = { ...base, font };
  if (look.fill !== undefined) { next.fill = { color: longHex(look.fill) }; }
  if (look.format !== undefined) { next.num_fmt = numberFormat(look.format); }
  if (look.align !== undefined || look.wrap !== undefined || look.valign !== undefined) {
    next.alignment = {
      horizontal: look.align ?? base.alignment?.horizontal ?? 'general',
      vertical: look.valign === undefined ? base.alignment?.vertical ?? 'bottom' : look.valign === 'middle' ? 'center' : look.valign,
      wrap_text: look.wrap ?? base.alignment?.wrap_text ?? false,
    };
  }
  const borders = bordersOf(layer.format.border);
  if (borders.length > 0) {
    const border = borders.some((each) => each.sides === 'none') ? {} : { ...base.border };
    for (const side of ['top', 'right', 'bottom', 'left'] as const) {
      const edge = look[side];
      if (edge !== undefined) { border[side] = { style: ironBorder(edge.style), color: longHex(edge.color) }; }
    }
    next.border = border;
  }
  return next;
}

/** #abc as #AABBCC. */
function longHex(colour: string): string {
  const hex = colour.slice(1);
  return `#${(hex.length === 3 ? hex.split('').map((char) => char + char).join('') : hex).toUpperCase()}`;
}

/** A row made to exist in the file (IronCalc writes a row's height and hiding only on a row with a cell). */
function touchRow(model: Model, index: number, row: number): void {
  if (model.isEmptyCell(index, row, 1)) { model.setCellStyle(index, row, 1, model.getCellStyle(index, row, 1)); }
}

/** A link's colour, as the app and pictures draw it. */
const LINK_COLOUR = '#1D4ED8';

/** A merged cell's borders put on every cell along its edges: Excel draws each cell's own part of a merged cell's edge. */
function bordersOnMerges(model: Model, index: number, sheet: SheetData): void {
  for (const area of mergeAreas(sheet)) {
    if (areaSize(area) > MAX_STYLED_CELLS) { continue; }
    const { border } = model.getCellStyle(index, area.top, area.left);
    for (let row = area.top; row <= area.bottom; row += 1) {
      for (let col = area.left; col <= area.right; col += 1) {
        const edges = {
          ...(row === area.top && border.top !== undefined ? { top: border.top } : {}), ...(col === area.right && border.right !== undefined ? { right: border.right } : {}),
          ...(row === area.bottom && border.bottom !== undefined ? { bottom: border.bottom } : {}), ...(col === area.left && border.left !== undefined ? { left: border.left } : {}),
        };
        if ((row === area.top && col === area.left) || Object.keys(edges).length === 0) { continue; }
        const style = model.getCellStyle(index, row, col);
        model.setCellStyle(index, row, col, { ...style, border: { ...style.border, ...edges } });
      }
    }
  }
}

/** A sheet's formats and table looks, widths, heights, hidden rows and columns, frozen panes, gridlines and links, on the model. */
function applyLook(model: Model, index: number, sheet: SheetData, problems: BuildProblem[]): void {
  for (const range of Object.keys(sheet.styles ?? {})) {
    const parsed = parseRange(range);
    if (parsed === undefined || parsed.sheet !== undefined) {
      problems.push({ sheet: sheet.name, where: `${sheet.name}!${range}`, message: `The format range "${range}" on ${sheet.name} is not a range of this sheet (A1:D4, B:B or 2:2, without a sheet name).` });
    }
  }
  for (const layer of formatLayers(sheet)) {
    const area = layer.area;
    if (area.top === 1 && area.bottom === MAX_ROW) {
      // a whole column draws its borders as a cell in its middle does (no top or bottom edge)
      for (let col = area.left; col <= area.right; col += 1) { model.setColumnStyle(index, col, styled(model.getColumnStyle(index, col) ?? model.getCellStyle(index, MAX_ROW, col), layer, 2, col)); }
      continue;
    }
    if (area.left === 1 && area.right === MAX_COL) {
      for (let row = area.top; row <= area.bottom; row += 1) { model.setRowStyle(index, row, styled(model.getRowStyle(index, row) ?? model.getCellStyle(index, row, MAX_COL), layer, row, 2)); }
      continue;
    }
    if (areaSize(area) > MAX_STYLED_CELLS) {
      const range = areaText(area);
      problems.push({ sheet: sheet.name, where: `${sheet.name}!${range}`, message: `The format range ${range} on ${sheet.name} covers ${String(areaSize(area))} cells; format whole columns (B:B) or a smaller range.` });
      continue;
    }
    for (let row = area.top; row <= area.bottom; row += 1) {
      for (let col = area.left; col <= area.right; col += 1) { model.setCellStyle(index, row, col, styled(model.getCellStyle(index, row, col), layer, row, col)); }
    }
  }
  for (const [row, height] of Object.entries(sheet.heights ?? {})) {
    const n = Number(row);
    if (Number.isInteger(n) && n >= 1 && n <= MAX_ROW) { touchRow(model, index, n); model.setRowHeight(index, n, height); }
  }
  const hidden = hiddenOf(sheet);
  for (const row of hidden.rows) { touchRow(model, index, row); model.setRowHidden(index, row, true); }
  for (const col of hidden.cols) { model.setColumnHidden(index, col, true); }
  if (sheet.gridlines === false) { model.setShowGridLines(index, false); }
  bordersOnMerges(model, index, sheet);
  const look = sheetLooks(sheet);
  for (const [key, link] of Object.entries(sheet.links ?? {})) {
    const cell = parseCell(key);
    const target = linkTarget(link);
    if (cell === undefined || target === undefined) { continue; }
    const style = model.getCellStyle(index, cell.row, cell.col);
    // a link looks like one, unless its cell has a colour of its own
    if (look(cell.row, cell.col).color === undefined) { model.setCellStyle(index, cell.row, cell.col, { ...style, font: { ...style.font, u: true, color: LINK_COLOUR } }); }
    model.setCellLink(index, cell.row, cell.col, target.kind === 'external' ? { type: 'External', target: target.url } : { type: 'Internal', location: `${target.sheet === undefined ? '' : `${sheetRef(target.sheet)}!`}${target.cell}` });
  }
  // the editable cells of a protected sheet must be in the file for the XLSX to unlock them
  for (const range of sheet.protect?.editable ?? []) {
    const area = parseRange(range)?.area;
    if (area === undefined || areaSize(area) > MAX_UNLOCKED_CELLS) { continue; }
    for (let row = area.top; row <= area.bottom; row += 1) {
      for (let col = area.left; col <= area.right; col += 1) { model.setCellStyle(index, row, col, model.getCellStyle(index, row, col)); }
    }
  }
  for (const [column, width] of Object.entries(sheet.widths ?? {})) {
    if (!/^[A-Za-z]{1,3}$/.test(column)) {
      problems.push({ sheet: sheet.name, where: `${sheet.name}!${column}`, message: `The width key "${column}" on ${sheet.name} is not a column letter (A, B, AA).` });
      continue;
    }
    model.setColumnWidth(index, colNumber(column), width);
  }
  if (sheet.frozen?.rows !== undefined) { model.setFrozenRowsCount(index, sheet.frozen.rows); }
  if (sheet.frozen?.cols !== undefined) { model.setFrozenColumnsCount(index, sheet.frozen.cols); }
}

/** What a typed input shows when nothing formats it. */
function plainText(input: CellInput): string {
  if (typeof input === 'string') { return input.startsWith('\'') ? input.slice(1) : input; }
  return typeof input === 'boolean' ? (input ? 'TRUE' : 'FALSE') : String(input);
}

/** Evaluate a workbook: every cell's value, error and shown text, and the workbook with `shown` written again. */
export function evaluate(book: Workbook): Evaluated {
  const problems: BuildProblem[] = [];
  const model = buildModel(book, problems);
  model.evaluate();
  const sheets = book.sheets.map((sheet, index) => {
    const cells = new Map<string, CellResult>();
    const shown: Record<string, string> = {};
    for (const { key, cell, input } of cellsOf(sheet)) {
      const value = model.getCellValue(index, cell.row, cell.col);
      const text = model.getFormattedCellValue(index, cell.row, cell.col);
      const type: number = model.getCellType(index, cell.row, cell.col);
      const error = type === ERROR_TYPE ? String(value) : undefined;
      cells.set(key, { input, value, text, ...(error === undefined ? {} : { error }) });
      if (isFormula(input) || text !== plainText(input)) { shown[key] = text; }
    }
    return { name: sheet.name, cells, shown };
  });
  const evaluated: Workbook = {
    ...book,
    sheets: book.sheets.map((sheet, index) => {
      const { shown: _old, ...rest } = sheet;
      const shown = sheets[index]?.shown ?? {};
      return Object.keys(shown).length === 0 ? rest : { ...rest, shown };
    }),
  };
  return { book: evaluated, sheets: sheets.map(({ name, cells }) => ({ name, cells })), problems };
}

/** A temp folder for one conversion, removed after `work`. */
function withTemp<T>(work: (folder: string) => T): T {
  const folder = mkdtempSync(join(tmpdir(), 'fnloom-sheet-'));
  try {
    return work(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** What one sheet adds to its XLSX beyond what IronCalc writes. */
export function extrasOf(sheet: SheetData): SheetExtras | undefined {
  const merges = mergeAreas(sheet).map(areaText);
  const validations = (sheet.validations ?? []).flatMap((validation) => {
    const range = parseRange(validation.range);
    return range === undefined || range.sheet !== undefined ? [] : [{ range: areaText(range.area), validation }];
  });
  const notes = Object.entries(sheet.notes ?? {}).filter(([cell]) => parseCell(cell) !== undefined).map(([cell, text]) => ({ cell, text }));
  const filtered = (sheet.tables ?? []).find((table) => table.filter === true && parseRange(table.range) !== undefined);
  const editable = (sheet.protect?.editable ?? []).flatMap((range) => { const area = parseRange(range)?.area; return area === undefined ? [] : [area]; });
  // indents are not in IronCalc's styles: each indented cell's style gets one in the file
  const indent = new Map<string, number>();
  const look = sheetLooks(sheet);
  for (const layer of formatLayers(sheet)) {
    if (layer.format.indent === undefined || layer.area.bottom === MAX_ROW || layer.area.right === MAX_COL || areaSize(layer.area) > MAX_STYLED_CELLS) { continue; }
    for (let row = layer.area.top; row <= layer.area.bottom; row += 1) {
      for (let col = layer.area.left; col <= layer.area.right; col += 1) { indent.set(a1({ row, col }), look(row, col).indent ?? 0); }
    }
  }
  const icons = excelIconSets(sheet.rules ?? []);
  const extras: SheetExtras = {
    ...(merges.length === 0 ? {} : { merges }),
    ...(validations.length === 0 ? {} : { validations }),
    ...(notes.length === 0 ? {} : { notes }),
    ...(filtered === undefined ? {} : { filter: areaText(parseRange(filtered.range)?.area ?? { top: 1, left: 1, bottom: 1, right: 1 }) }),
    ...(sheet.protect === undefined ? {} : { protect: { editable } }),
    ...(sheet.tab === undefined ? {} : { tab: sheet.tab }),
    ...(indent.size === 0 ? {} : { indent }),
    ...(icons.length === 0 ? {} : { iconSets: icons }),
  };
  return Object.keys(extras).length === 0 ? undefined : extras;
}

/** What an XLSX of a workbook can't hold the way the app shows it, in words for the export's notes. */
export function xlsxNotes(book: Workbook): string[] {
  const notes: string[] = [];
  if (book.sheets.some((sheet) => (sheet.rules ?? []).some((entry) => entry.rule.kind === 'icons' && entry.rule.set === 'stars'))) { notes.push('Star icons are written as Excel\'s three-symbol icon set (Excel\'s basic icon sets have no stars).'); }
  if (book.sheets.some((sheet) => (sheet.validations ?? []).some((validation) => Array.isArray(validation.list) && validation.list.join(',').length > 255))) { notes.push('A dropdown list longer than 255 characters is left out of the XLSX: keep its items in a range and point the list at it.'); }
  notes.push(...chartNotes(book));
  if (book.sheets.filter((sheet) => (sheet.tables ?? []).filter((table) => table.filter === true).length > 1).length > 0) { notes.push('A sheet has filter buttons on one range only in Excel: the first table with filter has them.'); }
  return notes;
}

/** The workbook as an XLSX file, its charts as Excel's own (with every formula's value cached, so viewers show numbers before recalculating). */
export function toXlsx(book: Workbook): Uint8Array {
  const model = buildModel(book);
  model.evaluate();
  const ruled = book.sheets.some((sheet) => (sheet.rules ?? []).length > 0);
  const saver: Model | UserModel = ruled ? withRules(model, book) : model;
  const bytes = withTemp((folder) => {
    const file = join(folder, 'book.xlsx');
    saver.saveToXlsx(file);
    return new Uint8Array(readFileSync(file));
  });
  const evaluated = book.sheets.some((sheet) => (sheet.charts ?? []).length > 0) ? evaluate(book) : undefined;
  return addExtras(bytes, book.sheets.map((sheet) => {
    const [extras, charts] = [extrasOf(sheet), evaluated === undefined ? [] : chartParts(evaluated, sheet)];
    return charts.length === 0 ? extras : { ...extras, charts };
  }), PLAIN_WIDTH);
}

/** An IronCalc border style as ours. */
function borderStyleOf(style: string): CellBorder['style'] {
  switch (style) {
    case 'thin': case 'medium': case 'thick': case 'double': case 'dotted': return style;
    case 'mediumdashed': case 'mediumdashdot': case 'mediumdashdotdot': case 'slantdashdot': return 'dashed';
    default: return 'thin';
  }
}

/** Our font of a font name, or undefined when it is the workbook's own. */
function fontOf(name: string, plain: string): CellFormat['font'] {
  if (name === plain || name === '') { return undefined; }
  if (/mono|consol|courier|menlo|code/i.test(name)) { return 'mono'; }
  if (/serif|cambria|georgia|times|garamond|libertinus|book|palatino/i.test(name) && !/sans/i.test(name)) { return 'serif'; }
  return 'sans';
}

/** Our format of an IronCalc style, keeping only what differs from a plain cell (`plain`, the workbook's default). */
function formatOf(style: CellStyle, hexColour: ResolveColour, plain?: CellStyle): CellFormat {
  const format: Record<string, unknown> = {};
  if (style.num_fmt !== '' && style.num_fmt.toLowerCase() !== 'general') { format['format'] = style.num_fmt; }
  if (style.font.b) { format['bold'] = true; }
  if (style.font.i) { format['italic'] = true; }
  if (style.font.u) { format['underline'] = true; }
  if (style.font.strike) { format['strike'] = true; }
  if (plain !== undefined && style.font.sz !== plain.font.sz && style.font.sz >= 6 && style.font.sz <= 48) { format['size'] = style.font.sz; }
  const font = plain === undefined ? undefined : fontOf(style.font.name, plain.font.name);
  if (font !== undefined) { format['font'] = font; }
  const [color, fill] = [hexColour(style.font.color), hexColour(style.fill.color)];
  if (color !== undefined && color !== '#000000' && color !== hexColour(plain?.font.color)) { format['color'] = color; }
  if (fill !== undefined && fill !== '#ffffff') { format['fill'] = fill; }
  const horizontal = style.alignment?.horizontal;
  if (horizontal === 'left' || horizontal === 'center' || horizontal === 'right') { format['align'] = horizontal; }
  const vertical = style.alignment?.vertical;
  if (vertical === 'top' || vertical === 'center') { format['valign'] = vertical === 'center' ? 'middle' : 'top'; }
  if (style.alignment?.wrap_text === true) { format['wrap'] = true; }
  // borders as the sides this one cell draws: all four alike are 'all', else one side each
  const edges = (['top', 'right', 'bottom', 'left'] as const).flatMap((side) => {
    const item = style.border[side];
    return item === undefined ? [] : [{ side, style: borderStyleOf(item.style), color: hexColour(item.color) ?? '#000000' }];
  });
  const [first] = edges;
  if (first !== undefined) {
    const alike = edges.length === 4 && edges.every((edge) => edge.style === first.style && edge.color.toLowerCase() === first.color.toLowerCase());
    const border: CellBorder[] = alike ? [{ sides: 'all', style: first.style, color: first.color.toLowerCase() }] : edges.map((edge) => ({ sides: edge.side, style: edge.style, color: edge.color.toLowerCase() }));
    format['border'] = border.length === 1 ? border[0] : border;
  }
  return format;
}

/** Whether a format's borders draw the same on every cell of a run along a row, and of a column. */
function bordersRun(format: CellFormat): { row: boolean; col: boolean } {
  const sides = bordersOf(format.border).map((each) => each.sides);
  return { row: !sides.some((side) => side === 'left' || side === 'right'), col: !sides.some((side) => side === 'top' || side === 'bottom') };
}

/**
 * Cells with the same format, gathered into as few ranges as a simple sweep finds (runs in a row, then stacked rows).
 * A border on one side of each cell only grows the way that keeps it on every cell (a top line along a row).
 */
export function rangesOf(cells: ReadonlyArray<{ row: number; col: number; format: CellFormat }>): Record<string, CellFormat> {
  const byFormat = new Map<string, { format: CellFormat; cells: Array<{ row: number; col: number }> }>();
  for (const cell of cells) {
    const key = JSON.stringify(cell.format);
    if (key === '{}') { continue; }
    const group = byFormat.get(key) ?? { format: cell.format, cells: [] };
    group.cells.push(cell);
    byFormat.set(key, group);
  }
  const out: Record<string, CellFormat> = {};
  for (const { format, cells: group } of byFormat.values()) {
    const grows = bordersRun(format);
    group.sort((x, y) => x.row - y.row || x.col - y.col);
    // runs along each row
    const runs: Area[] = [];
    for (const cell of group) {
      const last = runs[runs.length - 1];
      if (grows.row && last !== undefined && last.top === cell.row && last.right === cell.col - 1) { runs[runs.length - 1] = { ...last, right: cell.col }; } else { runs.push({ top: cell.row, bottom: cell.row, left: cell.col, right: cell.col }); }
    }
    // the same run on the next row grows the area down
    const areas: Area[] = [];
    for (const run of runs) {
      const index = grows.col ? areas.findIndex((area) => area.left === run.left && area.right === run.right && area.bottom === run.top - 1) : -1;
      const found = index < 0 ? undefined : areas[index];
      if (found !== undefined) { areas[index] = { ...found, bottom: run.bottom }; } else { areas.push(run); }
    }
    for (const area of areas) { out[areaText(area)] = format; }
  }
  return out;
}

/** The most cells of a sheet, formulas and rules an import names in its report. */
const MAX_NAMED = 5;

/** An XLSX file read into a workbook; what it kept and left out goes to `report`. */
export function fromXlsx(bytes: Uint8Array, report = new ReportBuilder()): { book: Workbook } {
  return withTemp((folder) => {
    const file = join(folder, 'book.xlsx');
    writeFileSync(file, bytes);
    const model = Model.fromXlsx(file, 'en', 'UTC', 'en');
    model.evaluate();
    const user = UserModel.fromXlsx(file, 'en', 'UTC', 'en');
    const extras = readExtras(bytes);
    // a theme's colour, or one written with its own hash
    const colour: ResolveColour = (color) => { const hex = color === undefined ? '' : typeof color === 'string' ? color : user.resolveColor(color); return /^#[0-9a-fA-F]{6}$/.test(hex) ? hex.toLowerCase() : undefined; };
    const unread: string[] = [];
    const results: Result[] = [];
    let formulas = 0;
    const props = model.getWorksheetsProperties();
    const sheets: SheetData[] = props.map((prop) => ({ name: prop.name, cells: {} }));
    const plains = props.map((_, index) => model.getCellStyle(index, MAX_ROW, MAX_COL));
    const styledCells: Array<Array<{ row: number; col: number; format: CellFormat }>> = props.map(() => []);
    const linked = props.map((_, index) => new Set(model.getLinks(index).map((link) => a1({ row: link.row, col: link.column }))));
    for (const [sheet, row, col] of model.getAllCells()) {
      const target = sheets[sheet];
      if (target === undefined) { continue; }
      const formula = model.getCellFormula(sheet, row, col);
      const value = model.getCellValue(sheet, row, col);
      let input: CellInput | undefined;
      const kept = extras[sheet]?.cached.get(a1({ row, col }));
      const type: number = model.getCellType(sheet, row, col);
      if (formula !== null && formula !== '' && type === ERROR_TYPE && kept !== undefined) { input = kept; unread.push(`${target.name}!${a1({ row, col })}`); }
      else if (formula !== null && formula !== '') {
        input = formula.startsWith('=') ? formula : `=${formula}`; formulas += 1;
        if (kept !== undefined) { results.push({ where: `${target.name}!${a1({ row, col })}`, held: kept, made: value }); }
      }
      else if (typeof value === 'number' || typeof value === 'boolean') { input = value; }
      else if (typeof value === 'string' && value !== '') { input = /^[=']/.test(value) || parseNumber(value) !== undefined ? `'${value}` : value; }
      if (input !== undefined) { target.cells[a1({ row, col })] = input; }
      const style = model.getCellStyle(sheet, row, col);
      const format = formatOf(style, colour, plains[sheet]);
      // a link is drawn as one without a format of its own
      if (linked[sheet]?.has(a1({ row, col })) === true && (typeof style.font.color !== 'string' || format.color?.toUpperCase() === LINK_COLOUR)) { delete format.color; delete format.underline; }
      const indent = extras[sheet]?.indent.get(a1({ row, col }));
      styledCells[sheet]?.push({ row, col, format: indent === undefined ? format : { ...format, indent: Math.min(indent, 10) } });
    }
    sheets.forEach((sheet, index) => {
      const styles = rangesOf(styledCells[index] ?? []);
      if (Object.keys(styles).length > 0) { sheet.styles = styles; }
      const [, maxRow, , maxCol] = model.getSheetDimensions(index);
      const widths: Record<string, number> = {};
      const hiddenCols: number[] = [];
      for (let col = 1; col <= 200; col += 1) {
        const width = extras[index]?.widths.get(col);
        if (col <= maxCol && width !== undefined) { widths[colName(col)] = width; }
        if (model.isColumnHidden(index, col)) { hiddenCols.push(col); }
      }
      if (Object.keys(widths).length > 0) { sheet.widths = widths; }
      const heights: Record<string, number> = {};
      const hiddenRows: number[] = [];
      for (let row = 1; row <= Math.min(maxRow, 5000); row += 1) {
        const height = extras[index]?.heights.get(row);
        if (height !== undefined) { heights[String(row)] = height; }
        if (model.isRowHidden(index, row)) { hiddenRows.push(row); }
      }
      if (Object.keys(heights).length > 0) { sheet.heights = heights; }
      const hidden = [...runsOf(hiddenCols, 'col'), ...runsOf(hiddenRows, 'row')];
      if (hidden.length > 0) { sheet.hidden = hidden; }
      const rows = model.getFrozenRowsCount(index);
      const cols = model.getFrozenColumnsCount(index);
      if (rows > 0 || cols > 0) { sheet.frozen = { ...(rows > 0 ? { rows } : {}), ...(cols > 0 ? { cols } : {}) }; }
      const links: Record<string, string> = {};
      for (const link of model.getLinks(index)) {
        if (link.dynamic) { continue; }
        links[a1({ row: link.row, col: link.column })] = link.type === 'External' ? link.target : link.location;
      }
      if (Object.keys(links).length > 0) { sheet.links = links; }
      const ruled = readRules(user, index, colour);
      if (ruled.rules.length > 0) { sheet.rules = ruled.rules.slice(0, 200); report.add('kept', 'rule', { count: sheet.rules.length }); }
      report.add('dropped', 'rule', { count: ruled.lost.length + Math.max(0, ruled.rules.length - 200), how: 'of a kind we have none of', where: ruled.lost.slice(0, MAX_NAMED).map(({ range }) => `${sheet.name}!${range}`) });
      const extra = extras[index];
      if (extra !== undefined) {
        if (extra.merges.length > 0) { sheet.merges = extra.merges.slice(0, 1000); }
        if (extra.validations.length > 0) { sheet.validations = extra.validations.slice(0, 200); }
        if (Object.keys(extra.notes).length > 0) { sheet.notes = extra.notes; }
        if (extra.filter !== undefined) { sheet.tables = [{ range: extra.filter, look: 'none', filter: true }]; }
        if (extra.protect !== undefined) { sheet.protect = extra.protect.editable.length === 0 ? {} : { editable: extra.protect.editable }; }
        const tab = extra.tab ?? colour(props[index]?.color);
        if (tab !== undefined) { sheet.tab = tab; }
        if (extra.gridlines === false) { sheet.gridlines = false; }
        report.add('kept', 'validation', { count: Math.min(200, extra.validations.length) });
        report.add('kept', 'comment', { count: Object.keys(extra.notes).length, how: 'as notes on their cells' });
        report.add('dropped', 'validation', { count: extra.lost.length, how: 'of a kind we have none of', where: extra.lost.slice(0, MAX_NAMED).map((range) => `${sheet.name}!${range}`) });
      }
    });
    const names: Record<string, string> = {};
    for (const name of model.getDefinedNameList()) {
      // Excel's own names (print areas, filters) are said another way or not at all
      if (/^_xlnm\./i.test(name.name) || /^(?:print_area|print_titles|_filterdatabase)$/i.test(name.name)) { continue; }
      if (name.scope === undefined) { names[name.name] = name.formula; } else { report.add('dropped', 'name', { how: 'of one sheet only', where: name.name }); }
    }
    const hidden = props.filter((prop) => prop.state !== 'visible').map((prop) => prop.name);
    report.add('kept', 'sheet', { count: sheets.length });
    report.add('kept', 'formula', { count: formulas });
    report.add('kept', 'name', { count: Object.keys(names).length });
    report.add('approximated', 'formula', { count: unread.length, how: 'kept as its last value, which ours can\'t work out', where: unread.slice(0, MAX_NAMED) });
    reportResults(report, results);
    report.add('approximated', 'hidden-sheet', { count: hidden.length, how: 'shown like the others', where: hidden });
    return { book: { sheets, ...(Object.keys(names).length > 0 ? { names } : {}) } };
  });
}

/** A number from text a CSV holds (`1200`, `-3.5`, `1e3`), or undefined. */
export function parseNumber(text: string): number | undefined {
  return /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(text.trim()) ? Number(text.trim()) : undefined;
}

/** A sheet's cells as CSV: each cell's value (numbers unformatted, formulas as their result), rows to the used area. */
export function toCsv(evaluated: Evaluated, sheetName: string): string {
  const index = evaluated.book.sheets.findIndex((sheet) => sheet.name.toLowerCase() === sheetName.toLowerCase());
  const sheet = evaluated.book.sheets[index];
  const cells = evaluated.sheets[index]?.cells;
  if (sheet === undefined || cells === undefined) { return ''; }
  const used = cellsOf(sheet);
  const bottom = Math.max(0, ...used.map((entry) => entry.cell.row));
  const right = Math.max(0, ...used.map((entry) => entry.cell.col));
  const lines: string[] = [];
  for (let row = 1; row <= bottom; row += 1) {
    const values: string[] = [];
    for (let col = 1; col <= right; col += 1) {
      const result = cells.get(a1({ row, col }));
      const value = result === undefined ? '' : result.error ?? (result.value === null ? '' : typeof result.value === 'boolean' ? (result.value ? 'TRUE' : 'FALSE') : String(result.value));
      values.push(/[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
    }
    lines.push(values.join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

/** CSV text read as rows of fields (quoted fields, "" inside quotes, CRLF or LF; `,`, `;` or tab, whichever the first line uses most). */
export function parseCsv(text: string): string[][] {
  const body = text.replace(/^\uFEFF/, '');
  const head = body.split(/\r?\n/, 1)[0] ?? '';
  const counts = [',', ';', '\t'].map((mark) => ({ mark, count: head.split(mark).length }));
  const delimiter = counts.sort((x, y) => y.count - x.count)[0]?.mark ?? ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let at = 0; at < body.length; at += 1) {
    const char = body[at] ?? '';
    if (quoted) {
      if (char === '"') {
        if (body[at + 1] === '"') { field += '"'; at += 1; } else { quoted = false; }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"' && field === '') { quoted = true; }
    else if (char === delimiter) { row.push(field); field = ''; }
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && body[at + 1] === '\n') { at += 1; }
      row.push(field); rows.push(row); row = []; field = '';
    } else { field += char; }
  }
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row); }
  return rows;
}

/** CSV text as a one-sheet workbook: numbers as numbers, text as text (never a formula: `=` stays text). */
export function fromCsv(text: string, name = 'Sheet1'): Workbook {
  const cells: Record<string, CellInput> = {};
  parseCsv(text).forEach((fields, rowIndex) => {
    fields.forEach((field, colIndex) => {
      if (field === '') { return; }
      const number = parseNumber(field);
      const key = a1({ row: rowIndex + 1, col: colIndex + 1 });
      cells[key] = number ?? (/^['=+\-@]/.test(field) ? `'${field}` : field);
    });
  });
  return { sheets: [{ name, cells }] };
}

/** Whether a source looks like CSV rather than our JSON (for create and import from text). */
export function looksLikeCsv(source: string): boolean {
  const trimmed = source.trim();
  return trimmed !== '' && !trimmed.startsWith('{') && /[,;\t]/.test(trimmed.split(/\r?\n/, 1)[0] ?? '');
}

/** Whether an A1 key is a cell. */
export function isCellKey(key: string): boolean {
  return parseCell(key) !== undefined && !key.includes('$');
}
