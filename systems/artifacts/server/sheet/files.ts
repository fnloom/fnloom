/**
 * A sheet's files and its source made tidy. Every write normalizes the source: CSV becomes a one-sheet workbook, the
 * workbook is evaluated, and it is written back with what each cell shows, one row per line. Files: XLSX (IronCalc,
 * values cached), CSV (one sheet's values), our JSON, and a PNG of a range: a table set by Typst with the cells as they
 * show (formats, fonts, fills, alignment, indents, borders, table looks, merged cells, row heights, hidden rows and
 * columns left out, conditional formatting as evaluated, note markers and links), column letters and row numbers, and
 * the sheet's charts under it (drawn by the widgets system) when the whole sheet is drawn. Dropdowns and protection
 * have no look in a picture: the app and the XLSX have them.
 */
import { sheetChartEmbed } from '../../shared/embeds.ts';
import { a1, areaText, chartRange, colName, readWorkbook, sheetChartOptions, usedArea, writeWorkbook, type Area, type Workbook } from '../../shared/sheet.ts';
import { heightOf, hiddenOf, mergeAt, mergeAreas, sheetLooks, type CellLook, type Edge } from '../../shared/sheet-look.ts';
import type { ExportFormat } from '../../shared/types.ts';
import { str } from '../markdown/typst.ts';
import { MIMES, normalizeSvg, type Made, type Outside } from '../pipeline.ts';
import { compileTypst, svgToPng } from '../render/offload.ts';
import { shadowName } from '../render/typst.ts';
import { buildModel, evaluate, fromCsv, looksLikeCsv, PLAIN_WIDTH, toCsv, toXlsx, xlsxNotes, type Evaluated } from './engine.ts';
import { ruleLooks, withRules, type RuleLook } from './rules.ts';
import { findRange, findSheet } from './ops.ts';

/** The most rows and columns a picture of a range shows. */
export const PICTURE_ROWS = 80;
export const PICTURE_COLS = 26;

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

/** A Typst colour from #rgb or #rrggbb. */
function colour(hex: string): string {
  return `rgb(${str(hex)})`;
}

/** The font family each of our fonts is drawn with (fonts the renderer carries). */
const TYPST_FONTS: Readonly<Record<'sans' | 'serif' | 'mono', string>> = { sans: 'Inter', serif: 'Libertinus Serif', mono: 'DejaVu Sans Mono' };

/** A border side as a Typst stroke (a double line is drawn as one thick line). */
function strokeOf(edge: Edge): string {
  const thickness = { thin: 0.75, medium: 1.5, thick: 2.5, double: 2, dotted: 0.9, dashed: 0.9 }[edge.style];
  const dash = edge.style === 'dotted' ? ', dash: "dotted"' : edge.style === 'dashed' ? ', dash: "dashed"' : '';
  return `(paint: ${colour(edge.color)}, thickness: ${String(thickness)}pt${dash})`;
}

/** Typst's vertical alignment for ours. */
function valignOf(valign: CellLook['valign']): string {
  return valign === 'top' ? 'top' : valign === 'middle' ? 'horizon' : valign === 'bottom' ? 'bottom' : '';
}

/**
 * The Typst table of a range, as the cells show: formats and table looks, borders, merged cells, row heights, the
 * evaluated look of conditional formatting (`rules`, from the hub), note markers and links; a number too wide for its
 * column is #s and a word is cut off; hidden rows and columns are left out.
 */
