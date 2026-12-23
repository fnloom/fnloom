/**
 * What an import kept, approximated and dropped, by kind of thing, with how many and where: shown on the import card
 * and read by the model that made the import, so neither has to guess what to check. Reading a file starts it, and a
 * writer adds what its own format can't say.
 */
import type { Comment } from './tree.ts';

export const OUTCOMES = ['kept', 'approximated', 'dropped', 'unsure'] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** The kinds of things a report counts, each with its words for one and for several. */
const THINGS = {
  heading: ['heading', 'headings'],
  list: ['list', 'lists'],
  table: ['table', 'tables'],
  picture: ['picture', 'pictures'],
  float: ['picture beside the text', 'pictures beside the text'],
  chart: ['chart', 'charts'],
  formula: ['formula', 'formulas'],
  rule: ['conditional format', 'conditional formats'],
  validation: ['data validation rule', 'data validation rules'],
  name: ['named range', 'named ranges'],
  sheet: ['sheet', 'sheets'],
  'hidden-sheet': ['hidden sheet', 'hidden sheets'],
  pivot: ['pivot table', 'pivot tables'],
  macro: ['set of macros', 'sets of macros'],
  footnote: ['footnote', 'footnotes'],
  comment: ['comment', 'comments'],
  'tracked-change': ['tracked change', 'tracked changes'],
  'merge-field': ['mail-merge field', 'mail-merge fields'],
  field: ['field', 'fields'],
  math: ['equation', 'equations'],
  'text-box': ['text box', 'text boxes'],
  diagram: ['SmartArt diagram', 'SmartArt diagrams'],
  shape: ['shape without words', 'shapes without words'],
  object: ['embedded object', 'embedded objects'],
  toc: ['table of contents', 'tables of contents'],
  header: ['header or footer', 'headers and footers'],
  section: ['section with its own pages', 'sections with their own pages'],
  font: ['font', 'fonts'],
  slide: ['slide', 'slides'],
  'hidden-slide': ['hidden slide', 'hidden slides'],
  'slide-section': ['named group of slides', 'named groups of slides'],
  'speaker-notes': ['slide with speaker notes', 'slides with speaker notes'],
  animation: ['slide with animations', 'slides with animations'],
  page: ['page', 'pages'],
  scan: ['scanned page', 'scanned pages'],
  untagged: ['PDF that doesn\'t name its headings, lists and tables', 'PDFs that don\'t name their headings, lists and tables'],
  spending: ['cost', 'costs'],
  stretch: ['part of the text', 'parts of the text'],
  letters: ['script that can\'t be drawn here', 'scripts that can\'t be drawn here'],
  link: ['link', 'links'],
  logo: ['logo', 'logos'],
  background: ['background', 'backgrounds'],
  style: ['text style', 'text styles'],
  'page-size': ['page size', 'page sizes'],
  spelling: ['spelling of another tool', 'spellings of other tools'],
  content: ['part of the file', 'parts of the file'],
  'look-part': ['part of its look', 'parts of its look'],
} as const satisfies Record<string, readonly [string, string]>;
export type Thing = keyof typeof THINGS;

/** One line of a report. */
export interface ReportItem {
  readonly thing: Thing;
  readonly outcome: Outcome;
  readonly count: number;
  /** What was done, or why (`made inline`, `their colours are kept`). */
  readonly how?: string;
  /** The first few places, in words (`under "Sales"`, `slide 3`). */
  readonly where?: readonly string[];
}

export interface ImportReport {
  readonly items: readonly ReportItem[];
}

/** How many places one item names. */
const MAX_WHERE = 5;

/** Gathers a report; the same thing with the same outcome and words is one item, counted. */
export class ReportBuilder {
  readonly #items = new Map<string, { thing: Thing; outcome: Outcome; count: number; how: string | undefined; where: string[] }>();

  constructor(start?: ImportReport) {
    for (const item of start?.items ?? []) { this.add(item.outcome, item.thing, { count: item.count, how: item.how, where: item.where }); }
  }

