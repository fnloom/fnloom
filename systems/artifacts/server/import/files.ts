/**
 * How a file becomes an artifact's source: which files are read into an import tree (the rest are text, workbooks, or
 * read through the hub's Markdown form), a tree written as a document with its pictures kept first, and Markdown
 * written in another tool's spellings put in ours.
 */
import type { Workbook } from '../../shared/sheet.ts';
import { misspelledKeys, setYaml } from '../markdown/front.ts';
import { parseDoc, readSpellings } from '../markdown/parse.ts';
import { lookParts, lookTemplate, type LookKind } from '../look.ts';
import { chartWorkbook } from './chart-sheet.ts';
import { IMPORT_LIMITS, ImportRefused, megabytes } from './limits.ts';
import { reportLines, ReportBuilder, type CommentsMode, type ImportReport, type Outcome, type Thing } from './report.ts';
import { writeWithSlots } from './slots.ts';
import type { ChartBlock, ImportContent, ImportTree, Picture } from './tree.ts';
import type { TreeOf, TreeWriter, WriteOptions, WrittenImport } from './writer.ts';

/** The report `artifacts/import` answers with. */
export type ImportAnswer = Record<Exclude<Outcome, 'unsure'>, string[]> & { unsure?: string[]; pictures: number };

/** The extensions read into a tree for a document, and those only refused with a plain reason (an old Word file that is RTF inside still reads). */
const TREE_FILES: ReadonlySet<string> = new Set(['docx', 'docm', 'dotx', 'dotm', 'odt', 'ott', 'rtf', 'epub', 'html', 'htm', 'pdf', 'doc', 'dot', 'wps', 'pages']);
/** The extensions read into a tree for a deck; the old ones only to say why not. */
const DECK_FILES: ReadonlySet<string> = new Set(['pptx', 'pptm', 'potx', 'potm', 'ppsx', 'ppsm', 'odp', 'otp', 'ppt', 'pot', 'pps', 'key']);
/** The extensions read as a workbook; the old ones only to say why not. */
const SHEET_FILES: ReadonlySet<string> = new Set(['xlsx', 'xlsm', 'xltx', 'xltm', 'ods', 'ots', 'xls', 'xlt', 'xlsb', 'numbers']);
/** What a file is by its type, when its name doesn't say. */
const BY_MIME: ReadonlyArray<readonly [RegExp, string]> = [
  [/^application\/vnd\.openxmlformats-officedocument\.wordprocessingml\./, 'docx'], [/^application\/vnd\.ms-word\.(?:document|template)\.macro/, 'docx'],
  [/^application\/vnd\.oasis\.opendocument\.text/, 'odt'], [/^(?:application|text)\/rtf$/, 'rtf'], [/^application\/epub\+zip$/, 'epub'], [/^(?:text\/html|application\/xhtml\+xml)$/, 'html'], [/^application\/pdf$/, 'pdf'], [/^application\/msword$/, 'doc'],
  [/^application\/vnd\.openxmlformats-officedocument\.presentationml\./, 'pptx'], [/^application\/vnd\.ms-powerpoint\..*macro/i, 'pptx'], [/^application\/vnd\.oasis\.opendocument\.presentation/, 'odp'], [/^application\/vnd\.ms-powerpoint$/, 'ppt'],
  [/^application\/vnd\.openxmlformats-officedocument\.spreadsheetml\./, 'xlsx'], [/^application\/vnd\.ms-excel\..*macro/i, 'xlsx'], [/^application\/vnd\.oasis\.opendocument\.spreadsheet/, 'ods'], [/^application\/vnd\.ms-excel$/, 'xls'],
];

