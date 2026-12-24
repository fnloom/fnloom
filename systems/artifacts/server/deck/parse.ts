/**
 * A deck's source: Markdown slides in the Marp style, which models already write well, with the layouts our own.
 *
 * - **Front matter** (optional, YAML between `---` lines at the very top): `title`, `author`, `date`, `theme`
 *   (one of DECK_THEMES; default light), `size` (`16:9` or `4:3`; default 16:9); the look over the theme:
 *   `accent`, `text` and `titleColor` (#rrggbb; titles are in the accent without one), `background` (#rrggbb or
 *   `gradient:#a,#b`), `font` and `headingFont` (one of DECK_FONTS), `scale` (small, normal, large); and the brand on
 *   every slide: `footer`, `numbers` (default true), `logo` (a resource uri), `logoAt` (a corner; default top-right), `skipTitle` (not on title slides; default true).
 * - **Slides** are separated by a line that is only `---` (outside code fences). The front matter's own lines don't count.
 * - **Directives** are HTML comments on their own lines inside a slide:
 *   - `<!-- slide: goals -->` the slide's stable id (lowercase letters, digits and dashes, unique in the deck). Slides
 *     without one are given one on every save (from their first heading, else `s<n>`), so ops can address them.
 *   - `<!-- layout: two-column -->` one of `title`, `content` (the default), `two-column`, `section`, `image`, `quote`,
 *     `blank`.
 *   - `<!-- notes: what to say -->` speaker notes (may span lines); never drawn on the slide.
 *   - `<!-- background: #0f172a -->` (a colour, `gradient:#a,#b` or a picture's resource uri), `<!-- dim: 0.4 -->`
 *     (darkens a picture background), `<!-- color: #ffffff -->` (the slide's text) and `<!-- align: center -->`.
 *   - `<!-- column -->` where a two- or three-column or comparison slide's next column starts.
 *   - In the body (kept in `markdown`, read by the renderers): `<!-- box: accent -->` … `<!-- /box -->` a filled panel,
 *     `<!-- table: striped -->` the look of the next table; `> [!note]` callouts; `![bg right:40%](…)` picture placement.
 * - **The body** is the Markdown documents read: GFM, `$` maths, ```mermaid and ```widget fences, pictures as hub
 *   resources. A first heading is the slide's title.
 */
import type { Heading } from 'mdast';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import {
  DECK_FONTS, DECK_SCALES, DECK_THEMES, LOGO_CORNERS, SLIDE_ALIGNS, hexColor, readDim, readFill, readSlideBackground,
  type DeckFont, type DeckScale, type DeckTheme, type LogoCorner, type SlideAlign,
} from '../../shared/deck-look.ts';
import { readWidgetFence } from '../../shared/embeds.ts';
import { parseSlide, plainText, walkTree, wordCount } from '../markdown/parse.ts';

/** The layouts a slide may have. */
export const DECK_LAYOUTS = ['title', 'content', 'two-column', 'section', 'image', 'quote', 'blank', 'three-column', 'comparison', 'big-number', 'agenda', 'title-image'] as const;
export type DeckLayout = (typeof DECK_LAYOUTS)[number];
/** The layouts whose body is split into columns at <!-- column --> lines, and how many columns each has. */
export const COLUMN_LAYOUTS: Readonly<Partial<Record<DeckLayout, number>>> = { 'two-column': 2, 'three-column': 3, comparison: 2 };
export { DECK_FONTS, DECK_SCALES, DECK_THEMES, LOGO_CORNERS, type DeckFont, type DeckScale, type DeckTheme, type LogoCorner };
/** The slide shapes a deck may have. */
export const DECK_SIZES = ['16:9', '4:3'] as const;
export type DeckSize = (typeof DECK_SIZES)[number];

/** A slide id: lowercase letters, digits and dashes. */
export const SLIDE_ID = /^[a-z0-9][a-z0-9-]{0,59}$/;

