/**
 * The `references` of a document's front matter: each source under the key the text cites it by (or a list, each with
 * its `id`, as other tools keep them). Fields other tools name differently (`journal`, `container-title`, `date`) are
 * read as ours, and authors as "Family, Given" (several with a semicolon between them, or a list); a name without a
 * comma is an organisation's and stays as it is written.
 */
import { z } from 'zod';
import type { Author, Source } from '../../shared/sources.ts';

const Fields = z.record(z.string(), z.unknown());
const fieldsOf = (value: unknown) => (Array.isArray(value) || value instanceof Date ? undefined : Fields.safeParse(value).data);

/** Other names for our fields. */
const ALIASES: Readonly<Record<string, string>> = {
  authors: 'author', editor: 'author', date: 'year', issued: 'year', journal: 'in', journaltitle: 'in', booktitle: 'in', containertitle: 'in', container: 'in', website: 'in',
  number: 'issue', page: 'pages', pagerange: 'pages', link: 'url', institution: 'publisher', organization: 'publisher', organisation: 'publisher',
};
/** Fields that say nothing we show, read without a word. */
const SILENT: ReadonlySet<string> = new Set(['type', 'id', 'key']);
const TEXTS = ['title', 'in', 'volume', 'issue', 'pages', 'publisher', 'url', 'doi', 'note'] as const;

/** A value as one line of text. */
function lineOf(value: unknown): string | undefined {
  if (typeof value === 'number') { return String(value); }
  if (value instanceof Date) { return value.toISOString().slice(0, 10); }
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return text === '' ? undefined : text;
}

/** One name: "Smith, Jane", or an organisation. */
function nameOf(text: string): Author {
  const [family = '', ...given] = text.split(',').map((part) => part.trim());
  return given.length === 0 || given.join('') === '' ? { name: family } : { family, given: given.join(', ') };
}

function authorsOf(value: unknown): Author[] {
  if (Array.isArray(value)) { return value.flatMap(authorsOf); }
  const own = fieldsOf(value);
  if (own !== undefined) {
    const family = lineOf(own['family'] ?? own['name'] ?? own['literal']);
    const given = lineOf(own['given'] ?? own['given-name']);
    return family === undefined ? [] : [given === undefined ? { name: family } : { family, given }];
  }
  const text = lineOf(value);
  if (text === undefined) { return []; }
  const names = text.split(/\s*;\s*/).filter((name) => name !== '');
  // BibTeX's way: "Smith, Jane and Lee, Bo"
  return names.flatMap((name) => { const people = name.split(/\s+and\s+/); return people.length > 1 && people.every((one) => one.includes(',')) ? people : [name]; }).map(nameOf);
}

/** The year in a date (2004-05-01, {date-parts: [[2004]]}); anything else as it is written (in press). */
function yearOf(value: unknown): string | undefined {
  const parts = fieldsOf(value)?.['date-parts'];
  const text = lineOf(Array.isArray(parts) ? parts.flat()[0] : value);
  return /^(\d{4})-\d{1,2}(?:-\d{1,2})?$/.exec(text ?? '')?.[1] ?? text;
}

function sourceOf(key: string, fields: Readonly<Record<string, unknown>>): Source {
  const own: Record<string, unknown> = {};
  const unknown: string[] = [];
  for (const [written, value] of Object.entries(fields)) {
    const plain = written.toLowerCase().replace(/[-_\s]/g, '');
    const name = ALIASES[plain] ?? plain;
    if (name === 'author' || name === 'year' || TEXTS.some((one) => one === name)) { own[name] ??= value; } else if (!SILENT.has(name)) { unknown.push(written); }
  }
  const year = yearOf(own['year']);
  const texts: Partial<Record<(typeof TEXTS)[number], string>> = {};
  for (const name of TEXTS) { const text = lineOf(own[name]); if (text !== undefined) { texts[name] = text; } }
  return { key, authors: authorsOf(own['author']), ...(year === undefined ? {} : { year }), ...texts, unknown };
}

const SHAPE = 'front matter `references` holds each source under the key you cite it by: smith04: {author: "Smith, Jane", title: "…", year: 2004}';

/** Read `references`: the sources that can be used, and what is wrong with the others. */
export function readSources(value: unknown): { sources: Source[]; problems: string[] } {
  if (value === undefined || value === null) { return { sources: [], problems: [] }; }
  const problems: string[] = [];
  const map = fieldsOf(value);
  const entries: Array<readonly [string | undefined, unknown]> = Array.isArray(value)
    ? value.map((one) => { const own = fieldsOf(one); return [lineOf(own?.['id'] ?? own?.['key']), one] as const; })
    : Object.entries(map ?? {});
  if (map === undefined && !Array.isArray(value)) { return { sources: [], problems: [`${SHAPE}.`] }; }
  const sources = new Map<string, Source>();
  for (const [key, one] of entries) {
    const fields = fieldsOf(one);
    if (key === undefined || fields === undefined) { problems.push(key === undefined ? `${SHAPE}; one in the list has no id.` : `front matter \`references\`: ${key} needs its fields: ${key}: {author: "Smith, Jane", title: "…", year: 2004}.`); continue; }
    if (!/^[^\s,;[\]{}]+$/.test(key)) { problems.push(`front matter \`references\`: the key "${key}" can't be cited: use letters and digits without spaces (smith04).`); continue; }
    const source = sourceOf(key, fields);
    if (source.title === undefined && source.authors.length === 0) { problems.push(`front matter \`references\`: ${key} needs at least a title.`); continue; }
    if (sources.has(key)) { problems.push(`front matter \`references\`: ${key} is there twice.`); continue; }
    sources.set(key, source);
  }
  return { sources: [...sources.values()], problems };
}
