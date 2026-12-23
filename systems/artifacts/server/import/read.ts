/**
 * Read a file into an import tree: what kind it is, what its own parts say about its look, and its content through the
 * parser chosen for its format. Runs in the import worker (`offload.ts` sends it there); everything it may cost is in
 * `ImportLimits`.
 */
import { strFromU8, strToU8, type Unzipped } from 'fflate';
import type { AdapterFacts, ImportAdapter } from './adapter.ts';
import { readDocxLook, type LookFacts } from './docx-look.ts';
import { IMPORT_LIMITS, ImportRefused, megabytes, openZip, type ImportLimits } from './limits.ts';
import { readWithOfficeParser } from './officeparser.ts';
import { isMarkup } from './ooxml.ts';
import { PictureStore } from './pictures.ts';
import { readOdtStyles } from './odt-look.ts';
import { readOdpFacts } from './odp-look.ts';
import { readPptxLook, type PptxFacts } from './pptx-look.ts';
import { pageText, readableHtml } from './readable.ts';
import { ReportBuilder } from './report.ts';
import type { ImportContent, ImportFormat, ImportTree, LookHints } from './tree.ts';

/** The parser each format is read with: officeparser for all but spreadsheets, which our own engine reads (for Word it keeps more than mammoth: headers, sections, merge fields, titles, charts). */
const ADAPTERS: Readonly<Record<Exclude<ImportFormat, 'xlsx' | 'ods'>, ImportAdapter>> = {
  docx: readWithOfficeParser, odt: readWithOfficeParser, rtf: readWithOfficeParser, epub: readWithOfficeParser,
  html: readWithOfficeParser, pdf: readWithOfficeParser, pptx: readWithOfficeParser, odp: readWithOfficeParser,
};

/** The formats by file extension; Office's templates, shows and macro files read as their plain kind (macros are never read). */
const BY_EXTENSION: Readonly<Record<string, ImportFormat>> = {
  docx: 'docx', docm: 'docx', dotx: 'docx', dotm: 'docx', odt: 'odt', ott: 'odt', rtf: 'rtf', epub: 'epub', html: 'html', htm: 'html', pdf: 'pdf',
  pptx: 'pptx', pptm: 'pptx', potx: 'pptx', potm: 'pptx', ppsx: 'pptx', ppsm: 'pptx', odp: 'odp', otp: 'odp',
  xlsx: 'xlsx', xlsm: 'xlsx', xltx: 'xlsx', xltm: 'xlsx', ods: 'ods', ots: 'ods',
};

export interface ReadOptions {
  /** A PDF's pages to read (`1-20,25`). */
  readonly pages?: string;
  readonly limits?: Partial<ImportLimits>;
}

/** Whether bytes start with these. */
function starts(bytes: Uint8Array, signature: readonly number[]): boolean {
  return signature.every((byte, i) => bytes[i] === byte);
}
const isZip = (bytes: Uint8Array) => starts(bytes, [0x50, 0x4b, 0x03, 0x04]);
/** Microsoft's older container: the old formats, and any new one with a password. */
const isOle = (bytes: Uint8Array) => starts(bytes, [0xd0, 0xcf, 0x11, 0xe0]);

