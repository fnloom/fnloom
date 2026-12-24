/**
 * A spreadsheet of Excel's as our workbook. The formula engine reads its cells, formats, rules and names
 * (`sheet/engine.ts`) from a copy that holds only the parts it needs: no macros, pictures, embedded files, queries or
 * other workbooks. Its tables and charts are read here. Formulas are worked out by our own engine; nothing in the file is
 * run and nothing outside it is asked for.
 */
import type { Element } from 'domhandler';
import { zipSync, type Unzipped } from 'fflate';
import { parseRange, type SheetData, type Workbook } from '../../shared/sheet.ts';
import type { SheetTable } from '../../shared/sheet-style.ts';
import { fromXlsx } from '../sheet/engine.ts';
import { readChart } from './charts.ts';
import { countElements, ImportRefused, openZip, readXml, type Budget, type ImportLimits } from './limits.ts';
import { at, find, isMarkup, kids, mainPart, readTheme, relations, walk, type Theme } from './ooxml.ts';
import type { ReportBuilder } from './report.ts';
import { withCharts, type PlacedChart } from './sheet-charts.ts';

/** The parts the engine and its extras read; everything else stays out of what it is given. */
const ENGINE_PARTS = /^(?:\[Content_Types\]\.xml|_rels\/\.rels|xl\/(?:_rels\/)?workbook\.xml(?:\.rels)?|xl\/(?:styles|sharedStrings)\.xml|xl\/theme\/[^/]+\.xml|xl\/worksheets\/(?:_rels\/)?[^/]+\.xml(?:\.rels)?|xl\/tables\/[^/]+\.xml|xl\/comments[^/]*\.xml)$/i;