/** What a deck's front matter sets. */
export interface DeckFront {
  readonly title?: string;
  readonly author?: string;
  readonly date?: string;
  readonly theme: DeckTheme;
  readonly size: DeckSize;
  readonly accent?: string;
  readonly background?: string;
  readonly text?: string;
  /** The titles' colour, when it isn't the accent. */
  readonly titleColor?: string;
  readonly font?: DeckFont;
  readonly headingFont?: DeckFont;
  readonly scale?: DeckScale;
  /** The brand on every slide. */
  readonly footer?: string;
  readonly numbers: boolean;
  readonly logo?: string;
  readonly logoAt: LogoCorner;
  readonly skipTitle: boolean;
}

/** A slide's own look, from its directives. */
export interface SlideStyle {
  /** A colour, `gradient:#a,#b` or a picture's resource uri. */
  readonly background?: string;
  readonly dim?: number;
  readonly color?: string;
  readonly align?: SlideAlign;
}

/** The directives a slide's look is set by. */
export const STYLE_DIRECTIVES = ['background', 'dim', 'color', 'align'] as const;
export type StyleDirective = (typeof STYLE_DIRECTIVES)[number];

/** A directive comment found in a slide. */
export interface Directive {
  readonly kind: 'slide' | 'layout' | 'notes' | 'column' | StyleDirective;
  readonly value: string;
  /** Where it starts and ends in the deck source (the end includes its line break). */
  readonly start: number;
  readonly end: number;
  /** Its 1-based line in the deck source. */
  readonly line: number;
}

/** One slide. */
export interface Slide {
  /** 0-based place in the deck. */
  readonly index: number;
  readonly id: string;
  /** Whether the id was written in the source (else it is the one a save will give it). */
  readonly idGiven: boolean;
  readonly layout: DeckLayout;
  /** A layout directive's value that isn't one of ours. */
  readonly badLayout?: string;
  /** Its own background, dimming, text colour and alignment. */
  readonly style: SlideStyle;
  /** Style directives whose values can't be read: what is wrong, and the directive's line. */
  readonly styleProblems: ReadonlyArray<{ message: string; line: number }>;
  /** The first heading's text, or empty. */
  readonly title: string;
  /** The body without the slide, layout, notes and style directives (column, box and table markers kept). */
  readonly markdown: string;
  readonly notes: string;
  /** The 1-based line of the slide's first text in the deck source. */
  readonly line: number;
  readonly words: number;
  /** Diagrams, widgets and pictures. */
  readonly embeds: number;
  /** Where the slide's text starts and ends in the deck source (between its separators). */
  readonly start: number;
  readonly end: number;
  /** The slide's text with its slide, layout and notes directives blanked to empty lines, so lines still match. */
  readonly body: string;
  /** The 1-based line `body` starts at in the deck source. */
  readonly bodyLine: number;
  readonly directives: readonly Directive[];
}

/** A deck as parsed. */
export interface ParsedDeck {
  readonly front: DeckFront;
  readonly frontProblems: string[];
  readonly slides: Slide[];
}

/** Where a deck's parts are: the front matter's end, each slide's range and the separator lines between them. */
export interface DeckSplit {
  /** The YAML between the front matter's lines, when there is front matter. */
  readonly yaml?: string;
  /** Where the YAML starts and ends (inside the `---` lines). */
  readonly yamlStart: number;
  readonly yamlEnd: number;
  /** Where the body starts (0 without front matter). */
  readonly frontEnd: number;
  readonly parts: Array<{ start: number; end: number }>;
  /** The separator line after each part but the last: its start and end (with its line break). */
  readonly seps: Array<{ start: number; end: number }>;
}

/** The lines of a text with their offsets (each end is before its line break; `next` after it). */
function linesOf(text: string, from = 0, to = text.length): Array<{ start: number; end: number; next: number; text: string }> {
  const lines: Array<{ start: number; end: number; next: number; text: string }> = [];
  let at = from;
  while (at < to) {
    const nl = text.indexOf('\n', at);
    const end = nl < 0 || nl >= to ? to : nl;
    const next = nl < 0 || nl >= to ? to : nl + 1;
    lines.push({ start: at, end, next, text: text.slice(at, end).replace(/\r$/, '') });
    at = next;
  }
  return lines;
}

/** Tracks whether lines are inside a fenced code block. */
class Fences {
  #open: { char: string; length: number } | undefined;

