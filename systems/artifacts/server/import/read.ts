/**
 * Read a file into an import tree: what kind it is, what its own parts say about its look, and its content through the
 * parser chosen for its format. Runs in a process of its own (`offload.ts` sends it there); everything it may cost is in
 * `ImportLimits`.
 */
import { strFromU8, strToU8, type Unzipped } from 'fflate';
import type { AdapterFacts, ImportAdapter } from './adapter.ts';
import { readDocxLook, type LookFacts } from './docx-look.ts';
import { isSourcePart } from './docx-refs.ts';
import { IMPORT_LIMITS, ImportRefused, megabytes, openZip, type ImportLimits } from './limits.ts';
import { readWithOfficeParser } from './officeparser.ts';
import { isMarkup } from './ooxml.ts';
import { PictureStore } from './pictures.ts';
import { readOdtStyles } from './odt-look.ts';
import { readPptxLook } from './pptx-look.ts';
import { pageText, readableHtml } from './readable.ts';
import { ReportBuilder } from './report.ts';
import type { ImportContent, ImportFormat, ImportTree, LookHints } from './tree.ts';

/** The parser each format is read with: officeparser for all of them (for Word it keeps more than mammoth: headers, sections, merge fields, titles, charts). */
const ADAPTERS: Readonly<Record<ImportFormat, ImportAdapter>> = {
  docx: readWithOfficeParser, odt: readWithOfficeParser, rtf: readWithOfficeParser, epub: readWithOfficeParser,
  html: readWithOfficeParser, pdf: readWithOfficeParser, pptx: readWithOfficeParser, odp: readWithOfficeParser,
};

/** The formats by file extension; Office's templates, shows and macro files read as their plain kind (macros are never read). */
const BY_EXTENSION: Readonly<Record<string, ImportFormat>> = {
  docx: 'docx', docm: 'docx', dotx: 'docx', dotm: 'docx', odt: 'odt', ott: 'odt', rtf: 'rtf', epub: 'epub', html: 'html', htm: 'html', pdf: 'pdf',
  pptx: 'pptx', pptm: 'pptx', potx: 'pptx', potm: 'pptx', ppsx: 'pptx', ppsm: 'pptx', odp: 'odp', otp: 'odp',
};

export interface ReadOptions {
  /** A PDF's pages to read (`1-20,25`). */
  readonly pages?: string;
  /** A folder to keep the files the PDF reader loads in (`pdf-assets.ts`); without one it finds its own package. */
  readonly cache?: string;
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
    const inside = [...paths].some((path) => path.startsWith('word/')) ? 'docx' as const : [...paths].some((path) => path.startsWith('ppt/')) ? 'pptx' as const
      : said.includes('opendocument.text') ? 'odt' as const : said.includes('opendocument.presentation') ? 'odp' as const : said.includes('epub') ? 'epub' as const : undefined;
    if (inside !== undefined) { return inside; }
    throw new ImportRefused('unsupported', 'This file is not a document or a presentation that can be imported.');
  }
  if (isOle(bytes)) {
    if (named !== undefined) { throw new ImportRefused('password', 'This file is protected with a password: save a copy without one and import that.'); }
    throw new ImportRefused('unsupported', 'This is a file from an older version of Office: open it, save it as .docx or .pptx, and import that.');
  }
  if (named === 'html') { return named; }
  if (named !== undefined) { throw new ImportRefused('unreadable', 'This file is damaged, or is not the kind of file its name says.'); }
  throw new ImportRefused('unsupported', `A ${extension === '' ? 'file like this' : `.${extension} file`} can't be imported as a document or a deck.`);
}

/** What a file's own parts say, by format; nothing for the formats that have no look reader. */
function readLook(format: ImportFormat, parts: Unzipped, limits: ImportLimits, report: ReportBuilder): { facts: AdapterFacts; look: LookFacts; sources?: ImportTree['sources'] } | undefined {
  const budget = { elements: limits.elements };
  if (format === 'docx') {
    const found = readDocxLook(parts, budget);
    report.add('approximated', 'tracked-change', { count: found.trackedChanges, how: 'taken as accepted' });
    return { facts: found, look: found, ...(found.sources.length === 0 ? {} : { sources: found.sources }) };
  }
  if (format === 'pptx') {
    const found = readPptxLook(parts, budget);
    report.add('dropped', 'animation', { count: found.animated.length, how: 'shown as they end', where: found.animated.map((slide) => `slide ${slide}`) });
    return { facts: {}, look: found };
  }
  return undefined;
}

