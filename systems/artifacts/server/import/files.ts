/**
 * How a file becomes an artifact's source: which files are read into an import tree (the rest are text, workbooks, or
 * read through the hub's Markdown form), a tree written as a document with its pictures kept first, and Markdown
 * written in another tool's spellings put in ours.
 */
import { misspelledKeys, setYaml } from '../markdown/front.ts';
import { parseDoc, readSpellings } from '../markdown/parse.ts';
import { documentWriter } from './document.ts';
import { lookParts, lookTemplate } from '../look.ts';
import { IMPORT_LIMITS, ImportRefused, megabytes } from './limits.ts';
import { reportLines, ReportBuilder, type CommentsMode, type ImportReport, type Outcome, type Thing } from './report.ts';
import { writeWithSlots } from './slots.ts';
import type { ImportTree, Picture } from './tree.ts';
import type { TreeOf, WrittenImport } from './writer.ts';

/** The report `artifacts/import` answers with. */
export type ImportAnswer = Record<Exclude<Outcome, 'unsure'>, string[]> & { unsure?: string[]; pictures: number };

/** The extensions read into a tree for a document, and those only refused with a plain reason (an old Word file that is RTF inside still reads). */
const TREE_FILES: ReadonlySet<string> = new Set(['docx', 'docm', 'dotx', 'dotm', 'odt', 'ott', 'rtf', 'epub', 'html', 'htm', 'pdf', 'doc', 'dot', 'wps', 'pages']);
/** What a file is by its type, when its name doesn't say. */
const BY_MIME: ReadonlyArray<readonly [RegExp, string]> = [
  [/^application\/vnd\.openxmlformats-officedocument\.wordprocessingml\./, 'docx'], [/^application\/vnd\.ms-word\.(?:document|template)\.macro/, 'docx'],
  [/^application\/vnd\.oasis\.opendocument\.text/, 'odt'], [/^(?:application|text)\/rtf$/, 'rtf'], [/^application\/epub\+zip$/, 'epub'], [/^(?:text\/html|application\/xhtml\+xml)$/, 'html'], [/^application\/pdf$/, 'pdf'], [/^application\/msword$/, 'doc'],
];

/** The name a file is read into a tree by (its extension says what it is), or undefined when it isn't read into one. */
export function treeFile(name: string, mime: string): string | undefined {
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';
  if (TREE_FILES.has(extension)) { return name; }
  const type = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  const found = BY_MIME.find(([pattern]) => pattern.test(type))?.[1];
  return found === undefined ? undefined : `${name}.${found}`;
}

/** Refuse a file by its size before its bytes are asked for. */
export function checkSize(size: number | undefined): void {
  if (size !== undefined && size > IMPORT_LIMITS.fileBytes) { throw new ImportRefused('too-big', `This file is ${megabytes(size)}; files up to ${megabytes(IMPORT_LIMITS.fileBytes)} can be imported.`); }
}

/** A tree that is a document, else why not. */
export function documentTree(tree: ImportTree): TreeOf<'document'> {
  if (tree.content.kind !== 'document') { throw new ImportRefused('unsupported', 'This file is a presentation inside, not a document.'); }
  return { ...tree, content: tree.content };
}

/** A tree written before its pictures are kept: where each will stand is left out, and `pictures` are the ones it shows. */
export function writeWithoutPictures(tree: TreeOf<'document'>, comments: CommentsMode): WrittenImport & { readonly pictures: readonly Picture[] } {
  const shown = new Set<string>();
  const written = documentWriter.write(tree, { comments, pictureUri: (id) => { shown.add(id); return undefined; } });
  return { ...written, pictures: tree.pictures.filter((picture) => shown.has(picture.id)) };
}

/** What a file kept only for its look has to say of what was read: the rest was never to be kept. */
const OF_LOOK: ReadonlySet<Thing> = new Set(['font', 'logo', 'page-size', 'style']);
const PLACE = 'hub://resources/kept/';

/**
 * A tree written as a template: whole, with its merge fields and `{{…}}` as slots, or only its look. `pictures` are
 * the ones it shows, and `write` writes it once they are kept.
 */
export function templateWriter(tree: TreeOf<'document'>, whole: boolean, comments: CommentsMode): { readonly pictures: readonly Picture[]; write(pictureUri: (id: string) => string | undefined): WrittenImport } {
  const write = (pictureUri: (id: string) => string | undefined): WrittenImport => {
    const written = writeWithSlots(tree, { comments: whole ? comments : 'drop', pictureUri }, (one, options) => documentWriter.write(one, options));
    if (whole) { return written; }
    const source = lookTemplate('document', written.source);
    const parts = lookParts('document', source);
    const report = new ReportBuilder({ items: written.report.items.filter((item) => OF_LOOK.has(item.thing)) });
    report.add('kept', 'look-part', { count: parts.length, where: parts });
    if (parts.length === 0) { report.add('approximated', 'look-part', { how: 'the file has Office\'s usual look, so ours shows' }); }
    return { ...written, source, report: report.done() };
  };
  const { source } = write((id) => `${PLACE}${id}`);
  return { pictures: tree.pictures.filter((picture) => source.includes(`${PLACE}${picture.id}`)), write };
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
