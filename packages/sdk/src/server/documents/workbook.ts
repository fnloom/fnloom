/**
 * Excel workbooks (.xlsx, .xlsm) to rows of text: the parts of the zip a table needs (the sheet list, the shared
 * strings, the number formats, the sheets) read with `readXml`, every cell as the workbook shows it. Formulas give the
 * value saved with them; nothing in the file is run. Everything read from the file is a value in a map or a list,
 * never an object's key, so a cell or sheet called `__proto__` is only text.
 */
import { posix } from 'node:path';
import { unzipSync } from 'fflate';
import { DocumentError, type DocumentBudget } from './limits.ts';
import { NumberFormats } from './number-formats.ts';
import { decodeText } from './text.ts';
import { attribute, readXml, type XmlHandler } from './xml.ts';

/** One sheet: its name and its rows of cells, one empty row standing for any run of them. */
export interface SheetRows {
  readonly name: string;
  readonly rows: ReadonlyArray<readonly string[]>;
}

/** Excel's own bounds. */
const MAX_COLUMNS = 16_384;
const MAX_ROWS = 1_048_576;

/** Where a workbook's main part usually is. */
const WORKBOOK = 'xl/workbook.xml';

/** A part's name as it is looked up: without a leading slash or case, as Office does. */
function keyOf(name: string): string {
  return name.replaceAll('\\', '/').replace(/^\//, '').toLowerCase();
}

/** The files of a zip `take` says yes to (it is told each one's name and unpacked size), by name. */
function unzipped(bytes: Uint8Array, take: (name: string, size: number) => boolean): Array<[string, Uint8Array]> {
  try {
    return Object.entries(unzipSync(bytes, { filter: (file) => take(file.name, file.originalSize) }));
  } catch (error) {
    if (error instanceof DocumentError) { throw error; }
    throw new DocumentError('It is damaged: its parts can\'t be unpacked.', { cause: error });
  }
}

/** The parts of a workbook's zip, unpacked only when asked for. */
class Parts {
  readonly #bytes: Uint8Array;
  readonly #budget: DocumentBudget;
  readonly #keys = new Set<string>();

  constructor(bytes: Uint8Array, budget: DocumentBudget) {
    this.#bytes = bytes;
    this.#budget = budget;
    unzipped(bytes, (name) => { this.#keys.add(keyOf(name)); return false; });
  }

  has(name: string): boolean {
    return this.#keys.has(keyOf(name));
  }

  /** The text of the named parts that exist, by `keyOf` their names. */
  read(wanted: ReadonlyArray<string | undefined>): Map<string, string> {
    const keys = new Set(wanted.flatMap((name) => (name === undefined ? [] : [keyOf(name)])));
    const files = unzipped(this.#bytes, (name, size) => {
      if (!keys.has(keyOf(name))) { return false; }
      // a file never unpacks past the size it says it has, so counting what they say is enough
      this.#budget.unpack(size);
      return true;
    });
    this.#budget.tick();
    return new Map(files.map(([name, bytes]) => [keyOf(name), decodeText(bytes)]));
  }
}

/** Text as Excel keeps it: a character XML can't hold is written `_x000D_`. */
function unescaped(text: string): string {
  return text.includes('_x') ? text.replace(/_x([0-9a-f]{4})_/gi, (_whole, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))) : text;
}

/** A handler that ignores what it isn't told to do. */
function handler(some: Partial<XmlHandler>): XmlHandler {
  return { open: () => undefined, close: () => undefined, text: () => undefined, ...some };
}

/** What a part points at. */
interface Relationship {
  /** The part's name in the zip. */
  readonly target: string;
  readonly type: string;
}

/** What a part in the folder `base` points at, by id. */
function relationships(xml: string | undefined, base: string): Map<string, Relationship> {
  const out = new Map<string, Relationship>();
  readXml(xml ?? '', handler({
    open(name, attributes) {
      const id = attribute(attributes, 'Id');
      const target = attribute(attributes, 'Target');
      if (name !== 'Relationship' || id === undefined || target === undefined || attribute(attributes, 'TargetMode') === 'External') { return; }
      out.set(id, { target: target.startsWith('/') ? target.slice(1) : posix.join(base, target), type: attribute(attributes, 'Type') ?? '' });
    },
  }));
  return out;
}

/** The workbook's sheets in order (`id`: its relationship), and whether its dates count from 1904. */
function sheetList(xml: string): { sheets: Array<{ readonly name: string; readonly id: string }>; date1904: boolean } {
  const sheets: Array<{ readonly name: string; readonly id: string }> = [];
  let date1904 = false;
  readXml(xml, handler({
    open(name, attributes) {
      if (name === 'workbookPr') { date1904 = /^(1|true|on)$/i.test(attribute(attributes, 'date1904') ?? ''); }
      if (name === 'sheet') { sheets.push({ name: unescaped(attribute(attributes, 'name') ?? `Sheet${sheets.length + 1}`), id: attribute(attributes, 'id') ?? '' }); }
    },
  }));
  return { sheets, date1904 };
}

/** The shared strings, in order (rich text's runs joined; the phonetic hints of East Asian text left out). */
function sharedStrings(xml: string | undefined): string[] {
  const out: string[] = [];
  let text = '';
  let taking = false;
  let phonetic = false;
  readXml(xml ?? '', {
    open(name) {
      if (name === 'si') { text = ''; }
      if (name === 'rPh') { phonetic = true; }
      if (name === 't') { taking = !phonetic; }
    },
    close(name) {
      if (name === 'si') { out.push(unescaped(text)); }
      if (name === 'rPh') { phonetic = false; }
      if (name === 't') { taking = false; }
    },
    text(value) { if (taking) { text += value; } },
  });
  return out;
}

/** The workbook's number formats: its own patterns, and the format of each cell style. */
function numberFormats(xml: string | undefined, date1904: boolean): NumberFormats {
  const custom = new Map<number, string>();
  const styles: number[] = [];
  let inCells = false;
  readXml(xml ?? '', handler({
    open(name, attributes) {
      if (name === 'cellXfs') { inCells = true; }
      if (name === 'xf' && inCells) { styles.push(Number(attribute(attributes, 'numFmtId') ?? 0)); }
      if (name === 'numFmt') { custom.set(Number(attribute(attributes, 'numFmtId')), attribute(attributes, 'formatCode') ?? 'General'); }
    },
    close(name) { if (name === 'cellXfs') { inCells = false; } },
  }));
  return new NumberFormats(custom, styles, date1904);
}

/** A cell reference (`AB12`) as its 0-based row and column, or undefined when it isn't one within a sheet's bounds. */
export function cellAt(ref: string): { readonly row: number; readonly column: number } | undefined {
  const match = /^\$?([a-z]{1,3})\$?([0-9]{1,7})$/i.exec(ref);
  if (match === null) { return undefined; }
  let column = 0;
  for (const letter of (match[1] ?? '').toUpperCase()) { column = column * 26 + letter.charCodeAt(0) - 64; }
  const row = Number(match[2]);
  return row >= 1 && row <= MAX_ROWS && column <= MAX_COLUMNS ? { row: row - 1, column: column - 1 } : undefined;
}

/** The cells of one sheet, as they are read. */
class SheetReader implements XmlHandler {
  readonly #strings: readonly string[];
  readonly #formats: NumberFormats;
  readonly #budget: DocumentBudget;
  /** The rows with something in them, by number. */
  readonly #rows = new Map<number, string[]>();
  /** The first column the sheet uses, by its own account (`dimension`) and by its cells. */
  #first = MAX_COLUMNS;
  #row = -1;
  #column = -1;
  #type = 'n';
  #style = 0;
  #value = '';
  #taking = false;
  #phonetic = false;

  constructor(strings: readonly string[], formats: NumberFormats, budget: DocumentBudget) {
    this.#strings = strings;
    this.#formats = formats;
    this.#budget = budget;
  }

  open(name: string, attributes: string): void {
    switch (name) {
      case 'c': {
        const at = cellAt(attribute(attributes, 'r') ?? '');
        // a cell that doesn't say where it is comes after the one before it
        this.#column = at?.column ?? this.#column + 1;
        this.#row = at?.row ?? this.#row;
        this.#type = attribute(attributes, 't') ?? 'n';
        this.#style = Number(attribute(attributes, 's') ?? 0);
        this.#value = '';
        break;
      }
      case 'row': {
        const number = Number(attribute(attributes, 'r'));
        this.#row = Number.isInteger(number) && number >= 1 ? number - 1 : this.#row + 1;
        this.#column = -1;
        break;
      }
      case 'dimension': {
        const [from = ''] = (attribute(attributes, 'ref') ?? '').split(':');
        this.#first = Math.min(this.#first, cellAt(from)?.column ?? MAX_COLUMNS);
        break;
      }
      case 'v': this.#taking = this.#type !== 'inlineStr'; break;
      case 't': this.#taking = this.#type === 'inlineStr' && !this.#phonetic; break;
      case 'rPh': this.#phonetic = true; break;
    }
  }

  text(piece: string): void {
    if (this.#taking) { this.#value += piece; }
  }

  close(name: string): void {
    switch (name) {
      case 'v': case 't': this.#taking = false; break;
      case 'rPh': this.#phonetic = false; break;
      case 'c': this.#keep(); break;
    }
  }

  /** Every row with something in it, in order from the first column used, with one empty row for each gap. */
  rows(): string[][] {
    const out: string[][] = [];
    let last: number | undefined;
    for (const [row, cells] of [...this.#rows].sort(([a], [b]) => a - b)) {
      if (last !== undefined && row > last + 1) { out.push([]); }
      out.push(this.#first === 0 ? cells : cells.slice(this.#first));
      last = row;
    }
    return out;
  }

  /** The cell just read, kept in its row. */
  #keep(): void {
    const column = this.#column;
    if (this.#row < 0 || this.#row >= MAX_ROWS || column >= MAX_COLUMNS) { return; }
    const text = this.#shown();
    this.#budget.cell(text.length);
    if (text === '') { return; }
    this.#first = Math.min(this.#first, column);
    let cells = this.#rows.get(this.#row);
    if (cells === undefined) { cells = []; this.#rows.set(this.#row, cells); }
    // the empty cells before it count too: a thousand rows of one far cell are millions
    this.#budget.cells(column - cells.length);
    while (cells.length < column) { cells.push(''); }
    cells[column] = text;
  }

  /** The cell just read, as the sheet shows it. */
  #shown(): string {
    const value = this.#value;
    switch (this.#type) {
      case 's': return this.#strings[Number(value)] ?? '';
      case 'str': case 'inlineStr': return unescaped(value);
      case 'b': return value === '' ? '' : value === '1' || value === 'true' ? 'TRUE' : 'FALSE';
      // an error (`#DIV/0!`) is no value: the cell reads as empty
      case 'e': return '';
      case 'd': return value === '' ? '' : this.#formats.date(value, this.#style);
      default: {
        if (value.trim() === '') { return ''; }
        const number = Number(value);
        return Number.isFinite(number) ? this.#formats.number(number, this.#style) : unescaped(value);
      }
    }
  }
}

/** Why a zip isn't a workbook this reads, by what is in it. */
function notAWorkbook(parts: Parts): DocumentError {
  if (parts.has('xl/workbook.bin')) { return new DocumentError('Binary Excel workbooks (.xlsb) can\'t be read: open it in Excel and save it as .xlsx.'); }
  if (parts.has('content.xml') && parts.has('mimetype')) { return new DocumentError('OpenDocument spreadsheets (.ods) can\'t be read: save it as .xlsx or CSV.'); }
  return new DocumentError('It isn\'t an Excel workbook: there are no sheets in it.');
}

/** Read an .xlsx or .xlsm workbook: every sheet in order, with every cell as text. */
export function readWorkbook(bytes: Uint8Array, budget: DocumentBudget): SheetRows[] {
  const parts = new Parts(bytes, budget);
  const root = relationships(parts.read(['_rels/.rels']).get('_rels/.rels'), '');
  const main = [...root.values()].find(({ type, target }) => type.endsWith('/officeDocument') && target.endsWith('.xml') && parts.has(target))?.target ?? WORKBOOK;
  const folder = posix.dirname(main);
  const relations = posix.join(folder, '_rels', `${posix.basename(main)}.rels`);
  const top = parts.read([main, relations]);
  const { sheets, date1904 } = sheetList(top.get(keyOf(main)) ?? '');
  if (sheets.length === 0) { throw notAWorkbook(parts); }

  const targets = relationships(top.get(keyOf(relations)), folder);
  const ofType = (type: string): string | undefined => [...targets.values()].find((each) => each.type.endsWith(`/${type}`))?.target;
  // the part with a sheet's cells (a chart sheet has none)
  const cellsOf = (id: string): string | undefined => {
    const found = targets.get(id);
    return found?.type.endsWith('/worksheet') === true ? found.target : undefined;
  };
  const texts = parts.read([ofType('sharedStrings'), ofType('styles'), ...sheets.map(({ id }) => cellsOf(id))]);
  const textOf = (name: string | undefined): string | undefined => (name === undefined ? undefined : texts.get(keyOf(name)));

  const strings = sharedStrings(textOf(ofType('sharedStrings')));
  const formats = numberFormats(textOf(ofType('styles')), date1904);
  return sheets.map(({ name, id }) => {
    budget.tick();
    const reader = new SheetReader(strings, formats, budget);
    readXml(textOf(cellsOf(id)) ?? '', reader);
    return { name, rows: reader.rows() };
  });
}