/** The most pages a PDF may be said to have. */
const LAST = 999_999;

/** The pages asked for (`1-20, 25-`) as the PDF reader takes them, which reads every page when it can't tell; `first` is the lowest. */
function pagesAsked(asked: string): { readonly range: string; readonly first: number } {
  const ranges = asked.split(',').map((part) => {
    const [, from, dash, to] = /^\s*(\d{1,6})\s*(?:(-)\s*(\d{1,6})?)?\s*$/.exec(part) ?? [];
    const start = Number(from ?? 0);
    const end = dash === undefined ? start : to === undefined ? LAST : Number(to);
    if (start < 1 || end < start) { throw new ImportRefused('pages', `"${asked}" doesn't name pages: write them like "1-20", "3,7,12-15" or "30-".`); }
    return { start, end };
  });
  return { range: ranges.map(({ start, end }) => (start === end ? String(start) : `${String(start)}-${String(end)}`)).join(','), first: Math.min(...ranges.map(({ start }) => start)) };
}

/** Read a file in this process (`readImport` reads it in one of its own). */
export async function readImportHere(name: string, bytes: Uint8Array, options: ReadOptions = {}): Promise<ImportTree> {
  const limits = { ...IMPORT_LIMITS, ...options.limits };
  if (bytes.length > limits.fileBytes) { throw new ImportRefused('too-big', `This file is ${megabytes(bytes.length)}; files up to ${megabytes(limits.fileBytes)} can be imported.`); }
  const format = formatOf(name, bytes, limits);
  if (options.pages !== undefined && format !== 'pdf') { throw new ImportRefused('pages', 'Only a PDF is read by pages: leave `pages` out.'); }
  const asked = options.pages === undefined ? undefined : pagesAsked(options.pages);
  const report = new ReportBuilder();
  const pictures = new PictureStore(limits, report);
  const own = isZip(bytes) && (format === 'docx' || format === 'pptx') ? readLook(format, openZip(bytes, limits, (path) => isMarkup(path) || (format === 'docx' && isSourcePart(path))), limits, report) : undefined;
  const tree = await ADAPTERS[format]({ bytes: format === 'html' ? strToU8(readableHtml(pageText(bytes), limits.elements)) : bytes, format, limits, facts: own?.facts ?? (format === 'odt' && isZip(bytes) ? { styles: readOdtStyles(openZip(bytes, limits, (path) => path === 'content.xml'), { elements: limits.elements }) } : {}), pictures, report, ...(asked === undefined ? {} : { pages: asked.range }), ...(options.cache === undefined ? {} : { cache: options.cache }) });
  if (asked !== undefined && asked.first > (tree.pages ?? LAST)) { throw new ImportRefused('pages', `This file has ${String(tree.pages)} page${tree.pages === 1 ? '' : 's'}, so there is no page ${String(asked.first)}.`); }

  const look: LookHints = { ...tree.look, ...own?.look.look, ...(tree.look.toc === true ? { toc: true } : {}), ...logoOf(bytes, own?.look, limits, pictures) };
  report.add('approximated', 'diagram', { count: own?.look.diagrams ?? 0, how: 'only their words are kept' });
  report.add('dropped', 'object', { count: own?.look.objects ?? 0 });
  report.add('kept', 'header', { count: Number(look.header !== undefined) + Number(look.footer !== undefined) });
  report.add('approximated', 'untagged', { count: Number(tree.guessed === true), how: 'told by how they look' });
  if (look.toc === true) { report.add('approximated', 'toc', { how: 'made anew from the headings' }); }
  for (const font of new Set([look.fontName, look.headingFontName])) {
    if (font !== undefined) { report.add('approximated', 'font', { how: 'the nearest of ours is used', where: font }); }
  }
  return { ...tree, ...(own?.sources === undefined ? {} : { sources: own.sources }), content: ownBackgrounds(tree.content, look), format, look, pictures: pictures.all(), report: report.done() };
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
