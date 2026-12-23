/**
 * An OpenDocument spreadsheet as our workbook: values, formulas in our spelling, merged cells, names, notes, links,
 * number formats, the plain looks of cells, widths, dropdowns and number limits, and charts. A formula ours can't work
 * out keeps the value the file has for it. Rows and columns the file repeats to fill a sheet's end are not written out.
 */
import type { Element, ParentNode } from 'domhandler';
import { textContent } from 'domutils';
import { hexColor } from '../../shared/deck-look.ts';
import { a1, areaText, colName, MAX_COL, MAX_ROW, parseRange, type CellFormat, type CellInput, type SheetData, type Workbook } from '../../shared/sheet.ts';
import { dateSerial, linkTarget } from '../../shared/sheet-look.ts';
import type { SheetValidation } from '../../shared/sheet-style.ts';
import { evaluate, rangesOf } from '../sheet/engine.ts';
import { odfRange } from './charts.ts';
import { ImportRefused, openZip, readXml, type Budget, type ImportLimits } from './limits.ts';
import { odfCharts, odfPoints } from './odp-look.ts';
import { find, isMarkup, kids, num, walk } from './ooxml.ts';
import { reportResults, type ReportBuilder, type Result } from './report.ts';
import { withCharts, type PlacedChart } from './sheet-charts.ts';

/** The most sheets a workbook of ours has. */
const MAX_SHEETS = 50;
/** The last column whose width is read. */
const MAX_WIDTHS = 200;

/** A cell the file gives both a formula and a value for. */
interface Kept {
  readonly key: string;
  readonly value: CellInput;
}

