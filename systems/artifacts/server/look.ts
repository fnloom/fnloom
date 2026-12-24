/**
 * A look taken from one artifact and put on another of its kind (`apply_look`), and what a template that gives only its
 * look is made of. A look is what an artifact's source says beside its content: a document's or deck's front matter
 * without its title and names, a sheet's column widths, table looks and tab colours. The words, slides and cells of the
 * one it is put on stay as they are; it takes what the other has set, and what the other leaves to its theme goes back
 * to the theme here too. A header, footer or logo is only ever added or replaced, never taken away.
 */
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type { FrontKey } from '../shared/doc-look.ts';
import { readWorkbook, writeWorkbook, type SheetData, type Workbook } from '../shared/sheet.ts';
import { LOOK_PARTS, type ArtifactKind, type LookPart } from '../shared/types.ts';
import { setDeckBrand, setDeckStyle } from './deck/ops.ts';
import { setYaml } from './markdown/front.ts';
import { setDocStyle } from './markdown/style.ts';

/** A look put on a source: what changed, and what was asked for (or looked at) and left out, with why. */
export type LookResult =
  | { readonly ok: true; readonly source: string; readonly applied: LookPart[]; readonly skipped: string[] }
  | { readonly ok: false; readonly problem: string };

/** The front matter keys each part of a document's look is. `adds`: a part that is left alone where the other has none. */
const DOCUMENT_PARTS: Partial<Readonly<Record<LookPart, { readonly keys: readonly FrontKey[]; readonly adds?: true }>>> = {
  page: { keys: ['paper', 'orientation', 'margins', 'columns', 'pageBreakBefore'] },
  type: { keys: ['theme', 'font', 'headingFont', 'size', 'lineHeight', 'paragraphSpace', 'justify'] },
  colors: { keys: ['accent'] },
  logo: { keys: ['logo'], adds: true },
  header: { keys: ['header', 'headerOnFirstPage'], adds: true },
  footer: { keys: ['footer', 'numbers'], adds: true },
  numbering: { keys: ['numbered'] },
};
/** The same for a deck. */
const DECK_PARTS = {
  page: { keys: ['size'] },
  type: { keys: ['theme', 'font', 'headingFont', 'scale'] },
  colors: { keys: ['accent', 'background', 'text', 'titleColor'] },
  logo: { keys: ['logo', 'logoAt'], adds: true },
  footer: { keys: ['footer', 'numbers'], adds: true },
} as const satisfies Partial<Readonly<Record<LookPart, { readonly keys: readonly string[]; readonly adds?: true }>>>;

/** What a deck that doesn't say has: these keys have no "none". */
const DECK_UNSET = { theme: 'light', size: '16:9', numbers: true, logoAt: 'top-right' } as const;

/** The parts of a look each kind has. */
export const LOOK_OF: Readonly<Partial<Record<ArtifactKind, readonly LookPart[]>>> = {
  document: ['page', 'type', 'colors', 'logo', 'header', 'footer', 'numbering'],
  deck: ['page', 'type', 'colors', 'logo', 'footer'],
  sheet: ['widths', 'tables', 'colors'],
};

/** Why a kind has no look to take or put on, or undefined when it has one. */
export function noLook(kind: ArtifactKind): string | undefined {
  if (kind === 'page') { return 'A page\'s look is its own CSS, which fits only the elements it was written for: change its styles with artifacts/page_edit.'; }
  if (kind === 'diagram') { return 'A diagram has no look of its own beside its lines: set its colours in its source (classDef, or an %%{init}%% line) with artifacts/edit.'; }
  return undefined;
}

const PART_NAMES: Readonly<Record<LookPart, string>> = { page: 'page setup', type: 'fonts and text size', colors: 'colours', logo: 'logo', header: 'header', footer: 'footer', numbering: 'heading numbers', widths: 'column widths', tables: 'table looks' };
const Fields = z.record(z.string(), z.unknown());

/** A source's front matter, as text and as its fields. */
function frontOf(source: string): { readonly text: string | undefined; readonly fields: Readonly<Record<string, unknown>> } {
  const text = /^---\r?\n([\s\S]*?\r?\n)---[ \t]*(?:\r?\n|$)/.exec(source)?.[1];
  try { return { text, fields: text === undefined ? {} : Fields.safeParse(parseYaml(text)).data ?? {} }; } catch { return { text, fields: {} }; }
}

/** Whether a value has a slot written in it: only filling the template says what stands there. */
function hasSlot(value: unknown): boolean {
  return JSON.stringify(value ?? null).includes('{{');
}

