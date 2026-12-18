/**
 * A sheet's files and its source made tidy. Every write normalizes the source: CSV becomes a one-sheet workbook, the
 * workbook is evaluated, and it is written back with what each cell shows, one row per line. Files: XLSX (IronCalc,
 * values cached), CSV (one sheet's values), our JSON, and a PNG of a range: a table set by Typst with the cells as they
 * show (formats, bold, fills, alignment, widths), column letters and row numbers, and the sheet's charts under it
 * (drawn by the widgets system) when the whole sheet is drawn.
 */
import { sheetChartEmbed } from '../../shared/embeds.ts';
import { a1, areaText, chartRange, colName, readWorkbook, sheetChartOptions, usedArea, writeWorkbook, type Area, type CellFormat, type Workbook } from '../../shared/sheet.ts';
import type { ExportFormat } from '../../shared/types.ts';
import { str } from '../markdown/typst.ts';
import { MIMES, normalizeSvg, type Made, type Outside } from '../pipeline.ts';
import { compileTypst, svgToPng } from '../render/offload.ts';
import { shadowName } from '../render/typst.ts';
import { evaluate, fromCsv, looksLikeCsv, toCsv, toXlsx, type Evaluated } from './engine.ts';
import { findRange, findSheet } from './ops.ts';

/** The most rows and columns a picture of a range shows. */
export const PICTURE_ROWS = 80;
export const PICTURE_COLS = 26;
/** A column's width when the sheet sets none, in pixels. */
const PLAIN_WIDTH = 90;

/**
 * A sheet's source as it is kept: our JSON, evaluated and written one row per line. CSV text becomes a one-sheet
 * workbook. A source that isn't a workbook is kept as it is (its check says why).
 */
export function normalizeSheet(source: string): string {
  const text = looksLikeCsv(source) ? writeWorkbook(fromCsv(source)) : source;
  const read = readWorkbook(text);
  if (!read.ok) { return text; }
  return writeWorkbook(evaluate(read.book).book);
}

/** A workbook, evaluated, from a kept source (or why not). */
export function evaluatedOf(source: string): Evaluated | { problem: string } {
  const read = readWorkbook(source);
  return read.ok ? evaluate(read.book) : { problem: read.problem };
}