  add(outcome: Outcome, thing: Thing, more: { count?: number; how?: string | undefined; where?: string | readonly string[] | undefined } = {}): void {
    const count = more.count ?? 1;
    if (count <= 0) { return; }
    const key = `${outcome}:${thing}:${more.how ?? ''}`;
    const item = this.#items.get(key) ?? { thing, outcome, count: 0, how: more.how, where: [] };
    item.count += count;
    for (const place of typeof more.where === 'string' ? [more.where] : more.where ?? []) {
      if (item.where.length < MAX_WHERE && !item.where.includes(place)) { item.where.push(place); }
    }
    this.#items.set(key, item);
  }

  /** The report, kept first and dropped last. */
  done(): ImportReport {
    const items = [...this.#items.values()].map(({ thing, outcome, count, how, where }): ReportItem => ({ thing, outcome, count, ...(how === undefined ? {} : { how }), ...(where.length === 0 ? {} : { where }) }));
    return { items: OUTCOMES.flatMap((outcome) => items.filter((item) => item.outcome === outcome)) };
  }
}

/** One item in words: `2 pictures beside the text: made inline (under "Sales")`. */
export function reportLine(item: ReportItem): string {
  // it may not have been in the file at all, so there is nothing to count
  if (item.outcome === 'unsure') { return item.how ?? ''; }
  const [one, several] = THINGS[item.thing];
  const where = item.where === undefined ? '' : ` (${item.where.join(', ')}${item.count > item.where.length && item.where.length === MAX_WHERE ? ', …' : ''})`;
  return `${item.count} ${item.count === 1 ? one : several}${item.how === undefined ? '' : `: ${item.how}`}${where}`;
}

/** The report as the lines `artifacts/import` answers with. */
export function reportLines(report: ImportReport): Record<Outcome, string[]> {
  const of = (outcome: Outcome) => report.items.filter((item) => item.outcome === outcome).map(reportLine);
  return { kept: of('kept'), approximated: of('approximated'), dropped: of('dropped'), unsure: of('unsure') };
}

/** A formula's cell, what the file says it came to and what it comes to here. */
export interface Result {
  readonly where: string;
  readonly held: unknown;
  readonly made: unknown;
}

/** Name the formulas that come to something else here than in the file. */
export function reportResults(report: ReportBuilder, results: readonly Result[]): void {
  const plain = (value: unknown) => typeof value === 'string' ? value.replace(/^'/, '') : value ?? '';
  const near = (one: unknown, other: unknown) => typeof one === 'number' && typeof other === 'number' ? Math.abs(one - other) <= 1e-6 * Math.max(1, Math.abs(one)) : one === other;
  const apart = results.filter(({ held, made }) => !near(plain(held), plain(made)));
  if (apart.length === 0) { return; }
  const [one, names] = [apart.length === 1, apart.slice(0, MAX_WHERE).map(({ where }) => where).join(', ')];
  report.add('unsure', 'formula', { how: `${String(apart.length)} formula${one ? ' comes' : 's come'} to something else here than in the file (${names}${apart.length > MAX_WHERE ? ', …' : ''}). One that follows today's date does; compare ${one ? 'it' : 'the others'} with the file.` });
}

/** How many comments a report lists. */
const MAX_COMMENTS = 30;

/** What becomes of a file's comments: nothing, a note in the text each, or a line in the report each (the default). */
export type CommentsMode = 'drop' | 'notes' | 'report';

/** Count a file's comments the way `mode` treats them. */
export function reportComments(report: ReportBuilder, comments: readonly Comment[], mode: CommentsMode): void {
  if (mode === 'drop') { report.add('dropped', 'comment', { count: comments.length }); return; }
  if (mode === 'notes') { report.add('kept', 'comment', { count: comments.length, how: 'as notes in the text' }); return; }
  report.add('dropped', 'comment', { count: comments.length - MAX_COMMENTS, how: `past the first ${MAX_COMMENTS}, not listed (import again with comments: "notes" to keep them all)` });
  for (const comment of comments.slice(0, MAX_COMMENTS)) {
    report.add('dropped', 'comment', { how: `${comment.author ?? 'Someone'}${comment.on === undefined ? '' : ` on "${clip(comment.on, 60)}"`}: ${clip(comment.text, 300)}`, where: comment.where });
  }
}

/** Text on one line, cut to `most` characters. */
export function clip(text: string, most: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= most ? line : `${line.slice(0, most - 1).trimEnd()}…`;
}
