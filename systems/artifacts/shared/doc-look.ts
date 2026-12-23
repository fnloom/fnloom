/**
 * A document's look and page, read the same way by every exporter (Typst for PDF and PNG, Word, HTML): the named
 * themes, papers and margins, the fonts and accent over a theme (the decks' `FONT_FACES` and colours), the lengths a
 * front matter key takes, and the running header and footer with their placeholders. A document that sets only the
 * first keys (title, author, date, paper a4 or letter, theme classic or modern) is `styled: false`: it exports as it
 * always has, and nothing here is applied.
 */
import type { CitationStyle, Source } from './sources.ts';
import { DECK_FONTS, FONT_FACES, contrast, hexColor, MIN_CONTRAST, type DeckFont, type FontFace, type FontKey } from './deck-look.ts';

/** The looks a document may have. */
export const DOC_THEMES = ['classic', 'modern', 'report', 'memo'] as const;
export type DocTheme = (typeof DOC_THEMES)[number];
/** The papers a document may be laid out on. */
export const DOC_PAPERS = ['a4', 'letter', 'legal', 'a5'] as const;
export type DocPaper = (typeof DOC_PAPERS)[number];
export const DOC_ORIENTATIONS = ['portrait', 'landscape'] as const;
export type DocOrientation = (typeof DOC_ORIENTATIONS)[number];
/** The named margins; a length or {x, y} is one too. */
export const DOC_MARGINS = ['narrow', 'normal', 'wide'] as const;
/** The named line heights; a number (1 to 3) is one too. */
export const LINE_HEIGHTS = { tight: 1.2, normal: 1.4, relaxed: 1.7 } as const;
/** The fonts a document may pick: the decks'. */
export const DOC_FONTS = DECK_FONTS;
export type DocFont = DeckFont;
/** The most text columns a page has. */
export const MAX_COLUMNS = 4;
/** How many heading levels a table of contents lists when it doesn't say. */
export const TOC_DEPTH = 3;

/** Each paper: its size in points (upright) and its name in Typst and CSS. */
export const PAPERS: Readonly<Record<DocPaper, { width: number; height: number; typst: string; css: string }>> = {
  a4: { width: 595.28, height: 841.89, typst: 'a4', css: 'A4' },
  letter: { width: 612, height: 792, typst: 'us-letter', css: 'letter' },
  legal: { width: 612, height: 1008, typst: 'us-legal', css: 'legal' },
  a5: { width: 419.53, height: 595.28, typst: 'a5', css: 'A5' },
};

/** A page's margins, as lengths: left and right, top and bottom. */
export interface Margins {
  readonly x: string;
  readonly y: string;
}
export const MARGIN_SIZES: Readonly<Record<(typeof DOC_MARGINS)[number], Margins>> = {
  narrow: { x: '1.3cm', y: '1.5cm' }, normal: { x: '2.2cm', y: '2.4cm' }, wide: { x: '3.8cm', y: '3cm' },
};

/** A header or footer: what stands at the left, the middle and the right, with placeholders ({title}, {page}…). */
export interface RunningLine {
  readonly left?: string;
  readonly center?: string;
  readonly right?: string;
}
export const RUNNING_SIDES = ['left', 'center', 'right'] as const;
/** What a header or footer may name in braces. */
export const PLACEHOLDERS = ['title', 'subtitle', 'author', 'date', 'page', 'pages'] as const;
export type Placeholder = (typeof PLACEHOLDERS)[number];

/** A piece of a running line: text, the page's number or the count of pages. */
export type RunningPart = { readonly text: string } | { readonly field: 'page' | 'pages' };

/** What a document's front matter may set; anything else is kept and ignored. */
export interface FrontMatter {
  readonly title?: string;
  readonly author?: string;
  readonly date?: string;
  readonly paper?: DocPaper;
  readonly theme?: DocTheme;
  readonly subtitle?: string;
  readonly orientation?: DocOrientation;
  readonly margins?: Margins;
  /** #rrggbb */
  readonly accent?: string;
  readonly font?: DocFont;
  readonly headingFont?: DocFont;
  /** The text size, in points. */
  readonly size?: number;
  /** The distance between lines, in text sizes. */
  readonly lineHeight?: number;
  /** The space between paragraphs, as a length. */
  readonly paragraphSpace?: string;
  readonly justify?: boolean;
  readonly columns?: number;
  /** Number the headings (1, 1.1 …). */
  readonly numbered?: boolean;
  /** The title, byline, logo and abstract on a page of their own. */
  readonly titlePage?: boolean;
  /** A picture's resource uri. */
  readonly logo?: string;
  readonly abstract?: string;
  /** A table of contents after the title: how many levels, and its title ('' for none). */
  readonly toc?: { readonly depth: number; readonly title: string } | false;
  /** Headings of this level or higher each start a page (0 for none). */
  readonly pageBreakBefore?: number;
  readonly header?: RunningLine;
  readonly footer?: RunningLine;
  /** Page numbers in the footer. */
  readonly numbers?: boolean;
  /** Whether the first page (or the title page) shows the header (and a title page the footer). */
  readonly headerOnFirstPage?: boolean;
  /** A language tag (en, en-GB, fr). */
  readonly lang?: string;
  /** How the text cites its sources. */
  readonly citations?: CitationStyle;
  /** The sources the text cites. */
  readonly references?: readonly Source[];
}

