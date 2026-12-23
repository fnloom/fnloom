/**
 * The front matter an imported document gets: its title and what the file says of its page and look, in the keys
 * documents read (`shared/doc-look.ts`). Only what differs from what the document would have anyway is written, and
 * what the format has no key for (a paper of its own size, a logo on every page) is approximated and reported.
 */
import type { DocLook } from '../../shared/doc-look.ts';
import { faintAccent, MARGIN_SIZES, MAX_COLUMNS, PAPERS, points, resolveDocLook, RUNNING_SIDES, unknownPlaceholders, type DocPaper, type FrontKey, type FrontMatter, type RunningLine as DocLine } from '../../shared/doc-look.ts';
import { readFront, setYaml } from '../markdown/front.ts';
import { cleanText } from './inlines.ts';
import type { ReportBuilder } from './report.ts';
import type { ImportTree, PageSetup, RunningLine } from './tree.ts';

/** What the writer worked out from the document's own blocks. */
export interface FrontFacts {
  readonly title?: string | undefined;
  readonly subtitle?: string | undefined;
  /** The title stood on a page of its own. */
  readonly titlePage: boolean;
  /** The page most of the document is on. */
  readonly page?: PageSetup | undefined;
  readonly landscape: boolean;
  readonly columns: number;
  /** Most of its text has both edges straight. */
  readonly justify: boolean;
  /** Where the logo was kept. */
  readonly logo?: string | undefined;
  /** What the text cites, and how. */
  readonly references?: Record<string, unknown> | undefined;
  readonly citations?: 'numeric' | undefined;
}

const PAPER_NAMES: readonly DocPaper[] = ['a4', 'letter', 'legal', 'a5'];
/** The most a margin may be, in points (10 cm). */
const MAX_MARGIN = 283;
/** Formats whose own header and footer we read, so having none means the pages show none. */
const SAYS_RUNNING: ReadonlySet<ImportTree['format']> = new Set(['docx', 'odt', 'pdf']);

/** The nearest paper we have to a page. */
function nearestPaper(page: PageSetup): DocPaper {
  const [short, long] = [Math.min(page.width, page.height), Math.max(page.width, page.height)];
  const far = (paper: DocPaper) => Math.abs(PAPERS[paper].width - short) + Math.abs(PAPERS[paper].height - long);
  return PAPER_NAMES.reduce((best, paper) => (far(paper) < far(best) ? paper : best));
}

/** A length in centimetres. */
function cm(length: number): string {
  return `${String(Math.round((Math.min(length, MAX_MARGIN) / 72) * 254) / 100)}cm`;
}

/** Margins as `margins` takes them, or undefined when they are the usual ones. */
function marginsOf({ margins }: PageSetup): string | { x: string; y: string } | undefined {
  if (margins === undefined) { return undefined; }
  const [x, y] = [(margins.left + margins.right) / 2, (margins.top + margins.bottom) / 2];
  const usual = MARGIN_SIZES.normal;
  if (Math.abs(x - points(usual.x, 0)) < 3 && Math.abs(y - points(usual.y, 0)) < 3) { return undefined; }
  return cm(x) === cm(y) ? cm(x) : { x: cm(x), y: cm(y) };
}

/** The width of the text on a page, in points. */
export function textWidthOf(page: PageSetup | undefined, columns = 1): number {
  if (page === undefined) { return 468; }
  const wide = page.width - (page.margins?.left ?? 72) - (page.margins?.right ?? 72);
  return Math.max(72, (wide - (columns - 1) * 24) / columns);
}