/** Text escaped for Typst markup. */
function escape(text: string): string {
  return text.replace(/[\\*_`#$@<>[\]~/=+\-"'^]/g, (char) => `\\${char}`);
}

/** The format that applies to a cell: every range holding it, in order. */
function formatAt(styles: Readonly<Record<string, CellFormat>> | undefined, row: number, col: number): CellFormat {
  let format: CellFormat = {};
  for (const [range, look] of Object.entries(styles ?? {})) {
    const area = findArea(range);
    if (area !== undefined && row >= area.top && row <= area.bottom && col >= area.left && col <= area.right) { format = { ...format, ...look }; }
  }
  return format;
}

/** An area from a style key. */
function findArea(range: string): Area | undefined {
  const read = findRange({ sheets: [{ name: 'S', cells: {} }] }, range);
  return typeof read === 'string' ? undefined : read.area;
}

/** A Typst colour from #rgb or #rrggbb. */
function colour(hex: string): string {
  return `rgb(${str(hex)})`;
}

/** The Typst table of a range, as the cells show. */
export function rangeTypst(evaluated: Evaluated, index: number, area: Area): string {
  const sheet = evaluated.book.sheets[index];
  const results = evaluated.sheets[index]?.cells;
  if (sheet === undefined) { return ''; }
  const widths = [26, ...Array.from({ length: area.right - area.left + 1 }, (_, at) => sheet.widths?.[colName(area.left + at)] ?? PLAIN_WIDTH)];
  const cells: string[] = ['[]', ...Array.from({ length: area.right - area.left + 1 }, (_, at) => `table.cell(fill: luma(236), align: center)[#text(fill: luma(90))[${colName(area.left + at)}]]`)];
  for (let row = area.top; row <= area.bottom; row += 1) {
    cells.push(`table.cell(fill: luma(236), align: right)[#text(fill: luma(90))[${String(row)}]]`);
    for (let col = area.left; col <= area.right; col += 1) {
      const key = a1({ row, col });
      const result = results?.get(key);
      const text = result?.text ?? '';
      const format = formatAt(sheet.styles, row, col);
      let body = escape(text);
      if (format.bold === true) { body = `#strong[${body}]`; }
      if (format.italic === true) { body = `#emph[${body}]`; }
      if (format.underline === true) { body = `#underline[${body}]`; }
      if (result?.error !== undefined) { body = `#text(fill: rgb("#b91c1c"))[${body}]`; } else if (format.color !== undefined) { body = `#text(fill: ${colour(format.color)})[${body}]`; }
      const numeric = typeof result?.value === 'number';
      const align = format.align ?? (numeric ? 'right' : 'left');
      const parts = [`align: ${align}`, ...(format.fill === undefined ? [] : [`fill: ${colour(format.fill)}`])];
      cells.push(`table.cell(${parts.join(', ')})[${body}]`);
    }
  }
  const columns = widths.map((width) => `${String(Math.round(width * 0.75))}pt`).join(', ');
  return `#table(columns: (${columns}), stroke: 0.5pt + luma(205), inset: (x: 4pt, y: 3pt),\n  ${cells.join(',\n  ')}\n)`;
}

/** A range of a sheet as a PNG (the whole used area, with the sheet's charts under it, when no range is named). */
async function sheetPicture(input: { id: string; source: string; range?: string | undefined; sheet?: string | undefined; width?: number | undefined }, evaluated: Evaluated, outside: Outside): Promise<Made | { problem: string }> {
  let index: number;
  let area: Area;
  const notes: string[] = [];
  if (input.range === undefined) {
    const found = findSheet(evaluated.book, input.sheet);
    if (typeof found === 'string') { return { problem: found }; }
    index = found.index;
    area = usedArea(found.sheet) ?? { top: 1, left: 1, bottom: 10, right: 5 };
  } else {
    const found = findRange(evaluated.book, input.range, input.sheet);
    if (typeof found === 'string') { return { problem: found }; }
    index = found.index;
    const used = usedArea(found.sheet) ?? { top: 1, left: 1, bottom: 1, right: 1 };
    area = { ...found.area, bottom: Math.min(found.area.bottom, Math.max(used.bottom, found.area.top)), right: Math.min(found.area.right, Math.max(used.right, found.area.left)) };
  }
  if (area.bottom - area.top + 1 > PICTURE_ROWS || area.right - area.left + 1 > PICTURE_COLS) {
    const cut: Area = { ...area, bottom: Math.min(area.bottom, area.top + PICTURE_ROWS - 1), right: Math.min(area.right, area.left + PICTURE_COLS - 1) };
    notes.push(`Only ${areaText(cut)} is drawn (at most ${String(PICTURE_ROWS)} rows and ${String(PICTURE_COLS)} columns); draw the rest with a range.`);
    area = cut;
  }
  const sheet = evaluated.book.sheets[index];
  const files = new Map<string, Uint8Array>();
  const charts: string[] = [];
  if (input.range === undefined && sheet !== undefined) {
    for (const chart of sheet.charts ?? []) {
      const drawn = await outside.widget(sheetChartEmbed(input.id, chartRange(sheet.name, chart.range), chart.type, chart.title, sheetChartOptions(chart)), { width: 640, height: 320 });
      if ('problem' in drawn) { notes.push(`The chart "${chart.title}" couldn't be drawn: ${drawn.problem}`); charts.push(`#block(stroke: 0.5pt + luma(180), inset: 8pt)[#text(fill: luma(90))[${escape(`${chart.title}: not drawn`)}]]`); continue; }
      const svg = normalizeSvg(drawn.svg);
      const png = await svgToPng(svg.svg, { width: Math.round(svg.width * 2) });
      const name = shadowName(png.bytes, 'png');
      files.set(name, png.bytes);
      charts.push(`#text(weight: "semibold")[${escape(chart.title)}]\n#image(${str(`/${name}`)}, width: ${String(Math.round(svg.width * 0.75))}pt)`);
    }
  }
  const title = sheet === undefined ? '' : `#text(size: 10pt, weight: "semibold")[${escape(sheet.name)}]\n#v(2pt)\n`;
  const typst = `#set page(width: auto, height: auto, margin: 10pt, fill: white)\n#set text(font: "Inter", size: 8.5pt)\n${title}${rangeTypst(evaluated, index, area)}\n${charts.map((chart) => `#v(10pt)\n${chart}`).join('\n')}\n`;
  const out = await compileTypst(typst, files);
  const svg = out.svgs[0];
  if (svg === undefined) { return { problem: 'The range drew no picture.' }; }
  const png = await svgToPng(svg, { width: input.width ?? 1200 });
  return { bytes: png.bytes, ...MIMES.png, width: png.width, height: png.height, pages: 1, notes };
}

/** Make a file of a sheet: XLSX, CSV (one sheet), our JSON, or a PNG of a range. */
export async function makeSheetFile(input: { id: string; title: string; source: string; format: ExportFormat; range?: string | undefined; sheet?: string | undefined; width?: number | undefined }, outside: Outside): Promise<Made | { problem: string }> {
  const evaluated = evaluatedOf(input.source);
  if ('problem' in evaluated) { return evaluated; }
  const encoder = new TextEncoder();
  switch (input.format) {
    case 'xlsx': {
      const charts = evaluated.book.sheets.some((sheet) => (sheet.charts ?? []).length > 0);
      return { bytes: toXlsx(evaluated.book), ...MIMES.xlsx, notes: charts ? ['Charts are drawn by the widgets system and are not written into the XLSX file; export a PNG of the sheet for them.'] : [] };
    }
    case 'csv': {
      const found = findSheet(evaluated.book, input.sheet);
      if (typeof found === 'string') { return { problem: found }; }
      const notes = evaluated.book.sheets.length > 1 && input.sheet === undefined ? [`CSV holds one sheet: this is ${found.sheet.name} (name another with sheet).`] : [];
      return { bytes: encoder.encode(toCsv(evaluated, found.sheet.name)), ...MIMES.csv, notes };
    }
    case 'json': return { bytes: encoder.encode(writeWorkbook(evaluated.book)), ...MIMES.json, notes: [] };
    case 'png': return sheetPicture(input, evaluated, outside);
    case 'pdf': case 'docx': case 'html': case 'md': case 'svg': case 'mmd': case 'pptx': return { problem: `A sheet exports as xlsx, csv, json or png, not ${input.format}.` };
  }
}

/** A workbook's source from an XLSX file's workbook (for import). */
export function sourceOf(book: Workbook): string {
  return writeWorkbook(evaluate(book).book);
}