/** The front matter keys that set something; `references` holds the sources. */
export const FRONT_KEYS = [
  'title', 'subtitle', 'author', 'date', 'paper', 'orientation', 'margins', 'theme', 'accent', 'font', 'headingFont', 'size', 'lineHeight', 'paragraphSpace', 'justify',
  'columns', 'numbered', 'titlePage', 'logo', 'abstract', 'toc', 'pageBreakBefore', 'header', 'footer', 'numbers', 'headerOnFirstPage', 'lang', 'citations',
] as const satisfies ReadonlyArray<keyof FrontMatter>;
export type FrontKey = (typeof FRONT_KEYS)[number];

/** The keys that aren't a look: those documents had from the start (with only these, and their first values, a document exports as it always has), and how it cites. */
const FIRST_KEYS: ReadonlySet<string> = new Set(['title', 'author', 'date', 'paper', 'theme', 'citations']);

const LENGTH = /^(\d+(?:\.\d+)?|\.\d+)\s*(pt|mm|cm|in|em|px)$/i;
/** Each absolute unit in points. */
const POINTS: Readonly<Record<string, number>> = { pt: 1, mm: 72 / 25.4, cm: 72 / 2.54, in: 72, px: 0.75 };

/** A length as Typst and CSS both read it (2cm, 0.8em; pixels become points), or undefined when it isn't one. */
export function readLength(value: unknown): string | undefined {
  const match = typeof value === 'string' ? LENGTH.exec(value.trim()) : null;
  if (match === null) { return undefined; }
  const amount = Number(match[1]);
  const unit = (match[2] ?? 'pt').toLowerCase();
  return unit === 'px' ? `${String(amount * 0.75)}pt` : `${String(amount)}${unit}`;
}

/** A length in points (an em is `em` points). */
export function points(length: string, em: number): number {
  const match = LENGTH.exec(length);
  if (match === null) { return 0; }
  const unit = (match[2] ?? 'pt').toLowerCase();
  return Number(match[1]) * (unit === 'em' ? em : POINTS[unit] ?? 1);
}

/** A named look: its fonts, sizes and colours. */
interface DocPreset {
  readonly font: FontKey;
  readonly heading: FontKey;
  readonly size: number;
  readonly justify: boolean;
  /** The accent of links and rules, and of headings when `accentHeadings`. */
  readonly accent: string;
  readonly accentHeadings: boolean;
  readonly titleAlign: 'left' | 'center';
  /** A line under the title, and under level 1 headings. */
  readonly titleRule: boolean;
  readonly headingRule: boolean;
  /** Each heading level's size, in text sizes. */
  readonly scale: readonly [number, number, number, number, number, number];
  readonly titleSize: number;
}

const PLAIN_SCALE = [1.4, 1.2, 1.05, 1, 1, 1] as const;

/** The named looks. Classic and modern are what they were before a document could change more. */
export const DOC_PRESETS: Readonly<Record<DocTheme, DocPreset>> = {
  classic: { font: 'book', heading: 'sans', size: 11, justify: true, accent: '#1d4ed8', accentHeadings: false, titleAlign: 'center', titleRule: false, headingRule: false, scale: PLAIN_SCALE, titleSize: 20 },
  modern: { font: 'sans', heading: 'sans', size: 10, justify: false, accent: '#1d4ed8', accentHeadings: false, titleAlign: 'center', titleRule: false, headingRule: false, scale: PLAIN_SCALE, titleSize: 20 },
  report: { font: 'serif', heading: 'sans', size: 10.5, justify: false, accent: '#1f4e79', accentHeadings: true, titleAlign: 'left', titleRule: true, headingRule: true, scale: [1.7, 1.3, 1.1, 1, 1, 1], titleSize: 26 },
  memo: { font: 'sans', heading: 'sans', size: 10, justify: false, accent: '#374151', accentHeadings: true, titleAlign: 'left', titleRule: true, headingRule: false, scale: [1.25, 1.1, 1, 1, 1, 1], titleSize: 18 },
};