  /** Feed a line; whether it is inside (or opens or closes) a fence. */
  inFence(line: string): boolean {
    const match = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    const fence = match?.[1] ?? '';
    const rest = match?.[2] ?? '';
    if (this.#open !== undefined) {
      if (fence.charAt(0) === this.#open.char && fence.length >= this.#open.length && rest.trim() === '') { this.#open = undefined; }
      return true;
    }
    if (fence !== '') {
      this.#open = { char: fence.charAt(0), length: fence.length };
      return true;
    }
    return false;
  }
}

/** Split a deck into its front matter and slides. */
export function splitDeck(source: string): DeckSplit {
  const lines = linesOf(source);
  let frontEnd = 0;
  let yaml: string | undefined;
  let yamlStart = 0;
  let yamlEnd = 0;
  let first = 0;
  if (lines[0]?.text.trimEnd() === '---') {
    const close = lines.findIndex((line, index) => index > 0 && line.text.trimEnd() === '---');
    if (close > 0) {
      yamlStart = lines[0].next;
      yamlEnd = lines[close]?.start ?? yamlStart;
      yaml = source.slice(yamlStart, yamlEnd);
      frontEnd = lines[close]?.next ?? source.length;
      first = close + 1;
    }
  }
  const parts: Array<{ start: number; end: number }> = [];
  const seps: Array<{ start: number; end: number }> = [];
  const fences = new Fences();
  let start = frontEnd;
  for (const line of lines.slice(first)) {
    if (fences.inFence(line.text)) { continue; }
    if (line.text.trimEnd() === '---') {
      parts.push({ start, end: line.start });
      seps.push({ start: line.start, end: line.next });
      start = line.next;
    }
  }
  parts.push({ start, end: source.length });
  return { ...(yaml === undefined ? {} : { yaml }), yamlStart, yamlEnd, frontEnd, parts, seps };
}

const Fields = z.record(z.string(), z.unknown());

/** A string field of front matter, when it is one. */
function textOf(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim() !== '') { return value.trim(); }
  if (value instanceof Date) { return value.toISOString().slice(0, 10); }
  if (typeof value === 'number') { return String(value); }
  return undefined;
}

/** One of some names, or a problem saying which it must be. */
function oneOf<T extends string>(fields: Record<string, unknown>, key: string, names: readonly T[], problems: string[]): T | undefined {
  const value = fields[key];
  if (value === undefined || value === null) { return undefined; }
  const found = names.find((one) => one === value);
  if (found === undefined) { problems.push(`front matter \`${key}\` must be ${names.join(', ')}.`); }
  return found;
}

/** A yes or no of front matter (YAML true/false), or a problem. */
function yesNo(fields: Record<string, unknown>, key: string, problems: string[]): boolean | undefined {
  const value = fields[key];
  if (value === undefined || value === null) { return undefined; }
  if (typeof value === 'boolean') { return value; }
  problems.push(`front matter \`${key}\` must be true or false.`);
  return undefined;
}

/** The look and brand keys of front matter (colours, fonts, scale, footer, numbers, logo). */
function readLookFields(fields: Record<string, unknown>, problems: string[]): Omit<DeckFront, 'title' | 'author' | 'date' | 'theme' | 'size'> {
  const color = (key: string): string | undefined => {
    const text = textOf(fields[key]);
    if (text === undefined) { return undefined; }
    const hex = hexColor(text);
    if (hex === undefined) { problems.push(`front matter \`${key}\` must be a colour like #1d4ed8 (in quotes).`); }
    return hex;
  };
  const accent = color('accent');
  const text = color('text');
  const titleColor = color('titleColor');
  const backgroundText = textOf(fields['background']);
  const background = backgroundText === undefined ? undefined : readFill(backgroundText) === undefined ? undefined : backgroundText;
  if (backgroundText !== undefined && background === undefined) { problems.push('front matter `background` must be a colour like #0f172a or a gradient like gradient:#0f172a,#1e3a8a (in quotes).'); }
  const font = oneOf(fields, 'font', DECK_FONTS, problems);
  const headingFont = oneOf(fields, 'headingFont', DECK_FONTS, problems);
  const scale = oneOf(fields, 'scale', DECK_SCALES, problems);
  const footer = textOf(fields['footer']);
  const logo = textOf(fields['logo']);
  const logoAt = oneOf(fields, 'logoAt', LOGO_CORNERS, problems);
  const numbers = yesNo(fields, 'numbers', problems);
  const skipTitle = yesNo(fields, 'skipTitle', problems);
  return {
    ...(accent === undefined ? {} : { accent }), ...(background === undefined ? {} : { background }), ...(text === undefined ? {} : { text }), ...(titleColor === undefined ? {} : { titleColor }),
    ...(font === undefined ? {} : { font }), ...(headingFont === undefined ? {} : { headingFont }), ...(scale === undefined ? {} : { scale }),
    ...(footer === undefined ? {} : { footer }), ...(logo === undefined ? {} : { logo }),
    numbers: numbers ?? true, logoAt: logoAt ?? 'top-right', skipTitle: skipTitle ?? true,
  };
}