/** Read an .xlsx (or a template or macro workbook, whose macros are left out). */
export function readXlsx(bytes: Uint8Array, limits: ImportLimits, report: ReportBuilder): Workbook {
  const paths: string[] = [];
  const parts = openZip(bytes, limits, (path) => { paths.push(path); return isMarkup(path); });
  const budget: Budget = { elements: limits.elements };
  const lean: Unzipped = {};
  for (const [path, part] of Object.entries(parts)) {
    if (!ENGINE_PARTS.test(path)) { continue; }
    countElements(part, budget);
    // no part of an Office file has a document type: one with entities in it was made to do harm
    if (Buffer.from(part.buffer, part.byteOffset, Math.min(part.length, 4_096)).includes('<!DOCTYPE')) { throw new ImportRefused('unreadable', 'This file is damaged, or is not the kind of file its name says.'); }
    lean[path] = part;
    if (/\/worksheets\//i.test(path)) { thaw(part); }
  }
  const main = mainPart(parts, 'xl/workbook.xml', { elements: limits.elements });
  const named = kids(at(readXml(parts, main, { elements: limits.elements }), 'workbook/sheets'), 'sheet');
  if (named.length === 0) { throw new ImportRefused('unreadable', 'This file is damaged: it has no sheets.'); }
  let book: Workbook;
  try {
    book = fromXlsx(zipSync(lean, { level: 1 }), report).book;
  } catch {
    throw new ImportRefused('unreadable', 'This spreadsheet could not be read: open it in a spreadsheet program, save it again as .xlsx, and import that.');
  }
  const links = relations(parts, main, budget);
  const theme = readTheme(readXml(parts, links.find((link) => link.type === 'theme')?.path ?? '', budget));
  const charts: PlacedChart[] = [];
  const sheets = book.sheets.map((sheet): SheetData => {
    const id = named.find((one) => one.attribs['name'] === sheet.name)?.attribs['r:id'];
    const path = links.find((link) => link.id === id)?.path;
    const own = path === undefined ? [] : relations(parts, path, budget);
    charts.push(...own.filter((link) => link.type === 'drawing').flatMap((link) => drawingCharts(parts, link.path, sheet.name, theme, budget, report)));
    const tables = own.filter((link) => link.type === 'table').flatMap((link) => tableOf(readXml(parts, link.path, budget), theme) ?? []);
    report.add('kept', 'table', { count: tables.length });
    report.add('approximated', 'pivot', { count: own.filter((link) => link.type === 'pivotTable').length, how: 'kept as its cells', where: sheet.name });
    return tables.length === 0 ? sheet : { ...sheet, tables: [...sheet.tables ?? [], ...tables].slice(0, 100) };
  });
  const count = (pattern: RegExp) => paths.filter((path) => pattern.test(path)).length;
  report.add('dropped', 'macro', { count: Math.min(1, count(/vbaProject\.bin$/i)), how: 'never run' });
  report.add('dropped', 'link', { count: count(/^xl\/externalLinks\/[^/]+\.xml$/i), how: 'to other workbooks' });
  report.add('dropped', 'object', { count: count(/^xl\/(?:embeddings|activeX)\/[^/]+\.(?!rels$)[^/]+$/i) });
  return withCharts({ ...book, sheets }, charts, report);
}

/** Panes frozen after a split are frozen panes too, which the engine knows by one word only (its length is kept). */
function thaw(part: Uint8Array): void {
  const text = Buffer.from(part.buffer, part.byteOffset, Math.min(part.length, 16_384));
  for (let from = text.indexOf('"frozenSplit"'); from >= 0; from = text.indexOf('"frozenSplit"', from + 1)) { text.write('"frozen"     ', from); }
}

/** The charts of a sheet's drawing; its pictures and shapes are left out, and said to be. */
function drawingCharts(parts: Unzipped, path: string, sheet: string, theme: Theme, budget: Budget, report: ReportBuilder): PlacedChart[] {
  const doc = readXml(parts, path, budget);
  const links = relations(parts, path, budget);
  const charts: PlacedChart[] = [];
  let [pictures, words] = [0, 0];
  for (const one of walk(doc)) {
    if (one.name === 'xdr:pic') { pictures += 1; }
    if (one.name === 'xdr:sp' && find(one, 'a:t') !== undefined) { words += 1; }
    const id = one.name === 'c:chart' || one.name === 'cx:chart' ? one.attribs['r:id'] : undefined;
    const part = id === undefined ? undefined : links.find((link) => link.id === id);
    if (part !== undefined) { charts.push({ sheet, chart: part.type === 'chart' ? readChart(readXml(parts, part.path, budget), (name) => theme.colours.get(name)) : { style: {}, series: [] } }); }
  }
  report.add('dropped', 'picture', { count: pictures, how: 'a sheet has none', where: sheet });
  report.add('dropped', 'text-box', { count: words, how: 'a sheet has none', where: sheet });
  return charts;
}

/** A table's range with the look its style is nearest to, in the theme's colour for it. */
function tableOf(doc: ReturnType<typeof readXml>, theme: Theme): SheetTable | undefined {
  const table: Element | undefined = at(doc, 'table');
  const range = table?.attribs['ref'];
  if (table === undefined || range === undefined || parseRange(range) === undefined || table.attribs['headerRowCount'] === '0') { return undefined; }
  const style = at(table, 'tableStyleInfo');
  const [, family = '', number = ''] = /^TableStyle(Light|Medium|Dark)(\d+)$/.exec(style?.attribs['name'] ?? '') ?? [];
  const at7 = (Number(number) - 1) % 7;
  const banded = ['1', 'true'].includes(style?.attribs['showRowStripes'] ?? '');
  const row = Math.floor((Number(number) - 1) / 7);
  // Excel's styles come in sevens: black, then the six accents
  const look = family === '' ? 'none' as const : family === 'Light' ? (row === 0 ? 'accent' as const : row === 1 ? 'header' as const : 'plain' as const) : banded ? 'banded' as const : 'header' as const;
  const color = family === '' || family === 'Dark' ? undefined : theme.colours.get(at7 === 0 ? 'dk1' : `accent${String(at7)}`);
  const totals = Number(table.attribs['totalsRowCount'] ?? 0) > 0;
  const filter = kids(table, 'autoFilter').length > 0;
  return { range, look, ...(look === 'none' || color === undefined ? {} : { color }), ...(totals ? { totals } : {}), ...(filter ? { filter } : {}) };
}
