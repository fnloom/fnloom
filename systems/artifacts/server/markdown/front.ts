/**
 * A document's YAML front matter: reading it (each key checked, a problem in words naming the key for what can't be
 * used, the rest still applied), and setting its keys without touching the others (`doc_style`, `deck_style`).
 */
import { isMap, parse as parseYaml, parseDocument } from 'yaml';
import { z } from 'zod';
import {
  DOC_FONTS, DOC_MARGINS, DOC_ORIENTATIONS, DOC_PAPERS, DOC_THEMES, FRONT_KEYS, LINE_HEIGHTS, MARGIN_SIZES, MAX_COLUMNS, PLACEHOLDERS, RUNNING_SIDES, TOC_DEPTH,
  points, readLength, unknownPlaceholders, type FrontKey, type FrontMatter, type Margins, type RunningLine,
} from '../../shared/doc-look.ts';
import { hexColor } from '../../shared/deck-look.ts';
import { CITATION_STYLES } from '../../shared/sources.ts';
import { readSources } from './sources.ts';

/** A key that can't be used as it is written, and why (no key: the block itself). */
export interface FrontProblem {
  readonly key?: FrontKey;
  readonly message: string;
}

const Fields = z.record(z.string(), z.unknown());

/** An object field's own fields. */
function fieldsOf(value: unknown): Record<string, unknown> | undefined {
  return Array.isArray(value) || value instanceof Date ? undefined : Fields.safeParse(value).data;
}

/** A text field, when it is one. */
function textOf(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim() !== '') { return value.trim(); }
  if (value instanceof Date) { return value.toISOString().slice(0, 10); }
  if (typeof value === 'number') { return String(value); }
  return undefined;
}

/** What a reader gives for a value it can't use: what the key takes, in words. */
class Wrong {
  readonly takes: string;
  constructor(takes: string) { this.takes = takes; }
}

function oneOf<const T extends string>(value: unknown, names: readonly T[]): T | Wrong {
  return names.find((name) => name === value) ?? new Wrong(`${names.slice(0, -1).join(', ')} or ${names.at(-1) ?? ''}`);
}

function yesNo(value: unknown): boolean | Wrong {
  return typeof value === 'boolean' ? value : new Wrong('true or false');
}

function numberIn(value: unknown, min: number, max: number, takes: string, whole = true): number | Wrong {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof number === 'number' && number >= min && number <= max && (!whole || Number.isInteger(number)) ? number : new Wrong(takes);
}

/** A margin length: absolute, and at most 10 cm. */
function marginLength(value: unknown): string | undefined {
  const length = readLength(value);
  return length === undefined || length.endsWith('em') || points(length, 0) > 283.5 ? undefined : length;
}

function readMargins(value: unknown): Margins | Wrong {
  const named = DOC_MARGINS.find((name) => name === value);
  if (named !== undefined) { return MARGIN_SIZES[named]; }
  const all = marginLength(value);
  if (all !== undefined) { return { x: all, y: all }; }
  const own = fieldsOf(value);
  const x = marginLength(own?.['x']);
  const y = marginLength(own?.['y']);
  const known = own !== undefined && Object.keys(own).every((key) => key === 'x' || key === 'y') && (x !== undefined || own['x'] === undefined) && (y !== undefined || own['y'] === undefined);
  if (known && (x !== undefined || y !== undefined)) { return { x: x ?? MARGIN_SIZES.normal.x, y: y ?? MARGIN_SIZES.normal.y }; }
  return new Wrong('narrow, normal, wide, a length up to 10cm (2cm, 0.75in) or {x: 2cm, y: 2.5cm}');
}

function readSize(value: unknown): number | Wrong {
  const takes = 'a text size from 6pt to 30pt (11pt)';
  const length = typeof value === 'number' ? `${String(value)}pt` : readLength(value);
  if (length === undefined || length.endsWith('em')) { return new Wrong(takes); }
  const size = Math.round(points(length, 0) * 100) / 100;
  return size >= 6 && size <= 30 ? size : new Wrong(takes);
}

function readLineHeight(value: unknown): number | Wrong {
  if (value === 'tight' || value === 'normal' || value === 'relaxed') { return LINE_HEIGHTS[value]; }
  return numberIn(value, 1, 3, 'tight, normal, relaxed or a number from 1 to 3 (1.4)', false);
}

function readSpace(value: unknown): string | Wrong {
  const length = value === 0 ? '0pt' : readLength(value);
  return length !== undefined && points(length, 11) <= 100 ? length : new Wrong('a length (0.8em, 6pt)');
}