/** Read a deck's front matter. */
export function readDeckFront(yaml: string | undefined): { front: DeckFront; problems: string[] } {
  const fallback: DeckFront = { theme: 'light', size: '16:9', numbers: true, logoAt: 'top-right', skipTitle: true };
  if (yaml === undefined) { return { front: fallback, problems: [] }; }
  let data: unknown;
  try {
    data = parseYaml(yaml);
  } catch (error) {
    return { front: fallback, problems: [`The front matter is not valid YAML: ${error instanceof Error ? error.message.split('\n')[0] ?? '' : String(error)}`] };
  }
  if (data === null || data === undefined) { return { front: fallback, problems: [] }; }
  const parsed = Fields.safeParse(data);
  if (!parsed.success || Array.isArray(data)) { return { front: fallback, problems: ['The front matter must be key: value lines (title, author, date, theme, size, accent, background, text, titleColor, font, headingFont, scale, footer, numbers, logo, logoAt, skipTitle).'] }; }
  const fields = parsed.data;
  const problems: string[] = [];
  const theme = DECK_THEMES.find((one) => one === fields['theme']);
  // YAML reads 16:9 as text, but a bare 4:3 may come as a number of minutes in YAML 1.1; read both as text
  const sizeText = typeof fields['size'] === 'number' ? undefined : textOf(fields['size']);
  const size = DECK_SIZES.find((one) => one === sizeText);
  if (fields['theme'] !== undefined && theme === undefined) { problems.push(`front matter \`theme\` must be ${DECK_THEMES.join(', ')}.`); }
  if (fields['size'] !== undefined && size === undefined) { problems.push('front matter `size` must be "16:9" or "4:3" (in quotes).'); }
  const title = textOf(fields['title']);
  const author = textOf(fields['author']);
  const date = textOf(fields['date']);
  const look = readLookFields(fields, problems);
  return {
    front: { ...(title === undefined ? {} : { title }), ...(author === undefined ? {} : { author }), ...(date === undefined ? {} : { date }), theme: theme ?? 'light', size: size ?? '16:9', ...look },
    problems,
  };
}

/** The directives of a piece of text (a slide), outside code fences; offsets are added to `base`, lines to `baseLine`. */
export function directivesOf(text: string, base = 0, baseLine = 1): Directive[] {
  const found: Directive[] = [];
  const lines = linesOf(text);
  const fences = new Fences();
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined || fences.inFence(line.text)) { continue; }
    if (!line.text.trimStart().startsWith('<!--')) { continue; }
    // a comment may span lines: gather up to the line that closes it
    let last = index;
    while (last < lines.length && !(lines[last]?.text.includes('-->') ?? false)) { last += 1; }
    const end = lines[Math.min(last, lines.length - 1)];
    if (end === undefined) { continue; }
    const whole = text.slice(line.start, end.end).trim();
    const inner = /^<!--([\s\S]*?)-->$/.exec(whole)?.[1];
    if (inner === undefined) { continue; }
    const named = /^\s*(slide|layout|notes|background|dim|color|align)\s*:\s*([\s\S]*?)\s*$/.exec(inner);
    const kind = named === null ? (/^\s*column\s*$/.test(inner) ? 'column' : undefined) : named[1];
    if (kind === 'slide' || kind === 'layout' || kind === 'notes' || kind === 'column' || kind === 'background' || kind === 'dim' || kind === 'color' || kind === 'align') {
      found.push({ kind, value: named?.[2] ?? '', start: base + line.start, end: base + end.next, line: baseLine + index });
    }
    index = last;
  }
  return found;
}