export function rangeTypst(evaluated: Evaluated, index: number, area: Area, rules: ReadonlyMap<string, RuleLook> = new Map()): string {
  const sheet = evaluated.book.sheets[index];
  const results = evaluated.sheets[index]?.cells;
  if (sheet === undefined) { return ''; }
  const hidden = hiddenOf(sheet);
  const cols = Array.from({ length: area.right - area.left + 1 }, (_, at) => area.left + at).filter((col) => !hidden.cols.has(col));
  const rows = Array.from({ length: area.bottom - area.top + 1 }, (_, at) => area.top + at).filter((row) => !hidden.rows.has(row));
  const looks = sheetLooks(sheet);
  const merges = mergeAreas(sheet);
  const widths = [26, ...cols.map((col) => sheet.widths?.[colName(col)] ?? PLAIN_WIDTH)];
  const heights = ['auto', ...rows.map((row) => { const height = heightOf(sheet, row); return height === undefined ? 'auto' : `${String(Math.round(height * 0.75))}pt`; })];
  const cells: string[] = ['[]', ...cols.map((col) => `table.cell(fill: luma(236), align: center)[#text(fill: luma(90))[${colName(col)}]]`)];
  for (const row of rows) {
    cells.push(`table.cell(fill: luma(236), align: right)[#text(fill: luma(90))[${String(row)}]]`);
    for (const col of cols) {
      const merge = mergeAt(merges, row, col);
      const spanned = merge !== undefined && merge.area.top >= area.top && merge.area.left >= area.left;
      if (spanned && !merge.first) { continue; }
      const key = a1({ row, col });
      const result = results?.get(key);
      const text = result?.text ?? '';
      const look = looks(row, col);
      const rule = rules.get(key) ?? {};
      let body = escape(text);
      if (look.bold === true || rule.bold === true) { body = `#strong[${body}]`; }
      if (look.italic === true || rule.italic === true) { body = `#emph[${body}]`; }
      if (look.underline === true) { body = `#underline[${body}]`; }
      if (look.strike === true) { body = `#strike[${body}]`; }
      const link = sheet.links?.[key];
      const textColour = result?.error !== undefined ? '#b91c1c' : rule.color ?? look.color ?? (link === undefined ? undefined : '#1d4ed8');
      if (link !== undefined) { body = `#underline[${body}]`; }
      const font = [...(textColour === undefined ? [] : [`fill: ${colour(textColour)}`]), ...(look.size === undefined ? [] : [`size: ${String(look.size)}pt`]), ...(look.font === undefined ? [] : [`font: ${str(TYPST_FONTS[look.font])}`])];
      if (font.length > 0) { body = `#text(${font.join(', ')})[${body}]`; }
      if (rule.icon !== undefined) { body = `#text(fill: ${colour(rule.icon.color)})[${rule.icon.glyph}] ${body}`; }
      if (look.indent !== undefined && look.indent > 0) { body = `#pad(left: ${String(look.indent * 7.5)}pt)[${body}]`; }
      const numeric = typeof result?.value === 'number';
      // nothing is drawn over the cell beside it: a number its column is too narrow for is #s, as in Excel, and a word is cut off. Measured only when it could be too wide
      const room = (sheet.widths?.[colName(col)] ?? PLAIN_WIDTH) * 0.75 - 8;
      const longest = numeric ? text : text.split(/\s+/).reduce((most, word) => (word.length > most.length ? word : most), '');
      if (!spanned && longest.length * (look.size ?? 8.5) * 0.8 > room) {
        const [measured, instead] = numeric ? [body, 'repeat[\\#]'] : [escape(longest), `block(width: 100%, clip: true, inset: (bottom: 2pt))[${body}]`];
        body = `#layout(room => if measure([${measured}]).width > room.width { ${instead} } else [${body}])`;
      }
      const align = look.align ?? (numeric ? 'right' : 'left');
      if (rule.bar !== undefined) {
        body = `#block(width: 100%)[#place(left + horizon, rect(width: ${String(Math.round(rule.bar.value * 100))}%, height: 1.15em, fill: ${colour(rule.bar.color)}.transparentize(40%), stroke: none))#align(${align})[${body}]]`;
      }
      if (sheet.notes?.[key] !== undefined) { body = `${body}#place(top + right, dx: 4pt, dy: -3pt, polygon(fill: rgb("#d97706"), (0pt, 0pt), (5pt, 0pt), (5pt, 5pt)))`; }
      const vertical = valignOf(look.valign);
      const fill = rule.fill ?? look.fill;
      const stroke = (['top', 'right', 'bottom', 'left'] as const).flatMap((side) => { const edge = look[side]; return edge === undefined ? [] : [`${side}: ${strokeOf(edge)}`]; });
      const parts = [
        `align: ${align}${vertical === '' ? '' : ` + ${vertical}`}`,
        ...(fill === undefined ? [] : [`fill: ${colour(fill)}`]),
        ...(stroke.length === 0 ? [] : [`stroke: (${stroke.join(', ')})`]),
      ];
      if (spanned) {
        const colspan = cols.filter((each) => each >= merge.area.left && each <= merge.area.right).length;
        const rowspan = rows.filter((each) => each >= merge.area.top && each <= merge.area.bottom).length;
        if (colspan > 1) { parts.push(`colspan: ${String(colspan)}`); }
        if (rowspan > 1) { parts.push(`rowspan: ${String(rowspan)}`); }
      }
      cells.push(`table.cell(${parts.join(', ')})[${body}]`);
    }
  }
  const columns = widths.map((width) => `${String(Math.round(width * 0.75))}pt`).join(', ');
  const grid = sheet.gridlines === false ? 'none' : '0.5pt + luma(205)';
  return `#table(columns: (${columns}), rows: (${heights.join(', ')}), stroke: ${grid}, inset: (x: 4pt, y: 3pt),\n  ${cells.join(',\n  ')}\n)`;
}