/** What a file is, by what is in it; its name settles what the bytes can't (and which old format it is). */
export function formatOf(name: string, bytes: Uint8Array, limits: ImportLimits = IMPORT_LIMITS): ImportFormat {
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';
  const named = BY_EXTENSION[extension];
  if (starts(bytes, [0x25, 0x50, 0x44, 0x46])) { return 'pdf'; }
  if (starts(bytes, [0x7b, 0x5c, 0x72, 0x74, 0x66])) { return 'rtf'; }
  if (isZip(bytes)) {
    const paths = new Set<string>();
    const parts = openZip(bytes, limits, (path) => { paths.add(path); return path === 'mimetype'; });
    const said = strFromU8(parts['mimetype'] ?? new Uint8Array());
    const inside = [...paths].some((path) => path.startsWith('word/')) ? 'docx' as const : [...paths].some((path) => path.startsWith('ppt/')) ? 'pptx' as const : paths.has('xl/workbook.xml') ? 'xlsx' as const
      : said.includes('opendocument.text') ? 'odt' as const : said.includes('opendocument.presentation') ? 'odp' as const : said.includes('opendocument.spreadsheet') ? 'ods' as const : said.includes('epub') ? 'epub' as const : undefined;
    if (inside !== undefined) { return inside; }
    if (paths.has('xl/workbook.bin')) { throw new ImportRefused('unsupported', 'This is a binary Excel file (.xlsb): open it, save it as .xlsx, and import that.'); }
    throw new ImportRefused('unsupported', 'This file is not a document, a presentation or a spreadsheet that can be imported.');
  }
  if (isOle(bytes)) {
    if (named !== undefined) { throw new ImportRefused('password', 'This file is protected with a password: save a copy without one and import that.'); }
    throw new ImportRefused('unsupported', `This is a file from an older version of Office: open it, save it as ${/^xl/.test(extension) ? '.xlsx' : /^p[po]/.test(extension) ? '.pptx' : '.docx, .pptx or .xlsx'}, and import that.`);
  }
  if (named === 'html') { return named; }
  if (named !== undefined) { throw new ImportRefused('unreadable', 'This file is damaged, or is not the kind of file its name says.'); }
  throw new ImportRefused('unsupported', `A ${extension === '' ? 'file like this' : `.${extension} file`} can't be imported as a document, a deck or a sheet.`);
}

/** What a file's own parts say, by format; nothing for the formats that have no look reader. */
function readLook(format: ImportFormat, parts: Unzipped, limits: ImportLimits, report: ReportBuilder): { facts: AdapterFacts; look: LookFacts; backdrops?: PptxFacts['backdrops'] } | undefined {
  const budget = { elements: limits.elements };
  if (format === 'docx') {
    const found = readDocxLook(parts, budget);
    report.add('approximated', 'tracked-change', { count: found.trackedChanges, how: 'taken as accepted' });
    return { facts: found, look: found };
  }
  if (format === 'pptx') {
    const found = readPptxLook(parts, budget);
    report.add('dropped', 'animation', { count: found.animated.length, how: 'shown as they end', where: found.animated.map((slide) => `slide ${slide}`) });
    report.add('dropped', 'chart', { count: found.newCharts, how: 'of a kind we have none of' });
    report.add('dropped', 'slide-section', { count: found.groups.length, how: 'the slides are kept in their order', where: found.groups });
    reportBackground(found.flattened, report);
    return { facts: { slides: found.slides, charts: found.charts }, look: found, backdrops: found.backdrops };
  }
  if (format === 'odp') {
    const found = readOdpFacts(parts, budget);
    reportBackground(found.flattened, report);
    return { facts: found.facts, look: { look: {}, diagrams: 0, objects: 0, ...(found.logo === undefined ? {} : { logo: found.logo }) } };
  }
  return undefined;
}

/** Say that a deck's background is one colour where the file's was more. */
function reportBackground(flattened: PptxFacts['flattened'], report: ReportBuilder): void {
  if (flattened !== undefined) { report.add('approximated', 'background', { how: `one colour in place of its ${flattened}` }); }
}