/** The name a file is read into a tree by (its extension says what it is) and what that tree is of, or undefined when it isn't read into one. */
export function treeFile(name: string, mime: string): { readonly name: string; readonly kind: ImportContent['kind'] } | undefined {
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';
  const kindOf = (ending: string) => DECK_FILES.has(ending) ? 'deck' as const : SHEET_FILES.has(ending) ? 'sheet' as const : 'document' as const;
  if (TREE_FILES.has(extension) || DECK_FILES.has(extension) || SHEET_FILES.has(extension)) { return { name, kind: kindOf(extension) }; }
  const type = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  const found = BY_MIME.find(([pattern]) => pattern.test(type))?.[1];
  return found === undefined ? undefined : { name: `${name}.${found}`, kind: kindOf(found) };
}

/** Refuse a file by its size before its bytes are asked for. */
export function checkSize(size: number | undefined): void {
  if (size !== undefined && size > IMPORT_LIMITS.fileBytes) { throw new ImportRefused('too-big', `This file is ${megabytes(size)}; files up to ${megabytes(IMPORT_LIMITS.fileBytes)} can be imported.`); }
}

/** What a tree is, to say why a file isn't what its name says. */
const CALLED: Readonly<Record<ImportContent['kind'], string>> = { document: 'a document', deck: 'a presentation', sheet: 'a spreadsheet' };

/** A tree that is a document, else why not. */
export function documentTree(tree: ImportTree): TreeOf<'document'> {
  if (tree.content.kind !== 'document') { throw new ImportRefused('unsupported', `This file is ${CALLED[tree.content.kind]} inside, not a document.`); }
  return { ...tree, content: tree.content };
}

/** A tree that is a deck, else why not. */
export function deckTree(tree: ImportTree): TreeOf<'deck'> {
  if (tree.content.kind !== 'deck') { throw new ImportRefused('unsupported', `This file is ${CALLED[tree.content.kind]} inside, not a presentation.`); }
  return { ...tree, content: tree.content };
}

/** The workbook a tree is, else why not. */
export function treeBook(tree: ImportTree): Workbook {
  if (tree.content.kind !== 'sheet') { throw new ImportRefused('unsupported', `This file is ${CALLED[tree.content.kind]} inside, not a spreadsheet.`); }
  return tree.content.book;
}

/** The workbook of a deck's charts, and where each one's numbers are in it; undefined when no chart of it is drawn by ours. */
export function deckCharts(tree: TreeOf<'deck'>): ReturnType<typeof chartWorkbook> {
  return chartWorkbook(tree.content.slides.flatMap((slide) => slide.blocks.flatMap(({ block }) => block.kind === 'chart' && block.draw !== undefined ? [{ chart: block satisfies ChartBlock, slide: slide.number }] : [])));
}

/** A tree to be written once its pictures are kept: the ones it shows, how it reads without them, and the writing. */
export interface Planned {
  readonly pictures: readonly Picture[];
  /** Written before its pictures are kept: where each will stand is left out. */
  readonly plain: WrittenImport;
  write(pictureUri: WriteOptions['pictureUri']): WrittenImport;
}

/** What a template keeps of a file. */
export type Keeps = 'look' | 'both' | 'content';
/** What a file kept only for its look has to say of what came over changed: the rest was never to be kept. */
const OF_LOOK: ReadonlySet<Thing> = new Set(['font', 'logo', 'page-size', 'style']);
const PLACE = 'hub://resources/kept/';

/**
 * Plan how a tree is written: as an artifact, or as a template (`keeps`): whole, with its merge fields and `{{…}}` as
 * slots, or only its look.
 */
export function planned<Kind extends 'document' | 'deck'>(writer: TreeWriter<Kind>, tree: TreeOf<Kind>, options: Omit<WriteOptions, 'pictureUri'> & { readonly comments: CommentsMode }, keeps?: Keeps): Planned {
  const write = (pictureUri: WriteOptions['pictureUri']): WrittenImport => {
    if (keeps === undefined) { return writer.write(tree, { ...options, pictureUri }); }
    const written = writeWithSlots(tree, { ...options, comments: keeps === 'look' ? 'drop' : options.comments, pictureUri }, (one, how) => writer.write(one, how));
    if (keeps !== 'look') { return written; }
    const source = lookTemplate(writer.makes, written.source);
    return { ...written, source, report: lookReport(writer.makes, source, written.report) };
  };
  const { source } = write((id) => `${PLACE}${id}/`);
  return { pictures: tree.pictures.filter((picture) => source.includes(`${PLACE}${picture.id}/`)), plain: write(() => undefined), write };
}