/** What to set for the parts asked for: a key the other has is set, one it hasn't goes back to the theme's (null). */
function picked(
  parts: readonly LookPart[], table: Readonly<Partial<Record<LookPart, { readonly keys: readonly string[]; readonly adds?: true }>>>, from: Readonly<Record<string, unknown>>, to: Readonly<Record<string, unknown>>,
  /** What a key that isn't there means, where that is a value of its own. */
  unset: Readonly<Record<string, unknown>> = {},
): { readonly values: Record<string, unknown>; readonly applied: LookPart[]; readonly skipped: string[] } {
  const values: Record<string, unknown> = {};
  const [applied, skipped]: [LookPart[], string[]] = [[], []];
  for (const part of parts) {
    const { keys, adds } = table[part] ?? { keys: [] };
    const has = (key: string) => from[key] !== undefined && from[key] !== null;
    if (keys.some((key) => hasSlot(from[key]))) { skipped.push(`${PART_NAMES[part]}: it has slots, which only filling the template in gives words`); continue; }
    if (adds === true && !keys.some(has)) { skipped.push(`${PART_NAMES[part]}: it has none, so yours stays`); continue; }
    const changes = keys.filter((key) => JSON.stringify(from[key] ?? unset[key] ?? null) !== JSON.stringify(to[key] ?? unset[key] ?? null));
    if (changes.length === 0) { skipped.push(`${PART_NAMES[part]}: the same already`); continue; }
    for (const key of changes) { values[key] = has(key) ? from[key] : null; }
    applied.push(part);
  }
  return { values, applied, skipped };
}

/** Text values, as the deck's own setters take them. */
const text = (value: unknown): string | null | undefined => (value === null || value === undefined ? value : typeof value === 'string' || typeof value === 'number' ? String(value) : undefined);

function deckLook(source: string, from: string, parts: readonly LookPart[]): LookResult {
  const { values, applied, skipped } = picked(parts, DECK_PARTS, frontOf(from).fields, frontOf(source).fields, DECK_UNSET);
  if (applied.length === 0) { return { ok: true, source, applied, skipped }; }
  const { theme, size, numbers, footer, logo, logoAt, ...style } = values;
  const styled = setDeckStyle(source, {
    theme: theme === null ? DECK_UNSET.theme : text(theme) ?? undefined, size: size === null ? DECK_UNSET.size : text(size) ?? undefined,
    accent: text(style['accent']), background: text(style['background']), text: text(style['text']), titleColor: text(style['titleColor']), font: text(style['font']), headingFont: text(style['headingFont']), scale: text(style['scale']),
  });
  if (!styled.ok) { return styled; }
  const branded = setDeckBrand(styled.source, {
    footer: text(footer), logo: text(logo), logoAt: logoAt === null ? DECK_UNSET.logoAt : text(logoAt) ?? undefined, numbers: numbers === null ? DECK_UNSET.numbers : typeof numbers === 'boolean' ? numbers : undefined,
  });
  return branded.ok ? { ok: true, source: branded.source, applied, skipped } : branded;
}

function documentLook(source: string, from: string, parts: readonly LookPart[]): LookResult {
  const { values, applied, skipped } = picked(parts, DOCUMENT_PARTS, frontOf(from).fields, frontOf(source).fields);
  if (applied.length === 0) { return { ok: true, source, applied, skipped }; }
  const set = setDocStyle(source, values);
  return set.ok ? { ok: true, source: set.source, applied, skipped } : { ok: false, problem: set.problem };
}

/** A sheet's look: each sheet takes that of the one with its name, else the one in its place. */
function sheetLook(source: string, from: string, parts: readonly LookPart[]): LookResult {
  const [own, other] = [readWorkbook(source), readWorkbook(from)];
  if (!own.ok) { return { ok: false, problem: `The sheet's source doesn't read (${own.problem}); fix it with artifacts/rewrite first.` }; }
  if (!other.ok) { return { ok: false, problem: `The sheet the look comes from doesn't read (${other.problem}).` }; }
  const applied = new Set<LookPart>();
  const change = (part: LookPart, before: unknown, after: unknown): boolean => {
    const differs = after !== undefined && JSON.stringify(before) !== JSON.stringify(after);
    if (differs) { applied.add(part); }
    return differs;
  };
  const book: Workbook = { ...own.book, sheets: own.book.sheets.map((sheet, index): SheetData => {
    const like = other.book.sheets.find((one) => one.name === sheet.name) ?? other.book.sheets[index];
    if (like === undefined) { return sheet; }
    const next = { ...sheet };
    if (parts.includes('widths') && change('widths', sheet.widths, like.widths)) { next.widths = like.widths; }
    if (parts.includes('colors')) {
      if (change('colors', sheet.tab, like.tab)) { next.tab = like.tab; }
      if (change('colors', sheet.gridlines, like.gridlines)) { next.gridlines = like.gridlines; }
    }
    const looks = like.tables ?? [];
    if (parts.includes('tables') && looks.length > 0 && sheet.tables !== undefined) {
      const tables = sheet.tables.map((table, at) => {
        const { look, color } = looks[at] ?? looks[0] ?? table;
        const { color: _own, ...rest } = table;
        return { ...rest, look, ...(color === undefined ? {} : { color }) };
      });
      if (change('tables', sheet.tables, tables)) { next.tables = tables; }
    }
    return next;
  }) };
  const skipped = parts.filter((part) => !applied.has(part)).map((part) => `${PART_NAMES[part]}: ${part === 'tables' && own.book.sheets.every((sheet) => (sheet.tables ?? []).length === 0) ? 'this one has no tables' : 'it has none, or the same'}`);
  return { ok: true, source: applied.size === 0 ? source : writeWorkbook(book), applied: parts.filter((part) => applied.has(part)), skipped };
}