/** A slide id made from a title: lowercase words joined by dashes. */
export function slugOf(title: string): string {
  return title.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
}

/** The number of lines before an offset, plus one. */
function lineAt(source: string, offset: number): number {
  let count = 1;
  for (let at = source.indexOf('\n'); at >= 0 && at < offset; at = source.indexOf('\n', at + 1)) { count += 1; }
  return count;
}

/** Blank `ranges` of a text (given in the text's own offsets) to empty lines, keeping its line breaks. */
function blank(text: string, ranges: ReadonlyArray<{ start: number; end: number }>): string {
  let out = text;
  for (const range of [...ranges].sort((a, b) => b.start - a.start)) {
    const cut = out.slice(range.start, range.end);
    out = out.slice(0, range.start) + cut.replace(/[^\n]/g, '') + out.slice(range.end);
  }
  return out;
}

/** Cut `ranges` out of a text (its own offsets). */
function cut(text: string, ranges: ReadonlyArray<{ start: number; end: number }>): string {
  let out = text;
  for (const range of [...ranges].sort((a, b) => b.start - a.start)) { out = out.slice(0, range.start) + out.slice(range.end); }
  return out;
}

/** The text of a slide's Markdown: no leading blank lines, no trailing space. */
export function tidy(markdown: string): string {
  return markdown.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd();
}

/** A slide's title, word count and embeds from its Markdown. */
function readBody(markdown: string): { title: string; words: number; embeds: number } {
  const doc = parseSlide(markdown);
  const heading = doc.tree.children.find((node): node is Heading => node.type === 'heading');
  let embeds = 0;
  for (const node of walkTree(doc.tree)) {
    if ((node.type === 'code' && (node.lang === 'mermaid' || node.lang === 'widget')) || node.type === 'image') { embeds += 1; }
  }
  return { title: heading === undefined ? '' : plainText(heading).trim(), words: wordCount(plainText(doc.tree)), embeds };
}

/** A slide's look from its style directives (the last of each wins), and what can't be read. */
export function styleOf(directives: readonly Directive[]): { style: SlideStyle; problems: Array<{ message: string; line: number }> } {
  const problems: Array<{ message: string; line: number }> = [];
  let style: SlideStyle = {};
  for (const one of directives) {
    const value = one.value.trim();
    if (one.kind === 'background') {
      if (readSlideBackground(value) === undefined) { problems.push({ message: `"${value}" is not a background: use a colour (#0f172a), a gradient (gradient:#0f172a,#1e3a8a) or a picture's resource uri (hub://…).`, line: one.line }); } else { style = { ...style, background: value }; }
    } else if (one.kind === 'dim') {
      const dim = readDim(value);
      if (dim === undefined) { problems.push({ message: `"${value}" is not a dim: use a number from 0 to 0.9 (0.4) or a percentage (40%).`, line: one.line }); } else { style = { ...style, dim }; }
    } else if (one.kind === 'color') {
      const color = hexColor(value);
      if (color === undefined) { problems.push({ message: `"${value}" is not a colour: use #rrggbb (#ffffff).`, line: one.line }); } else { style = { ...style, color }; }
    } else if (one.kind === 'align') {
      const align = SLIDE_ALIGNS.find((side) => side === value);
      if (align === undefined) { problems.push({ message: `"${value}" is not an alignment: use left or center.`, line: one.line }); } else { style = { ...style, align }; }
    }
  }
  return { style, problems };
}