/** Read an .ods (or its template). */
export function readOds(bytes: Uint8Array, limits: ImportLimits, report: ReportBuilder): Workbook {
  const parts = openZip(bytes, limits, isMarkup);
  const budget: Budget = { elements: limits.elements };
  const content = readXml(parts, 'content.xml', budget);
  const body = find(content, 'office:spreadsheet');
  const tables = kids(body, 'table:table');
  if (tables.length === 0) { throw new ImportRefused('unreadable', 'This file is damaged: it has no sheets.'); }
  const styles = new Styles([content, readXml(parts, 'styles.xml', budget)]);
  const validations = new Map(kids(find(body, 'table:content-validations'), 'table:content-validation').map((one) => [one.attribs['table:name'] ?? '', one]));
  const objects = odfCharts(parts, budget);
  const charts: PlacedChart[] = [];
  const kept: Kept[][] = [];
  const room = { cells: limits.tableCells };
  const read = tables.slice(0, MAX_SHEETS).map((table, index): SheetData => {
    const sheet = new SheetReader(sheetName(table.attribs['table:name'] ?? '', index), styles, validations, room, report);
    const data = sheet.read(table);
    kept.push(sheet.kept);
    for (const frame of walk(table)) {
      if (frame.name !== 'draw:frame') { continue; }
      const object = kids(frame, 'draw:object')[0]?.attribs['xlink:href']?.replace(/^\.\//, '').replace(/\/$/, '');
      const chart = objects.get(object ?? '');
      if (chart !== undefined) { charts.push({ sheet: data.name, chart }); } else if (kids(frame, 'draw:image').length > 0) { report.add('dropped', 'picture', { how: 'a sheet has none', where: data.name }); }
    }
    return data;
  });
  report.add('dropped', 'sheet', { count: tables.length - MAX_SHEETS, how: `over the ${String(MAX_SHEETS)} a workbook may have` });
  for (const range of kids(find(body, 'table:database-ranges'), 'table:database-range')) {
    const parsed = parseRange(odfRange(range.attribs['table:target-range-address']) ?? '');
    const on = read.find((sheet) => sheet.name === parsed?.sheet);
    if (parsed !== undefined && on !== undefined && range.attribs['table:display-filter-buttons'] === 'true') { on.tables = [...on.tables ?? [], { range: areaText(parsed.area), look: 'none', filter: true }]; }
  }
  frozenPanes(readXml(parts, 'settings.xml', budget), read);
  const names = Object.fromEntries(kids(find(body, 'table:named-expressions'), 'table:named-range').flatMap((one) => {
    const range = odfRange(one.attribs['table:cell-range-address']);
    return range === undefined || one.attribs['table:name'] === undefined ? [] : [[one.attribs['table:name'], range]];
  }));
  report.add('kept', 'sheet', { count: read.length });
  report.add('kept', 'name', { count: Object.keys(names).length });
  report.add('dropped', 'macro', { count: Number(Object.keys(parts).some((path) => path.startsWith('Basic/') || path.startsWith('Scripts/'))), how: 'never run' });
  const book = { sheets: read, ...(Object.keys(names).length === 0 ? {} : { names }) };
  return withCharts(settle(book, kept, report), charts, report);
}

/** The rows and columns kept in view, which are in the file's settings by sheet. */
function frozenPanes(settings: ParentNode | undefined, sheets: readonly SheetData[]): void {
  for (const entry of walk(settings)) {
    const sheet = entry.name === 'config:config-item-map-entry' ? sheets.find((one) => one.name === entry.attribs['config:name']) : undefined;
    if (sheet === undefined) { continue; }
    const items = new Map(kids(entry, 'config:config-item').map((item) => [item.attribs['config:name'], Number(textContent(item))]));
    // mode 2 is frozen, 1 only split
    const kept = (side: string, most: number) => items.get(`${side}SplitMode`) === 2 ? Math.min(most, Math.max(0, Math.floor(items.get(`${side}SplitPosition`) ?? 0))) : 0;
    const [rows, cols] = [kept('Vertical', 100), kept('Horizontal', 50)];
    if (rows > 0 || cols > 0) { sheet.frozen = { ...(rows > 0 ? { rows } : {}), ...(cols > 0 ? { cols } : {}) }; }
  }
}

/**
 * Formulas our engine gives an error for, where the file has a value: the value instead. They are worked out here even
 * when the file has no values, so that one made to take all the memory does so in the process it is read in.
 */
function settle(book: Workbook, kept: ReadonlyArray<readonly Kept[]>, report: ReportBuilder): Workbook {
  const evaluated = evaluate(book);
  const results: Result[] = [];
  book.sheets.forEach((sheet, index) => {
    const at = (key: string) => evaluated.sheets[index]?.cells.get(key);
    const unread: Kept[] = [];
    for (const one of kept[index] ?? []) {
      const made = at(one.key);
      if (made?.error !== undefined) { unread.push(one); } else { results.push({ where: `${sheet.name}!${one.key}`, held: one.value, made: made?.value }); }
    }
    for (const { key, value } of unread) { sheet.cells[key] = value; }
    report.add('kept', 'formula', { count: (kept[index]?.length ?? 0) - unread.length });
    report.add('approximated', 'formula', { count: unread.length, how: 'kept as its last value, which ours can\'t work out', where: unread.slice(0, 5).map(({ key }) => `${sheet.name}!${key}`) });
  });
  reportResults(report, results);
  return book;
}

/** A sheet's name without what ours may not have. */
function sheetName(name: string, index: number): string {
  const plain = name.replace(/[\\/?*[\]:]/g, ' ').replace(/^'+|'+$/g, '').trim().slice(0, 31);
  return plain === '' ? `Sheet${String(index + 1)}` : plain;
}

/** An OpenFormula as our spelling (`of:=SUM([.B2:.B5];1)` → `=SUM(B2:B5,1)`), or undefined when it points outside the file. */
export function odfFormula(text: string): string | undefined {
  const body = /^(?:[a-z]+:)?=([\s\S]*)$/i.exec(text.trim())?.[1];
  if (body === undefined) { return undefined; }
  let out = '';
  let depth = 0;
  for (const [token] of body.matchAll(/"(?:[^"]|"")*"|\[[^\]]*\]|\$\$(?=[A-Za-z_])|[\s\S]/g)) {
    // a name of the file's own
    if (token === '$$') { continue; }
    if (token.startsWith('"')) { out += token; continue; }
    if (token.startsWith('[') && token.length > 1) {
      const range = odfRange(token.slice(1, -1));
      if (range === undefined) { return undefined; }
      out += range;
      continue;
    }
    if (token === '{') { depth += 1; } else if (token === '}') { depth -= 1; }
    out += token === ';' ? ',' : token === '|' && depth > 0 ? ';' : token;
  }
  return `=${out.replace(/\b(?:COM\.MICROSOFT|ORG\.OPENOFFICE|ORG\.LIBREOFFICE|LEGACY)\.(?=[A-Z])/g, '')}`;
}