/** Put the look of `from` on `source`, both of one kind: every part it has, or only `parts`. */
export function applyLook(kind: ArtifactKind, source: string, from: string, parts?: readonly LookPart[]): LookResult {
  const all = LOOK_OF[kind];
  if (all === undefined) { return { ok: false, problem: noLook(kind) ?? 'This kind has no look.' }; }
  const unknown = parts?.find((part) => !all.includes(part));
  if (unknown !== undefined) { return { ok: false, problem: `A ${kind}'s look has no "${unknown}": its parts are ${all.join(', ')}.` }; }
  const wanted = parts === undefined || parts.length === 0 ? all : all.filter((part) => parts.includes(part));
  return kind === 'document' ? documentLook(source, from, wanted) : kind === 'deck' ? deckLook(source, from, wanted) : sheetLook(source, from, wanted);
}

/** The parts of a look a source has something to say of, in words. */
export function lookParts(kind: LookKind, source: string): string[] {
  if (kind === 'sheet') {
    const read = readWorkbook(source);
    const has = (some: (sheet: SheetData) => unknown) => read.ok && read.book.sheets.some((sheet) => some(sheet) !== undefined);
    return [...(has(({ widths }) => widths) ? [PART_NAMES.widths] : []), ...(has(({ tables }) => tables) ? [PART_NAMES.tables] : []), ...(has(({ styles }) => styles) ? ['cell formats'] : []), ...(has(({ tab }) => tab) ? ['tab colours'] : [])];
  }
  const { fields } = frontOf(source);
  const table: Partial<Record<LookPart, { readonly keys: readonly string[] }>> = kind === 'document' ? DOCUMENT_PARTS : DECK_PARTS;
  return LOOK_PARTS.filter((part) => table[part]?.keys.some((key) => fields[key] !== undefined && fields[key] !== null && fields[key] !== false) === true).map((part) => PART_NAMES[part]);
}

/** The kinds a look can be taken from. */
export type LookKind = 'document' | 'deck' | 'sheet';
export const isLookKind = (kind: ArtifactKind): kind is LookKind => kind === 'document' || kind === 'deck' || kind === 'sheet';

/** What a document that is only a look says, so its picture shows the look: no word of the file it came from. */
const DOCUMENT_SPECIMEN = `# A heading

Text in this look, with **bold** and *italic* words and [a link](https://example.com). A new document made from it starts empty.

## A smaller heading

- A point in a list
- Another point

| Item | Amount |
| --- | --- |
| First | 120 |
| Second | 80 |

> A quotation, set apart from the text around it.
`;

/** Only a document's look: its front matter without its title and what else is its content. */
function frontOnly(source: string): string {
  const { text: yaml, fields } = frontOf(source);
  const keep = new Set<string>(Object.values(DOCUMENT_PARTS).flatMap((part) => [...part.keys]));
  const set = setYaml(yaml, Object.fromEntries(Object.keys(fields).filter((key) => !keep.has(key) && key !== 'lang').map((key) => [key, null])));
  return 'problem' in set || set.yaml === '' ? '' : `---\n${set.yaml}---\n\n`;
}

/** A source of only the look of another: a document's with a few made-up words that show it, a deck's with one slide, a sheet's without its cells. */
export function lookTemplate(kind: LookKind, source: string): string {
  if (kind === 'document') { return `${frontOnly(source)}${DOCUMENT_SPECIMEN}`; }
  if (kind === 'deck') { return startWithLook(kind, source, 'A title'); }
  const read = readWorkbook(source);
  if (!read.ok) { return source; }
  const sheets = read.book.sheets.map(({ shown: _shown, notes: _notes, links: _links, charts: _charts, validations: _validations, rules: _rules, ...sheet }): SheetData => ({ ...sheet, cells: {} }));
  return writeWorkbook({ sheets });
}

/** The start of a new artifact from a template that gives only its look: the look and the title, nothing of the specimen. */
export function startWithLook(kind: ArtifactKind, source: string, title: string): string {
  if (kind === 'document') {
    const front = frontOnly(source);
    const set = setYaml(frontOf(front).text, { title });
    return 'problem' in set ? front : `---\n${set.yaml}---\n\n`;
  }
  if (kind === 'deck') {
    const { text: yaml } = frontOf(source);
    const set = setYaml(yaml, { title, author: null, date: null });
    return `${'problem' in set || set.yaml === '' ? '' : `---\n${set.yaml}---\n\n`}<!-- layout: title -->\n\n# ${title.replace(/[\\`*_[\]<>]/g, '\\$&')}\n`;
  }
  return source;
}