/** What a file kept only for its look gave: the parts found, and what of them came over changed. */
export function lookReport(kind: LookKind, source: string, read: ImportReport): ImportReport {
  const parts = lookParts(kind, source);
  const report = new ReportBuilder({ items: read.items.filter((item) => OF_LOOK.has(item.thing) && (item.outcome === 'approximated' || (item.outcome === 'dropped' && item.thing === 'logo'))) });
  report.add('kept', 'look-part', { count: parts.length, where: parts });
  if (parts.length === 0) { report.add('approximated', 'look-part', { how: 'the file has Office\'s usual look, so ours shows' }); }
  return report.done();
}

/** Keep pictures a few at a time; one that can't be kept is left out (`keep` throws when the run itself is over). */
export async function keepPictures(pictures: readonly Picture[], keep: (picture: Picture) => Promise<string | undefined>): Promise<ReadonlyMap<string, string>> {
  const kept = new Map<string, string>();
  for (let from = 0; from < pictures.length; from += AT_ONCE) {
    await Promise.all(pictures.slice(from, from + AT_ONCE).map(async (picture) => { const uri = await keep(picture); if (uri !== undefined) { kept.set(picture.id, uri); } }));
  }
  return kept;
}
/** How many pictures are kept at once. */
const AT_ONCE = 4;

/** A report as the fn answers with it; `scans`: the document is nothing but scanned pages. */
export function answerOf(report: ImportReport, pictures: number, scans = false): ImportAnswer {
  const { unsure, ...lines } = reportLines(report);
  return { ...lines, ...(unsure.length === 0 ? {} : { unsure }), pictures, ...(scans ? { onlyScans: true } : {}) };
}

/** Markdown in our spellings: directives as other tools write them (`::: note`, `\newpage`) and front matter keys (`title_page`). */
export function normaliseMarkdown(text: string): { source: string; report: ImportReport } {
  const report = new ReportBuilder();
  const spelled = readSpellings(text);
  report.add('approximated', 'spelling', { count: spelled.notes.filter((note) => note.severity === 'warning').length, how: 'written as ours', where: spelled.notes.filter((note) => note.severity === 'warning').map((note) => `line ${String(note.line)}`) });
  const { source } = spelled;
  const first = parseDoc(source).tree.children[0];
  const keys = first?.type === 'yaml' ? misspelledKeys(first.value) : [];
  if (first?.type !== 'yaml' || keys.length === 0) { return { source, report: report.done() }; }
  const doc = setYamlKeys(first.value, keys);
  if (doc === undefined) { return { source, report: report.done() }; }
  report.add('approximated', 'spelling', { count: keys.length, how: 'written as ours', where: keys.map(({ written }) => written) });
  return { source: `---\n${doc}---${source.slice(first.position?.end.offset ?? 0)}`, report: report.done() };
}

/** A front matter block with its misspelled keys written as ours. */
function setYamlKeys(yaml: string, keys: ReadonlyArray<{ readonly written: string; readonly key: string }>): string | undefined {
  // only the name at the start of its line changes, so values and comments stay as they are
  const text = yaml.split('\n').map((line) => { const found = keys.find(({ written }) => line.startsWith(`${written}:`)); return found === undefined ? line : `${found.key}${line.slice(found.written.length)}`; }).join('\n');
  const set = setYaml(text, {});
  return 'problem' in set ? undefined : `${text}\n`;
}