/** Each cell's look under a sheet's rules, worked out by the engine (none when the sheet has no rules). */
export function sheetRuleLooks(book: Workbook, index: number, area?: Area): Map<string, RuleLook> {
  const sheet = book.sheets[index];
  if (sheet === undefined || (sheet.rules ?? []).length === 0) { return new Map(); }
  const model = buildModel(book);
  model.evaluate();
  return ruleLooks(withRules(model, book, true), book, index, area);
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
  const tab = sheet?.tab === undefined ? '' : `#box(width: 7pt, height: 7pt, fill: ${colour(sheet.tab)}, radius: 1pt) `;
  const title = sheet === undefined ? '' : `${tab}#text(size: 10pt, weight: "semibold")[${escape(sheet.name)}]\n#v(2pt)\n`;
  const typst = `#set page(width: auto, height: auto, margin: 10pt, fill: white)\n#set text(font: "Inter", size: 8.5pt)\n${title}${rangeTypst(evaluated, index, area, sheetRuleLooks(evaluated.book, index, area))}\n${charts.map((chart) => `#v(10pt)\n${chart}`).join('\n')}\n`;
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
    case 'xlsx': return { bytes: toXlsx(evaluated.book), ...MIMES.xlsx, notes: xlsxNotes(evaluated.book) };
    case 'csv': {
      const found = findSheet(evaluated.book, input.sheet);
      if (typeof found === 'string') { return { problem: found }; }
      const notes = evaluated.book.sheets.length > 1 && input.sheet === undefined ? [`CSV holds one sheet: this is ${found.sheet.name} (name another with sheet).`] : [];
      return { bytes: encoder.encode(toCsv(evaluated, found.sheet.name)), ...MIMES.csv, notes };
    }
    case 'json': return { bytes: encoder.encode(writeWorkbook(evaluated.book)), ...MIMES.json, notes: [] };
    case 'png': return sheetPicture(input, evaluated, outside);
    case 'pdf': case 'docx': case 'html': case 'md': case 'svg': case 'mmd': case 'pptx': case 'dotx': case 'potx': case 'xltx': return { problem: `A sheet exports as xlsx, csv, json or png, not ${input.format}.` };
  }
}

/** A workbook's source from an XLSX file's workbook (for import). */
export function sourceOf(book: Workbook): string {
  return writeWorkbook(evaluate(book).book);
}