/** Parse a deck: its front matter and slides, each with its id (given, or the one a save will give it). */
export function parseDeck(source: string): ParsedDeck {
  const split = splitDeck(source);
  const { front, problems } = readDeckFront(split.yaml);
  const raw = split.parts.map((part, index) => {
    const text = source.slice(part.start, part.end);
    const firstLine = lineAt(source, part.start);
    const directives = directivesOf(text, part.start, firstLine);
    const local = directives.filter((one) => one.kind !== 'column').map((one) => ({ start: one.start - part.start, end: one.end - part.start }));
    const markdown = tidy(cut(text, local));
    const given = directives.find((one) => one.kind === 'slide')?.value.trim();
    const layoutText = directives.find((one) => one.kind === 'layout')?.value.trim();
    const layout = DECK_LAYOUTS.find((one) => one === layoutText);
    const notes = directives.filter((one) => one.kind === 'notes').map((one) => one.value.trim()).join('\n\n');
    const firstText = text.search(/\S/);
    return {
      index, part, text, directives, markdown, given: given === '' ? undefined : given, layout, layoutText, notes, styled: styleOf(directives),
      line: firstText < 0 ? firstLine : lineAt(source, part.start + firstText), firstLine, ...readBody(markdown),
    };
  });
  // ids: the given ones, then one for each slide without, unique among them all
  const taken = new Set(raw.map((one) => one.given).filter((id): id is string => id !== undefined));
  const slides = raw.map((one): Slide => {
    let id = one.given;
    if (id === undefined) {
      const base = slugOf(one.title) || `s${String(one.index + 1)}`;
      id = base;
      for (let n = 2; taken.has(id); n += 1) { id = `${base}-${String(n)}`; }
      taken.add(id);
    }
    return {
      index: one.index, id, idGiven: one.given !== undefined, layout: one.layout ?? 'content',
      ...(one.layoutText !== undefined && one.layout === undefined ? { badLayout: one.layoutText } : {}),
      style: one.styled.style, styleProblems: one.styled.problems,
      title: one.title, markdown: one.markdown, notes: one.notes, line: one.line, words: one.words, embeds: one.embeds,
      start: one.part.start, end: one.part.end,
      body: blank(one.text, one.directives.filter((d) => d.kind !== 'column').map((d) => ({ start: d.start - one.part.start, end: d.end - one.part.start }))),
      bodyLine: one.firstLine, directives: one.directives,
    };
  });
  return { front, frontProblems: problems, slides };
}

/** Give every slide without an id the id it is addressed by, as a directive on its first line. Idempotent. */
export function normalizeDeck(source: string): string {
  const deck = parseDeck(source);
  let out = source;
  for (const slide of [...deck.slides].reverse()) {
    if (slide.idGiven) { continue; }
    const text = source.slice(slide.start, slide.end);
    const firstText = text.search(/\S/);
    const lineStart = firstText < 0 ? text.length : text.lastIndexOf('\n', firstText) + 1;
    const at = slide.start + lineStart;
    const before = at > 0 && out[at - 1] !== '\n' ? '\n' : '';
    out = `${out.slice(0, at)}${before}<!-- slide: ${slide.id} -->\n${out.slice(at)}`;
  }
  return out;
}

/** What search reads of a deck: its title, each slide's text and notes, and widget titles. */
export function deckText(source: string): string {
  const deck = parseDeck(source);
  const parts: string[] = deck.front.title === undefined ? [] : [deck.front.title];
  for (const slide of deck.slides) {
    const doc = parseSlide(slide.markdown);
    parts.push(plainText(doc.tree));
    for (const node of walkTree(doc.tree)) {
      if (node.type === 'code' && node.lang === 'widget') {
        const read = readWidgetFence(node.value);
        if (read.ok) { parts.push('widget' in read.embed ? read.embed.title ?? read.embed.widget : read.embed.title ?? ''); }
      }
    }
    if (slide.notes !== '') { parts.push(slide.notes); }
  }
  return parts.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** A deck's outline: its look and each slide's id, layout, title, words, whether it has notes, and its embeds. */
export function deckOutline(source: string): { title?: string; theme: DeckTheme; size: DeckSize; slides: Array<{ n: number; id: string; layout: DeckLayout; title: string; words: number; notes: boolean; embeds: number }> } {
  const deck = parseDeck(source);
  return {
    ...(deck.front.title === undefined ? {} : { title: deck.front.title }), theme: deck.front.theme, size: deck.front.size,
    slides: deck.slides.map((slide) => ({ n: slide.index + 1, id: slide.id, layout: slide.layout, title: slide.title, words: slide.words, notes: slide.notes !== '', embeds: slide.embeds })),
  };
}