/** Read a file on this thread (see `readImport` for the worker). */
export async function readImportHere(name: string, bytes: Uint8Array, options: ReadOptions = {}): Promise<ImportTree> {
  const limits = { ...IMPORT_LIMITS, ...options.limits };
  if (bytes.length > limits.fileBytes) { throw new ImportRefused('too-big', `This file is ${megabytes(bytes.length)}; files up to ${megabytes(limits.fileBytes)} can be imported.`); }
  const format = formatOf(name, bytes, limits);
  const report = new ReportBuilder();
  if (format === 'xlsx' || format === 'ods') {
    const book = format === 'xlsx' ? (await import('./xlsx.ts')).readXlsx(bytes, limits, report) : (await import('./ods.ts')).readOds(bytes, limits, report);
    return { format, content: { kind: 'sheet', book }, notes: [], comments: [], pictures: [], look: {}, report: report.done() };
  }
  const pictures = new PictureStore(limits, report);
  const own = isZip(bytes) && (format === 'docx' || format === 'pptx' || format === 'odp') ? readLook(format, openZip(bytes, limits, isMarkup), limits, report) : undefined;
  const tree = await ADAPTERS[format]({ bytes: format === 'html' ? strToU8(readableHtml(pageText(bytes), limits.elements)) : bytes, format, limits, facts: own?.facts ?? (format === 'odt' && isZip(bytes) ? { styles: readOdtStyles(openZip(bytes, limits, (path) => path === 'content.xml'), { elements: limits.elements }) } : {}), pictures, report, ...(options.pages === undefined ? {} : { pages: options.pages }) });

  const look: LookHints = { ...tree.look, ...own?.look.look, ...(tree.look.toc === true ? { toc: true } : {}), ...logoOf(bytes, own?.look, limits, pictures) };
  report.add('approximated', 'diagram', { count: own?.look.diagrams ?? 0, how: 'only their words are kept' });
  report.add('dropped', 'object', { count: own?.look.objects ?? 0 });
  report.add('kept', 'header', { count: Number(look.header !== undefined) + Number(look.footer !== undefined) });
  if (look.toc === true) { report.add('approximated', 'toc', { how: 'made anew from the headings' }); }
  for (const font of new Set([look.fontName, look.headingFontName])) {
    if (font !== undefined) { report.add('approximated', 'font', { how: 'the nearest of ours is used', where: font }); }
  }
  report.add('dropped', 'page', { count: tree.scanned?.length ?? 0, how: 'pictures with no text', where: tree.scanned?.map((page) => `page ${page}`) });
  return { ...tree, content: ownBackgrounds(withBackdrops(tree.content, own?.backdrops ?? [], bytes, limits, pictures), look), format, look, pictures: pictures.all(), report: report.done() };
}

/** A deck's slides with the pictures behind them kept. */
function withBackdrops(content: ImportContent, paths: ReadonlyArray<string | undefined>, bytes: Uint8Array, limits: ImportLimits, pictures: PictureStore): ImportContent {
  const wanted = new Set(paths.filter((path) => path !== undefined));
  if (content.kind !== 'deck' || wanted.size === 0) { return content; }
  const files = openZip(bytes, limits, (path) => wanted.has(path));
  return { kind: 'deck', slides: content.slides.map((slide) => {
    const file = files[paths[slide.number - 1] ?? ''];
    const backdrop = file === undefined ? undefined : pictures.add(file, `slide ${String(slide.number)}`);
    return backdrop === undefined ? slide : { ...slide, backdrop };
  }) };
}

/** A deck's slides without the backgrounds that are only the deck's. */
function ownBackgrounds(content: ImportContent, look: LookHints): ImportContent {
  if (content.kind !== 'deck' || look.background?.kind !== 'solid') { return content; }
  const shared = look.background.color;
  return { kind: 'deck', slides: content.slides.map((slide) => { const { background, ...rest } = slide; return background === shared ? rest : slide; }) };
}

/** The logo kept with the other pictures. */
function logoOf(bytes: Uint8Array, own: LookFacts | undefined, limits: ImportLimits, pictures: PictureStore): Pick<LookHints, 'logo'> {
  const { logo } = own ?? {};
  const file = logo === undefined ? undefined : openZip(bytes, limits, (path) => path === logo.path)[logo.path];
  const picture = file === undefined ? undefined : pictures.add(file, 'the logo');
  return logo === undefined || picture === undefined ? {} : { logo: { picture, corner: logo.corner } };
}
