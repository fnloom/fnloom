/**
 * `@fnloom/sdk/server/documents`: the `@aeye/resources` registry files are read with here, with its own converters for
 * workbooks and pdfs. The library reads those with `xlsx` (its last npm release has known holes: CVE-2023-30533,
 * CVE-2024-22363) and `pdf-parse` (a pdf.js from 2018), so neither is installed. These take their place under the same
 * ids and give the same versions: a table per block of rows of each sheet, and a pdf's text page by page.
 *
 * Word documents are read by the library's converter, once their parts are counted (`docx.ts`).
 *
 * They read untrusted files, so each document has a budget (`DOCUMENT_LIMITS`): what it unpacks to, its cells, pages
 * and text, and its time. One that can't be read is a `DocumentError` saying why and what to do. Give the registry
 * `apart` (a `FileProcess` on your own entry) and packed files are read outside your process (`apart.ts`).
 */
import {
  descendants, detectDelimiter, parseDelimited, parseHtml, sniffText, tablesFromRows, textContent,
  type HtmlElement, type ResourceConverter, type ResourceInput, type ResourceRegistry,
} from '@aeye/resources';
import { createDefaultResourceRegistry } from '@aeye/resources/default';
import type { FileJobs } from '../file-process/index.ts';
import { readingApart } from './apart.ts';
import { checkedDocx } from './docx.ts';
import { DOCUMENT_LIMITS, DocumentBudget, DocumentError, type DocumentLimits } from './limits.ts';
import { readPdf } from './pdf.ts';
import { decodeText, isBinary } from './text.ts';
import { readWorkbook, type SheetRows } from './workbook.ts';

export { readsApart, serveDocumentJob } from './apart.ts';
export { DOCUMENT_LIMITS, DocumentError, type DocumentLimits } from './limits.ts';

/** The ids of the library's converters these replace; what those made before is still current. */
const WORKBOOK_TABLES = 'workbook-tables';
const PDF_PAGES = 'pdf-pages';

/** How a zip starts (an .xlsx is one). */
const ZIP = [0x50, 0x4b];
/** How an OLE file starts: a workbook of Excel 97-2003, or a newer one with a password. */
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
/** The stream an OLE file keeps a workbook with a password in. */
const ENCRYPTED = Buffer.from('EncryptedPackage', 'utf16le');

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  return signature.every((byte, i) => bytes[i] === byte);
}

/** All of an input's bytes. */
async function bytesOf(input: ResourceInput): Promise<Uint8Array> {
  if (input instanceof Uint8Array) { return input; }
  if (input instanceof ArrayBuffer) { return new Uint8Array(input); }
  if (typeof input === 'string' || input instanceof URL) { return new TextEncoder().encode(String(input)); }
  const chunks: Uint8Array[] = [];
  // a Node stream's chunks are untyped
  const pieces: AsyncIterable<unknown> | Iterable<unknown> = typeof input === 'function' ? input() : input;
  for await (const piece of pieces) { chunks.push(piece instanceof Uint8Array ? piece : new TextEncoder().encode(String(piece))); }
  return Buffer.concat(chunks);
}

/** The rows of an html table. */
function tableRows(table: HtmlElement, budget: DocumentBudget): string[][] {
  return [...descendants(table)].filter((element) => element.name === 'tr').map((row) => row.children.flatMap((cell) => {
    if (cell.kind !== 'element' || (cell.name !== 'td' && cell.name !== 'th')) { return []; }
    const text = textContent(cell).replace(/\s+/g, ' ').trim();
    budget.cell(text.length);
    return [text];
  }));
}

/** The sheets of text named or served as a workbook, as many programs export: an html page's tables, or CSV. */
function sheetsOfText(text: string, budget: DocumentBudget): SheetRows[] {
  budget.text(text.length);
  const type = /^\s*<table[\s>]/i.test(text.slice(0, 1_024)) ? 'html' : sniffText(text)?.type;
  if (type === 'xml') { throw new DocumentError('Excel 2003 XML spreadsheets can\'t be read: open it in Excel and save it as .xlsx.'); }
  if (type !== 'html') { return [{ name: 'Sheet1', rows: parseDelimited(text, detectDelimiter(text)) }]; }
  return [...descendants(parseHtml(text))].filter((element) => element.name === 'table').map((table, i) => ({ name: `Sheet${i + 1}`, rows: tableRows(table, budget) }));
}

/** The sheets of a file said to be a workbook, by what it really is. */
function sheetsOf(bytes: Uint8Array, budget: DocumentBudget): SheetRows[] {
  if (startsWith(bytes, ZIP)) { return readWorkbook(bytes, budget); }
  if (startsWith(bytes, OLE)) {
    throw new DocumentError(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).includes(ENCRYPTED)
      ? 'It is protected with a password: save a copy without one.'
      : 'Excel 97-2003 workbooks (.xls) can\'t be read: open it in Excel or another spreadsheet program and save it as .xlsx or CSV.');
  }
  if (isBinary(bytes)) { throw new DocumentError('It isn\'t an Excel workbook.'); }
  return sheetsOfText(decodeText(bytes), budget);
}

/** Workbooks to tables, sheet by sheet, each cell as the workbook shows it. Blank rows separate the tables of a sheet. */
export function workbookConverter(limits: DocumentLimits = DOCUMENT_LIMITS): ResourceConverter {
  return {
    id: WORKBOOK_TABLES,
    supportedTypes: ['excel'],
    convert: async (source, { options }) => {
      const sheets = sheetsOf(await bytesOf(source.input), new DocumentBudget(limits, options.signal));
      return {
        kind: 'table', converter: WORKBOOK_TABLES, from: 'excel',
        tables: sheets.flatMap(({ name, rows }, index) => tablesFromRows(rows, { name, index })),
        metadata: { sheets: sheets.map(({ name }) => name) },
      };
    },
  };
}

/** Pdfs to text page by page, with the title the pdf gives itself. */
export function pdfConverter(limits: DocumentLimits = DOCUMENT_LIMITS): ResourceConverter {
  return {
    id: PDF_PAGES,
    supportedTypes: ['pdf'],
    convert: async (source, { options }) => {
      const { pages, title } = await readPdf(await bytesOf(source.input), new DocumentBudget(limits, options.signal));
      return { kind: 'pages', converter: PDF_PAGES, from: 'pdf', pages: [...pages], ...(title === undefined ? {} : { title }), metadata: { pageCount: pages.length } };
    },
  };
}

/** The library's converter of Word documents, given only what is within the limits. */
function docxConverter(converter: ResourceConverter, limits: DocumentLimits): ResourceConverter {
  return {
    ...converter,
    convert: async (source, context) => converter.convert({ ...source, input: checkedDocx(await bytesOf(source.input), new DocumentBudget(limits, context.options.signal)) }, context),
  };
}

/**
 * The library's default registry, with workbooks and pdfs read by the converters here. `apart`: what reads packed files
 * (Word, Excel, PDF, zip) in a process of their own; without it they are read in this process.
 */
export function createDocumentRegistry(limits: DocumentLimits = DOCUMENT_LIMITS, options: { readonly apart?: FileJobs } = {}): ResourceRegistry {
  const registry = createDefaultResourceRegistry().registerConverter(workbookConverter(limits)).registerConverter(pdfConverter(limits));
  for (const converter of registry.getConverters('docx')) { registry.registerConverter(docxConverter(converter, limits)); }
  return options.apart === undefined ? registry : readingApart(registry, options.apart, bytesOf);
}