/** A document's page and look worked out. */
export interface DocLook {
  /** Whether the document asked for anything beyond the first keys; exporters keep to their first output when not. */
  readonly styled: boolean;
  readonly theme: DocTheme;
  readonly paper: DocPaper;
  readonly landscape: boolean;
  /** The page as it lies, in points. */
  readonly page: { readonly width: number; readonly height: number };
  readonly margins: Margins;
  readonly fontKey: FontKey;
  readonly font: FontFace;
  readonly headingKey: FontKey;
  readonly heading: FontFace;
  /** In points. */
  readonly size: number;
  readonly lineHeight: number | undefined;
  readonly paragraphSpace: string | undefined;
  readonly justify: boolean;
  readonly columns: number;
  readonly accent: string;
  /** The headings' colour, when not the text's. */
  readonly headingColor: string | undefined;
  readonly titleAlign: 'left' | 'center';
  readonly titleRule: boolean;
  readonly headingRule: boolean;
  readonly scale: readonly number[];
  readonly titleSize: number;
  readonly numbered: boolean;
  readonly breakLevel: number;
  readonly header: RunningLine | undefined;
  /** With the page number in it, when the document has one. */
  readonly footer: RunningLine | undefined;
  /** Whether the first page has the header (and a title page the footer). */
  readonly firstHeader: boolean;
  readonly titlePage: boolean;
  readonly toc: { readonly depth: number; readonly title: string } | undefined;
  readonly lang: string;
}

/** Whether a document asks for anything beyond what documents had from the start. */
export function isStyled(front: FrontMatter): boolean {
  if (front.theme === 'report' || front.theme === 'memo' || front.paper === 'legal' || front.paper === 'a5') { return true; }
  return FRONT_KEYS.some((key) => !FIRST_KEYS.has(key) && front[key] !== undefined);
}

/** The footer a document shows: its own, with a page number added when it has none and `numbers` asks for it. */
function footerOf(front: FrontMatter): RunningLine | undefined {
  const own = front.footer;
  const all = (line: RunningLine | undefined) => RUNNING_SIDES.map((side) => line?.[side] ?? '').join('');
  const wanted = front.numbers ?? (own === undefined && !/\{pages?\}/.test(all(front.header)));
  if (!wanted || /\{page\}/.test(all(own))) { return own; }
  const free = (['center', 'right', 'left'] as const).find((side) => own?.[side] === undefined);
  return free === undefined ? own : { ...own, [free]: '{page}' };
}

/** A document's look from its front matter. */
export function resolveDocLook(front: FrontMatter): DocLook {
  const theme = front.theme ?? 'classic';
  const preset = DOC_PRESETS[theme];
  const paper = front.paper ?? 'a4';
  const landscape = front.orientation === 'landscape';
  const sheet = PAPERS[paper];
  const accent = hexColor(front.accent);
  const fontKey: FontKey = front.font ?? preset.font;
  const headingKey: FontKey = front.headingFont ?? (front.font !== undefined && preset.heading === preset.font ? front.font : preset.heading);
  return {
    styled: isStyled(front), theme, paper, landscape,
    page: landscape ? { width: sheet.height, height: sheet.width } : { width: sheet.width, height: sheet.height },
    margins: front.margins ?? MARGIN_SIZES.normal,
    fontKey, font: FONT_FACES[fontKey], headingKey, heading: FONT_FACES[headingKey],
    size: front.size ?? preset.size, lineHeight: front.lineHeight, paragraphSpace: front.paragraphSpace,
    justify: front.justify ?? preset.justify, columns: front.columns ?? 1,
    accent: accent ?? preset.accent, headingColor: accent !== undefined || preset.accentHeadings ? accent ?? preset.accent : undefined,
    titleAlign: preset.titleAlign, titleRule: preset.titleRule, headingRule: preset.headingRule, scale: preset.scale, titleSize: preset.titleSize,
    numbered: front.numbered === true, breakLevel: front.pageBreakBefore ?? 0,
    header: front.header, footer: footerOf(front), firstHeader: front.headerOnFirstPage === true, titlePage: front.titlePage === true,
    toc: front.toc === false ? undefined : front.toc, lang: front.lang ?? 'en',
  };
}

/** Whether an accent is too pale to read on white paper. */
export function faintAccent(accent: string): boolean {
  return contrast(accent, '#ffffff') < MIN_CONTRAST;
}

/** The names in braces a running line's text has that mean nothing. */
export function unknownPlaceholders(text: string): string[] {
  return [...text.matchAll(/\{([^{}]*)\}/g)].map((match) => match[1] ?? '').filter((name) => !PLACEHOLDERS.some((one) => one === name));
}

/** A running line's text as pieces: its words with the document's own filled in, and the page fields. */
export function runningParts(text: string, front: FrontMatter): RunningPart[] {
  const out: RunningPart[] = [];
  const say = (words: string) => {
    if (words === '') { return; }
    const last = out.at(-1);
    if (last !== undefined && 'text' in last) { out[out.length - 1] = { text: last.text + words }; } else { out.push({ text: words }); }
  };
  let at = 0;
  for (const match of text.matchAll(/\{(\w+)\}/g)) {
    const name = PLACEHOLDERS.find((one) => one === match[1]);
    if (name === undefined) { continue; }
    say(text.slice(at, match.index));
    at = match.index + match[0].length;
    if (name === 'page' || name === 'pages') { out.push({ field: name }); } else { say(front[name] ?? ''); }
  }
  say(text.slice(at));
  return out;
}