/** The first page level headings break before: a level, false for none. */
function readBreak(value: unknown): number | Wrong {
  return value === false ? 0 : numberIn(value, 1, 6, 'a heading level from 1 to 6 (1: every # heading starts a page) or false');
}

function readToc(value: unknown): Exclude<FrontMatter['toc'], undefined> | Wrong {
  if (value === false) { return false; }
  if (value === true) { return { depth: TOC_DEPTH, title: 'Contents' }; }
  const own = fieldsOf(value);
  const depth = own?.['depth'] === undefined ? TOC_DEPTH : numberIn(own['depth'], 1, 6, '');
  const title = own?.['title'] === undefined ? 'Contents' : own['title'];
  if (own === undefined || depth instanceof Wrong || typeof title !== 'string' || Object.keys(own).some((key) => key !== 'depth' && key !== 'title')) {
    return new Wrong('true, false or {depth: 2, title: Contents} (depth from 1 to 6)');
  }
  return { depth, title: title.trim() };
}

/** Text a running line holds. YAML reads an unquoted {title} as an object with an empty key, which means the same here. */
function runningText(value: unknown): string | undefined {
  const names = Object.entries(fieldsOf(value) ?? {});
  const only = names.length === 1 && names[0]?.[1] === null ? names[0][0] : undefined;
  return only !== undefined && PLACEHOLDERS.some((name) => name === only) ? `{${only}}` : textOf(value);
}

/** A header or footer: text alone stands at `alone`. */
function readRunning(value: unknown, alone: 'left' | 'center'): RunningLine | Wrong {
  const takes = `text, or {left: …, center: …, right: …}, where ${PLACEHOLDERS.map((name) => `{${name}}`).join(', ')} are filled in (quote text that starts with a brace)`;
  const single = runningText(value);
  const own = single === undefined ? fieldsOf(value) : { [alone]: single };
  if (own === undefined || Object.keys(own).length === 0 || Object.keys(own).some((key) => !RUNNING_SIDES.some((side) => side === key))) { return new Wrong(takes); }
  const line: { left?: string; center?: string; right?: string } = {};
  for (const side of RUNNING_SIDES) {
    if (own[side] === undefined || own[side] === null) { continue; }
    const text = runningText(own[side]);
    if (text === undefined) { return new Wrong(takes); }
    const unknown = unknownPlaceholders(text);
    if (unknown.length > 0) { return new Wrong(`text with only these in braces: ${PLACEHOLDERS.map((name) => `{${name}}`).join(', ')} (not {${unknown[0] ?? ''}})`); }
    line[side] = text;
  }
  return line;
}

/** Plain text of a key; a list or an object isn't. */
function readText(value: unknown): string | Wrong {
  return textOf(value) ?? new Wrong('text');
}

/** Read the fields of a front matter block. */
export function readFields(fields: Readonly<Record<string, unknown>>): { front: FrontMatter; problems: FrontProblem[] } {
  const problems: FrontProblem[] = [];
  const read = <T>(key: FrontKey, reader: (value: unknown) => T | Wrong): T | undefined => {
    const value = fields[key];
    // an unquoted #1d4ed8 is a comment to YAML, which leaves the key empty
    if (value === undefined || (value === null && key !== 'accent')) { return undefined; }
    const got = reader(value);
    if (got instanceof Wrong) { problems.push({ key, message: `front matter \`${key}\` must be ${got.takes}.` }); return undefined; }
    return got;
  };
  const all = {
    title: textOf(fields['title']), author: textOf(fields['author']), date: textOf(fields['date']),
    paper: read('paper', (value) => oneOf(value, DOC_PAPERS)),
    theme: read('theme', (value) => oneOf(value, DOC_THEMES)),
    subtitle: read('subtitle', readText),
    orientation: read('orientation', (value) => oneOf(value, DOC_ORIENTATIONS)),
    margins: read('margins', readMargins),
    accent: read('accent', (value) => (typeof value === 'string' ? hexColor(value) : undefined) ?? new Wrong('a colour, quoted ("#1d4ed8")')),
    font: read('font', (value) => oneOf(value, DOC_FONTS)),
    headingFont: read('headingFont', (value) => oneOf(value, DOC_FONTS)),
    size: read('size', readSize),
    lineHeight: read('lineHeight', readLineHeight),
    paragraphSpace: read('paragraphSpace', readSpace),
    justify: read('justify', yesNo),
    columns: read('columns', (value) => numberIn(value, 1, MAX_COLUMNS, `a whole number from 1 to ${String(MAX_COLUMNS)}`)),
    numbered: read('numbered', yesNo),
    titlePage: read('titlePage', yesNo),
    logo: read('logo', readText),
    abstract: read('abstract', readText),
    toc: read('toc', readToc),
    pageBreakBefore: read('pageBreakBefore', readBreak),
    header: read('header', (value) => readRunning(value, 'left')),
    footer: read('footer', (value) => readRunning(value, 'center')),
    numbers: read('numbers', yesNo),
    headerOnFirstPage: read('headerOnFirstPage', yesNo),
    lang: read('lang', (value) => (typeof value === 'string' && /^[a-z]{2,3}(?:-[a-z]{4})?(?:-(?:[a-z]{2}|\d{3}))?$/i.test(value) ? value : new Wrong('a language tag (en, en-GB, fr)'))),
    citations: read('citations', (value) => oneOf(value, CITATION_STYLES)),
  };
  const { sources, problems: wrong } = readSources(fields['references']);
  problems.push(...wrong.map((message) => ({ message })));
  return { front: { ...given(all), ...(sources.length === 0 ? {} : { references: sources }) }, problems };
}