/** A header or footer with only the names in braces that are filled in; the title's words where the document shows none. */
function runningOf(line: RunningLine | undefined, title: string | undefined, name: string | undefined): DocLine | undefined {
  const out: { left?: string; center?: string; right?: string } = {};
  for (const side of RUNNING_SIDES) {
    let text = cleanText(line?.[side] ?? '').trim();
    if (title === undefined) { text = text.replaceAll('{title}', name ?? ''); }
    for (const unknown of unknownPlaceholders(text)) { text = text.replaceAll(`{${unknown}}`, unknown); }
    text = text.replace(/\{(?!\w+\})|(?<!\{\w+)\}/g, '').trim().slice(0, 300);
    if (text !== '') { out[side] = text; }
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

/** The theme nearest the file's fonts, with the keys it still needs. */
function typeOf(tree: ImportTree, justify: boolean): Partial<Record<FrontKey, unknown>> {
  const { look } = tree;
  if (look.font === undefined && look.size === undefined) { return {}; }
  const theme = look.font === 'serif' ? 'classic' : 'modern';
  const heading = look.headingFont ?? look.font ?? 'sans';
  const own: FrontMatter = { theme, ...(look.font === undefined || look.font === 'sans' || look.font === 'serif' ? {} : { font: look.font }) };
  const base: DocLook = resolveDocLook(own);
  const size = look.size === undefined ? undefined : Math.min(30, Math.max(6, look.size));
  return { ...own, ...(base.headingKey === heading ? {} : { headingFont: heading }), ...(size === undefined || size === base.size ? {} : { size: `${String(size)}pt` }), ...(base.justify === justify ? {} : { justify }) };
}

/** The front matter block (empty when the file says nothing of its own). */
export function frontMatterOf(tree: ImportTree, facts: FrontFacts, report: ReportBuilder): { text: string; front: FrontMatter } {
  const { look } = tree;
  const { page } = facts;
  const paper = page === undefined ? undefined : page.paper ?? nearestPaper(page);
  if (page !== undefined && page.paper === undefined) { report.add('approximated', 'page-size', { how: `set to ${paper ?? ''}, the nearest we have` }); }
  const faint = look.accent !== undefined && faintAccent(look.accent);
  if (faint) { report.add('dropped', 'style', { how: 'an accent colour too pale to read on white paper' }); }
  if (look.text !== undefined) { report.add('dropped', 'style', { how: 'the text\'s own colour' }); }
  if (facts.logo !== undefined && look.logo !== undefined) { report.add('approximated', 'logo', { how: 'over the title, not on every page' }); }
  const name = tree.title === undefined ? undefined : cleanText(tree.title).trim();
  const header = runningOf(look.header, facts.title, name);
  const footer = runningOf(look.footer, facts.title, name);
  const paged = RUNNING_SIDES.some((side) => /\{pages?\}/.test(`${header?.[side] ?? ''}${footer?.[side] ?? ''}`));
  const values: Partial<Record<FrontKey | 'references', unknown>> = {
    title: facts.title, subtitle: facts.subtitle,
    // a book says who wrote it; another file's author is whoever's computer it was made on
    author: tree.format === 'epub' && facts.title !== undefined ? tree.author : undefined,
    paper, orientation: facts.landscape ? 'landscape' : undefined, margins: page === undefined ? undefined : marginsOf(page), columns: facts.columns > 1 ? Math.min(MAX_COLUMNS, facts.columns) : undefined,
    ...typeOf(tree, facts.justify), accent: faint ? undefined : look.accent, numbered: look.numbered, titlePage: facts.titlePage ? true : undefined, logo: facts.logo, toc: look.toc,
    header, footer, numbers: !paged && footer === undefined && SAYS_RUNNING.has(tree.format) ? false : undefined,
    headerOnFirstPage: header !== undefined && look.differentFirstPage !== true ? true : undefined,
    lang: tree.language === undefined || /^en(?:-US)?$/i.test(tree.language) ? undefined : tree.language,
    citations: facts.citations, references: facts.references,
  };
  return written(values);
}

/** The keys as a block, without any the document would refuse. */
function written(values: Partial<Record<FrontKey | 'references', unknown>>): { text: string; front: FrontMatter } {
  const set = setYaml(undefined, values);
  if ('problem' in set || set.yaml === '') { return { text: '', front: {} }; }
  const { front, problems } = readFront(set.yaml);
  const wrong = problems.flatMap((problem) => problem.key === undefined ? [] : [problem.key]);
  return wrong.length === 0 ? { text: `---\n${set.yaml}---\n\n`, front } : written(Object.fromEntries(Object.entries(values).filter(([key]) => !wrong.some((one) => one === key))));
}