/** The cell styles of a file, by name, as our formats. */
class Styles {
  readonly #styles = new Map<string, Element>();
  readonly #formats = new Map<string, Element>();
  readonly #made = new Map<string, CellFormat>();

  constructor(docs: ReadonlyArray<ParentNode | undefined>) {
    for (const doc of docs) {
      for (const one of walk(doc)) {
        const name = one.attribs['style:name'];
        if (name === undefined) { continue; }
        if (one.name === 'style:style' && !this.#styles.has(name)) { this.#styles.set(name, one); }
        if (one.name.startsWith('number:') && !this.#formats.has(name)) { this.#formats.set(name, one); }
      }
    }
  }

  /** A property of a style's own. */
  property(style: string | undefined, group: string, name: string): string | undefined {
    return kids(this.#styles.get(style ?? ''), group)[0]?.attribs[name];
  }

  /** Whether a style changes with its cell's value. */
  hasRules(style: string | undefined): boolean {
    return kids(this.#styles.get(style ?? ''), 'style:map').length > 0;
  }

  format(style: string | undefined): CellFormat {
    const known = this.#made.get(style ?? '');
    if (known !== undefined || style === undefined) { return known ?? {}; }
    const text = (name: string) => this.property(style, 'style:text-properties', name);
    const cell = (name: string) => this.property(style, 'style:table-cell-properties', name);
    const code = this.#code(this.#styles.get(style)?.attribs['style:data-style-name']);
    const [color, fill] = [hexColor(text('fo:color')), hexColor(cell('fo:background-color'))];
    const align = this.property(style, 'style:paragraph-properties', 'fo:text-align');
    const size = Number.parseFloat(text('fo:font-size') ?? '');
    const made: CellFormat = {
      ...(code === undefined ? {} : { format: code }), ...(text('fo:font-weight') === 'bold' ? { bold: true } : {}), ...(text('fo:font-style') === 'italic' ? { italic: true } : {}),
      ...((text('style:text-underline-style') ?? 'none') === 'none' ? {} : { underline: true }), ...((text('style:text-line-through-style') ?? 'none') === 'none' ? {} : { strike: true }), ...(size >= 6 && size <= 48 ? { size } : {}),
      ...(color === undefined || color === '#000000' ? {} : { color }), ...(fill === undefined || fill === '#ffffff' ? {} : { fill }),
      ...(align === 'center' ? { align: 'center' } : align === 'end' || align === 'right' ? { align: 'right' } : {}), ...(cell('fo:wrap-option') === 'wrap' ? { wrap: true } : {}),
    };
    this.#made.set(style, made);
    return made;
  }

  /** A number style as an Excel format code; undefined for a plain number and for text. */
  #code(name: string | undefined): string | undefined {
    const style = this.#formats.get(name ?? '');
    if (style === undefined || style.name === 'number:text-style' || style.name === 'number:boolean-style') { return undefined; }
    const own = kids(style).map(formatPart).join('').trim();
    // the style itself is for what its conditions leave: the numbers below zero, or zero
    const other = (condition: RegExp) => {
      const map = kids(style, 'style:map').find((one) => condition.test((one.attribs['style:condition'] ?? '').replace(/\s/g, '')));
      const found = this.#formats.get(map?.attribs['style:apply-style-name'] ?? '');
      return found === undefined ? undefined : kids(found).map(formatPart).join('').trim();
    };
    const [above, below] = [other(/^value\(\)>=?0(?:\.0*)?$/), other(/^value\(\)<0(?:\.0*)?$/)];
    const code = above === undefined ? own : below === undefined ? `${above};${own}` : `${above};${below};${own}`;
    return code === '' || code === 'General' || code.length > 100 ? undefined : code;
  }
}

/** One part of a number style as it stands in a format code. */
function formatPart(part: Element): string {
  const long = part.attribs['number:style'] === 'long';
  const places = num(part, 'number:decimal-places');
  const decimals = places === undefined || places <= 0 ? '' : `.${'0'.repeat(Math.min(10, places))}`;
  switch (part.name) {
    case 'number:number': {
      const grouped = part.attribs['number:grouping'] === 'true';
      if (places === undefined && !grouped) { return 'General'; }
      return `${grouped ? '#,##' : ''}${'0'.repeat(Math.min(10, Math.max(1, num(part, 'number:min-integer-digits') ?? 1)))}${decimals}`;
    }
    case 'number:scientific-number': return `0${decimals}E+00`;
    case 'number:currency-symbol': return textContent(part);
    case 'number:text': { const said = textContent(part); return /^[-$%/:.,\s()]*$/.test(said) ? said : `"${said.replace(/"/g, '')}"`; }
    case 'number:year': return long ? 'yyyy' : 'yy';
    case 'number:month': return part.attribs['number:textual'] === 'true' ? (long ? 'mmmm' : 'mmm') : long ? 'mm' : 'm';
    case 'number:day': return long ? 'dd' : 'd';
    case 'number:day-of-week': return long ? 'dddd' : 'ddd';
    case 'number:hours': return long ? 'hh' : 'h';
    case 'number:minutes': return long ? 'mm' : 'm';
    case 'number:seconds': return long ? 'ss' : 's';
    case 'number:am-pm': return 'AM/PM';
    case 'style:text-properties': return hexColor(part.attribs['fo:color']) === '#ff0000' ? '[Red]' : '';
    default: return '';
  }
}

/** A cell, for gathering cells into ranges. */
interface Looked {
  readonly row: number;
  readonly col: number;
  readonly format: CellFormat;
}

/** Reads one sheet. */
class SheetReader {
  readonly kept: Kept[] = [];
  readonly #sheet: SheetData;
  readonly #styles: Styles;
  readonly #validations: ReadonlyMap<string, Element>;
  readonly #room: { cells: number };
  readonly #report: ReportBuilder;
  readonly #looks: Looked[] = [];
  readonly #columns: Array<{ readonly from: number; readonly to: number; readonly style: string | undefined }> = [];
  readonly #limited = new Map<string, Looked[]>();
  readonly #merges: string[] = [];
  readonly #notes: Record<string, string> = {};
  readonly #links: Record<string, string> = {};
  #ruled = false;

  constructor(name: string, styles: Styles, validations: ReadonlyMap<string, Element>, room: { cells: number }, report: ReportBuilder) {
    this.#sheet = { name, cells: {} };
    this.#styles = styles;
    this.#validations = validations;
    this.#room = room;
    this.#report = report;
  }

  read(table: Element): SheetData {
    const { name } = this.#sheet;
    if (this.#styles.property(table.attribs['table:style-name'], 'style:table-properties', 'table:display') === 'false') { this.#report.add('approximated', 'hidden-sheet', { how: 'shown like the others', where: name }); }
    const hidden: string[] = [];
    this.#widths(table, hidden);
    let row = 1;
    for (const one of inside(table, 'table:table-row')) {
      const times = repeats(one, 'table:number-rows-repeated');
      const cells = kids(one).filter((cell) => cell.name === 'table:table-cell' || cell.name === 'table:covered-table-cell');
      // a repeated row is written out only when it says something
      if (cells.some(isFilled)) { for (let down = 0; down < times && row + down <= MAX_ROW; down += 1) { this.#row(cells, row + down); } }
      if (isHidden(one) && row + times <= MAX_ROW) { hidden.push(`${String(row)}:${String(row + times - 1)}`); }
      row += times;
      if (row > MAX_ROW) { break; }
    }
    const styles = rangesOf(this.#looks);
    if (Object.keys(styles).length > 0) { this.#sheet.styles = styles; }
    if (hidden.length > 0) { this.#sheet.hidden = hidden.slice(0, 500); }
    if (this.#merges.length > 0) { this.#sheet.merges = this.#merges.slice(0, 1_000); }
    if (Object.keys(this.#notes).length > 0) { this.#sheet.notes = this.#notes; }
    if (Object.keys(this.#links).length > 0) { this.#sheet.links = this.#links; }
    this.#rules();
    return this.#sheet;
  }

  #widths(table: Element, hidden: string[]): void {
    let from = 1;
    const widths: Record<string, number> = {};
    for (const one of inside(table, 'table:table-column')) {
      const to = Math.min(MAX_COL, from + repeats(one, 'table:number-columns-repeated') - 1);
      const width = odfPoints(this.#styles.property(one.attribs['table:style-name'], 'style:table-column-properties', 'style:column-width'));
      // the last stretch is the sheet's empty rest
      if (width !== undefined && width >= 0 && to < MAX_COL) { for (let col = from; col <= Math.min(to, MAX_WIDTHS); col += 1) { widths[colName(col)] = Math.round(Math.min(2_000, width / 0.75)); } }
      if (isHidden(one) && to < MAX_COL) { hidden.push(`${colName(from)}:${colName(to)}`); }
      this.#columns.push({ from, to, style: one.attribs['table:default-cell-style-name'] });
      from = to + 1;
      if (from > MAX_COL) { break; }
    }
    if (Object.keys(widths).length > 0) { this.#sheet.widths = widths; }
  }

  #row(cells: readonly Element[], row: number): void {
    let col = 1;
    for (const cell of cells) {
      const times = repeats(cell, 'table:number-columns-repeated');
      const from = col;
      const style = cell.attribs['table:style-name'] ?? this.#columns.find((one) => from >= one.from && from <= one.to)?.style;
      const format = this.#styles.format(style);
      // an empty cell matters for its colour alone, and not when it runs to the sheet's end
      if (isFilled(cell) || (format.fill !== undefined && times <= MAX_WIDTHS)) {
        for (let across = 0; across < times && col + across <= MAX_COL; across += 1) {
          this.#room.cells -= 1;
          if (this.#room.cells < 0) { throw new ImportRefused('too-big', 'This spreadsheet holds too many cells, so it was not read.'); }
          this.#cell(cell, { row, col: col + across }, format, style);
        }
      }
      col += times;
      if (col > MAX_COL) { break; }
    }
  }

  #cell(cell: Element, at: { row: number; col: number }, format: CellFormat, style: string | undefined): void {
    const key = a1(at);
    const where = `${this.#sheet.name}!${key}`;
    const { cells } = this.#sheet;
    const value = valueOf(cell);
    const said = cell.attribs['table:formula'];
    const formula = said === undefined ? undefined : odfFormula(said);
    if (formula !== undefined) {
      cells[key] = formula;
      if (value !== undefined) { this.kept.push({ key, value }); }
    } else {
      if (said !== undefined) { this.#report.add('approximated', 'formula', { how: 'kept as its last value, which ours can\'t work out', where }); }
      if (value !== undefined) { cells[key] = value; }
    }
    const [wide, tall] = [num(cell, 'table:number-columns-spanned') ?? 1, num(cell, 'table:number-rows-spanned') ?? 1];
    if (wide > 1 || tall > 1) { this.#merges.push(areaText({ top: at.row, left: at.col, bottom: Math.min(MAX_ROW, at.row + tall - 1), right: Math.min(MAX_COL, at.col + wide - 1) })); }
    const note = linesOf(kids(cell, 'office:annotation')[0]).slice(0, 2_000);
    if (note !== '') { this.#notes[key] = note; this.#report.add('kept', 'comment', { how: 'as notes on their cells' }); }
    const href = find(cell, 'text:a')?.attribs['xlink:href'];
    const target = href === undefined ? undefined : href.startsWith('#') ? odfRange(href.slice(1)) : href;
    const link = target === undefined || target.length > 2_000 || linkTarget(target) === undefined ? undefined : target;
    if (link !== undefined) { this.#links[key] = link; } else if (href !== undefined) { this.#report.add('dropped', 'link', { how: 'to a file or a place that is not in this one', where }); }
    // a link is drawn as one without a format of its own
    const { color: _color, underline: _underline, ...plain } = format;
    this.#looks.push({ ...at, format: link === undefined ? format : plain });
    this.#ruled ||= this.#styles.hasRules(style);
    const limit = cell.attribs['table:content-validation-name'];
    if (limit !== undefined) {
      const same = this.#limited.get(limit);
      // the format only marks the cell as one of these
      const one = { ...at, format: { bold: true } };
      if (same === undefined) { this.#limited.set(limit, [one]); } else { same.push(one); }
    }
  }

  /** What cells accept, and the rules by value that are left out. */
  #rules(): void {
    const { name } = this.#sheet;
    this.#report.add('dropped', 'rule', { count: Number(this.#ruled), how: 'colours that follow the values', where: name });
    const made = [...this.#limited].flatMap(([key, cells]): SheetValidation[] => {
      const read = validationOf(this.#validations.get(key));
      if (read === undefined) { this.#report.add('dropped', 'validation', { how: 'of a kind we have none of', where: name }); return []; }
      return Object.keys(rangesOf(cells)).map((range) => ({ range, ...read }));
    });
    this.#report.add('kept', 'validation', { count: made.length });
    if (made.length > 0) { this.#sheet.validations = made.slice(0, 200); }
  }
}

/** A sheet's rows (or columns), those in groups and headers with the rest. */
function* inside(node: Element, name: string): Generator<Element> {
  for (const one of kids(node)) {
    if (one.name === name) { yield one; } else if (/^table:table-(?:header-)?(?:rows|columns)$|^table:table-(?:row|column)-group$/.test(one.name)) { yield* inside(one, name); }
  }
}

const isFilled = (cell: Element) => cell.children.length > 0 || cell.attribs['table:formula'] !== undefined || cell.attribs['office:value-type'] !== undefined;
const isHidden = (one: Element) => (one.attribs['table:visibility'] ?? 'visible') !== 'visible';
const repeats = (one: Element, name: string) => Math.max(1, Math.floor(num(one, name) ?? 1));

/** An element's paragraphs as lines (a cell's note is not one of its own). */
function linesOf(node: Element | undefined): string {
  return kids(node, 'text:p').map((line) => textContent(line)).join('\n').trim();
}

/** What a cell holds, as typed into ours: dates and times as their numbers, words never as a formula. */
function valueOf(cell: Element): CellInput | undefined {
  const words = linesOf(cell);
  const text = (said: string) => said === '' ? undefined : /^[=']/.test(said) || (said.trim() !== '' && Number.isFinite(Number(said))) ? `'${said}` : said;
  switch (cell.attribs['office:value-type']) {
    case 'float': case 'currency': case 'percentage': return num(cell, 'office:value');
    case 'boolean': return cell.attribs['office:boolean-value'] === 'true';
    case 'date': {
      const [day = '', time] = (cell.attribs['office:date-value'] ?? '').split('T');
      const serial = dateSerial(day);
      const [hours = 0, minutes = 0, seconds = 0] = (time ?? '').split(':').map(Number);
      return serial === undefined ? text(words) : serial + (Number.isFinite(hours + minutes + seconds) ? (hours * 3_600 + minutes * 60 + seconds) / 86_400 : 0);
    }
    case 'time': {
      const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?$/.exec(cell.attribs['office:time-value'] ?? '');
      return match === null ? text(words) : (Number(match[1] ?? 0) * 3_600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0)) / 86_400;
    }
    case undefined: default: return text(cell.attribs['office:string-value'] ?? words);
  }
}

/** What a validation accepts, when it is a list or numbers between limits. */
function validationOf(element: Element | undefined): Omit<SheetValidation, 'range'> | undefined {
  const condition = element?.attribs['table:condition'] ?? '';
  const message = linesOf(kids(element, 'table:error-message')[0] ?? kids(element, 'table:help-message')[0]).slice(0, 255);
  const extra = message === '' ? {} : { message };
  const list = /cell-content-is-in-list\(([\s\S]*)\)$/.exec(condition)?.[1];
  if (list !== undefined) {
    const items = [...list.matchAll(/"((?:[^"]|"")*)"/g)].map((match) => (match[1] ?? '').replace(/""/g, '"').slice(0, 255)).filter((item) => item !== '');
    const range = items.length === 0 ? odfRange(list.replace(/^\[|\]$/g, '')) : undefined;
    return items.length > 0 ? { list: items.slice(0, 200), ...extra } : range === undefined ? undefined : { list: range.replaceAll('$', ''), ...extra };
  }
  const whole = condition.includes('cell-content-is-whole-number()');
  if (!whole && !condition.includes('cell-content-is-decimal-number()')) { return undefined; }
  const between = /cell-content-is-between\(\s*(-?[\d.]+)\s*[,;]\s*(-?[\d.]+)\s*\)/.exec(condition);
  const one = /cell-content\(\)\s*([<>])=?\s*(-?[\d.]+)\s*$/.exec(condition);
  const limits = between !== null ? { min: Number(between[1]), max: Number(between[2]) } : one === null ? undefined : one[1] === '>' ? { min: Number(one[2]) } : { max: Number(one[2]) };
  return limits === undefined ? undefined : { number: { ...limits, ...(whole ? { whole } : {}) }, ...extra };
}