/** An object without its undefined fields. */
function given<T extends object>(value: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const out: { [K in keyof T]?: Exclude<T[K], undefined> } = {};
  for (const key of keysOf(value)) {
    const one = value[key];
    if (isGiven(one)) { out[key] = one; }
  }
  return out;
}

function isGiven<T>(value: T): value is Exclude<T, undefined> { return value !== undefined; }

/** An object's own keys, typed. */
function keysOf<T extends object>(value: T): Array<keyof T> {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Object.keys gives the literal's own keys
  return Object.keys(value) as Array<keyof T>;
}

/** Read the YAML front matter. */
export function readFront(yamlText: string | undefined): { front: FrontMatter; problems: FrontProblem[] } {
  if (yamlText === undefined) { return { front: {}, problems: [] }; }
  let data: unknown;
  try {
    data = parseYaml(yamlText);
  } catch (error) {
    const said = error instanceof Error ? error.message.split('\n')[0] ?? '' : String(error);
    // the usual slip: a title with a colon in it
    return { front: {}, problems: [{ message: `The front matter is not valid YAML: ${said}${/mapping/i.test(said) ? ' Quote a value that holds a colon: title: "Costs: a review".' : ''}` }] };
  }
  if (data === null || data === undefined) { return { front: {}, problems: [] }; }
  const fields = fieldsOf(data);
  if (fields === undefined) { return { front: {}, problems: [{ message: 'The front matter must be key: value lines (title, author, date, paper, theme).' }] }; }
  return readFields(fields);
}

/** The known key another spelling means (`page-break-before`, `title_page`), when it isn't one itself. */
export function misspelledKeys(yamlText: string): Array<{ written: string; key: string }> {
  let fields: Record<string, unknown> | undefined;
  try { fields = fieldsOf(parseYaml(yamlText)); } catch { return []; }
  const plain = (key: string) => key.toLowerCase().replace(/[-_\s]/g, '');
  return Object.keys(fields ?? {}).flatMap((written) => {
    const key = [...FRONT_KEYS, 'references'].find((one) => one !== written && plain(one) === plain(written));
    return key === undefined || fields?.[key] !== undefined ? [] : [{ written, key }];
  });
}

/** Set keys of a YAML block (other keys and comments kept): a value sets, null deletes, undefined leaves. Gives the block's new text, or why it can't be read. */
export function setYaml(yaml: string | undefined, values: Readonly<Record<string, unknown>>): { yaml: string } | { problem: string } {
  const doc = parseDocument(yaml ?? '');
  if (doc.errors.length > 0) { return { problem: `The front matter is not valid YAML (${doc.errors[0]?.message.split('\n')[0] ?? ''}): fix it with artifacts/edit first.` }; }
  if (doc.contents !== null && !isMap(doc.contents)) { return { problem: 'The front matter must be key: value lines: fix it with artifacts/edit first.' }; }
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) { continue; }
    if (value === null) { doc.delete(key); } else { doc.set(key, typeof value === 'string' ? value.trim() : value); }
  }
  const text = doc.contents === null || (isMap(doc.contents) && doc.contents.items.length === 0) ? '' : doc.toString();
  return { yaml: text !== '' && !text.endsWith('\n') ? `${text}\n` : text };
}
