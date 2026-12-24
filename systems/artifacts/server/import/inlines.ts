/**
 * A paragraph's inlines as Markdown's: runs with the same look become one span, however many pieces the file keeps
 * them in, with the spaces at its ends outside it; links that lead somewhere, notes and equations as our documents
 * write them. What the format has no way to say (an underline, a picture's own link) is left out and reported.
 */
import type { PhrasingContent } from 'mdast';
import { contrast } from '../../shared/deck-look.ts';
import type { CommentsMode, ReportBuilder } from './report.ts';
import { raw } from './markdown.ts';
import { LEAD, type Written } from './refs.ts';
import type { Inline, PicturePlace, RunLook } from './tree.ts';

/** What writing a tree's inlines needs to know of the whole of it. */
export interface InlineContext {
  readonly report: ReportBuilder;
  readonly comments: CommentsMode;
  /** The document's accent, which a run in the same colour follows. */
  readonly accent: string | undefined;
  /** The width of the text, in points. */
  readonly textWidth: number;
  readonly pictureUri: (id: string) => string | undefined;
  /** The heading id a link inside the file leads to, or undefined when nothing we write has it. */
  readonly target: (anchor: string) => string | undefined;
  /** A link inside the file as a reference or citation of ours, when that says what its words do; `before` is the text it follows. */
  readonly refer: (link: string, words: string, before: string) => Written | undefined;
  /** A line with its citations each one run. */
  readonly gather: (inlines: readonly Inline[]) => readonly Inline[];
  /** The name a note is written with (`[^2]`), or undefined when the file has no such note. */
  readonly note: (id: string) => string | undefined;
  /** For a slide: Markdown only, without the directives and braces documents have for colours and sizes. */
  readonly slide?: true;
}

/** Where inlines stand: a cell and a heading are one line, and a cell's pictures take no attributes. */
export type InlinePlace = 'text' | 'heading' | 'cell';

/** The least a colour must stand out from white paper to be kept (white text stood on a dark ground we don't keep). */
const LEAST_CONTRAST = 1.6;
/** The most of a link that is kept. */
const MAX_LINK = 2_000;

type Mark = 'link' | 'mark' | 'color' | 'bold' | 'italic' | 'strike';
/** The order spans nest in, the outermost first. */
const MARKS: readonly Mark[] = ['link', 'mark', 'color', 'bold', 'italic', 'strike'];

/** A piece of a line: words with their marks, or something that is no words. */
interface Words {
  readonly text: string;
  readonly code?: true;
  readonly marks: Readonly<Partial<Record<Mark, string>>>;
}
type Piece = Words | { readonly node: PhrasingContent[] };

/** The digits and signs that have a small character of their own, each with it. */
const small = (made: string) => new Map(Array.from('0123456789+-=()', (char, index) => [char, made.charAt(index)]));
const SUB = small('₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎');
const SUP = small('⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾');

/** Raised or lowered words: as the characters made for it, else as maths (an ordinal's letters read as well on the line). */
function shifted(text: string, look: RunLook): { text: string } | { tex: string } {
  const [table, sign] = look.sub === true ? [SUB, '_'] as const : [SUP, '^'] as const;
  const words = text.trim();
  if (Array.from(words).every((char) => table.has(char))) { return { text: Array.from(text, (char) => table.get(char) ?? char).join('') }; }
  if (/^(?:st|nd|rd|th|e|er|o|a|®|™|©)$/i.test(words) || !/^[A-Za-z0-9+\-=()., ]{1,40}$/.test(words)) { return { text }; }
  return { tex: `${sign}{\\text{${words}}}` };
}

/** Words without what no text shows, on one line. */
export function cleanText(text: string): string {
  // eslint-disable-next-line no-control-regex -- control characters are what is taken out
  return text.replace(/[\t\n\v\f\r]+/g, ' ').replace(/[\u0000-\u001f\u007f\u00ad\ufeff\ufffe\uffff]/g, '').replace(/ {2,}/g, ' ');
}

/** Where a link leads, when it is somewhere a document can link to. */
function linkOf(link: string, context: InlineContext): string | undefined {
  const url = link.trim();
  if (url.startsWith('#')) { const id = context.target(url.slice(1)); return id === undefined ? undefined : `#${id}`; }
  // eslint-disable-next-line no-control-regex -- a control character has no place in a link
  if (url.length > MAX_LINK || /[\u0000-\u001f\u007f]/.test(url)) { return undefined; }
  if (/^www\./i.test(url)) { return `https://${url}`; }
  return /^(?:https?:\/\/|mailto:|tel:)/i.test(url) ? url.replaceAll(' ', '%20') : undefined;
}

/** A width as a part of the text's: whole percents, 100 at most. */
function percent(width: number, of: number): string {
  return `${String(Math.min(100, Math.max(1, Math.round((width / of) * 100))))}%`;
}

/** Alt text without the words Word adds to what it guessed. */
function altOf(place: PicturePlace): string {
  return cleanText(place.alt ?? '').replace(/\s*(?:Description automatically generated.*|AI-generated content may be incorrect\.?)$/i, '').trim();
}

/** What a picture is written with beside its size. */
export interface PictureExtra {
  readonly align?: 'center' | 'right' | undefined;
  readonly caption?: { readonly text: string; readonly numbered: boolean; readonly id?: string | undefined } | undefined;
}

/** A picture where it stands. */
export function pictureNodes(place: PicturePlace, context: InlineContext, where: InlinePlace, extra: PictureExtra = {}): PhrasingContent[] {
  const uri = context.pictureUri(place.picture);
  const alt = altOf(place);
  if (uri === undefined) {
    context.report.add('dropped', 'picture', { how: 'could not be kept' });
    return alt === '' ? [] : [{ type: 'emphasis', children: [{ type: 'text', value: alt }] }];
  }
  if (place.link !== undefined) { context.report.add('dropped', 'link', { how: 'on a picture, which stays' }); }
  const { caption } = extra;
  const attributes = where === 'cell' || context.slide === true ? [] : [
    ...(place.width === undefined || place.width <= 0 ? [] : [`width=${percent(place.width, context.textWidth)}`]),
    ...(place.float !== undefined ? [`float=${place.float}`] : extra.align === undefined ? [] : [`align=${extra.align}`]),
    ...(caption === undefined || caption.numbered ? [] : ['.unnumbered']), ...(caption?.id === undefined ? [] : [`#${caption.id}`]),
  ];
  // a caption shows only on a picture with attributes when nothing else in the document has any
  if (caption !== undefined && attributes.length === 0 && context.slide !== true) { attributes.push('width=100%'); }
  return [{ type: 'image', url: uri, alt, ...(caption === undefined ? {} : { title: caption.text }) }, ...(attributes.length === 0 ? [] : [raw(`{${attributes.join(' ')}}`)])];
}

/** An address or a link written out in the words: a link, so nothing in it is read as Markdown. */
const WRITTEN = /\bhttps?:\/\/[^\s<>"]*[^\s<>".,;:!?'()[\]]|[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gi;

/** Words as text and the links written out in them. */
function textNodes(text: string, linked: boolean): PhrasingContent[] {
  if (linked) { return [{ type: 'text', value: text }]; }
  const nodes: PhrasingContent[] = [];
  let at = 0;
  for (const match of text.matchAll(WRITTEN)) {
    if (match.index > at) { nodes.push({ type: 'text', value: text.slice(at, match.index) }); }
    const [found] = match;
    nodes.push({ type: 'link', url: /^https?:/i.test(found) ? found : `mailto:${found}`, children: [{ type: 'text', value: found }] });
    at = match.index + found.length;
  }
  if (at < text.length) { nodes.push({ type: 'text', value: text.slice(at) }); }
  return nodes;
}

const isWords = (piece: Piece | undefined): piece is Words => piece !== undefined && 'text' in piece;
const isBlank = (piece: Piece | undefined): boolean => isWords(piece) && piece.text.trim() === '';

/** Blank runs take the marks both their neighbours share, so a bold sentence with a plain space in it is one span. */
function smoothed(pieces: readonly Piece[]): Piece[] {
  return pieces.map((piece, index) => {
    if (!isWords(piece) || !isBlank(piece)) { return piece; }
    const [before, after] = [pieces[index - 1], pieces[index + 1]];
    const marks = isWords(before) && isWords(after) ? Object.fromEntries(MARKS.flatMap((mark) => { const value = before.marks[mark]; return value !== undefined && value === after.marks[mark] ? [[mark, value]] : []; })) : {};
    return { text: piece.text, marks };
  });
}

/** Take the space off a span's ends: it stands outside the span. */
function hoisted(pieces: readonly Words[]): { before: string; inside: Words[]; after: string } {
  const inside = [...pieces];
  let before = '';
  let after = '';
  for (let first = inside[0]; first !== undefined; first = inside[0]) {
    const rest = first.text.trimStart();
    before += first.text.slice(0, first.text.length - rest.length);
    if (rest !== '') { inside[0] = { ...first, text: rest }; break; }
    inside.shift();
  }
  for (let last = inside.at(-1); last !== undefined; last = inside.at(-1)) {
    const rest = last.text.trimEnd();
    after = last.text.slice(rest.length) + after;
    if (rest !== '') { inside[inside.length - 1] = { ...last, text: rest }; break; }
    inside.pop();
  }
  return { before, inside, after };
}

function wrap(mark: Mark, value: string, children: PhrasingContent[]): PhrasingContent {
  switch (mark) {
    case 'link': return { type: 'link', url: value, children: children.flatMap((child) => child.type === 'link' ? child.children : [child]) };
    case 'mark': return { type: 'textDirective', name: 'mark', children };
    case 'color': return { type: 'textDirective', name: 'span', attributes: { color: value }, children };
    case 'bold': return { type: 'strong', children };
    case 'italic': return { type: 'emphasis', children };
    case 'strike': return { type: 'delete', children };
  }
}

/** Words as nodes, the spans from `depth` on: neighbours with the same mark share one. */
function spans(pieces: readonly Words[], depth: number, linked: boolean): PhrasingContent[] {
  const mark = MARKS[depth];
  if (mark === undefined) {
    const nodes: PhrasingContent[] = [];
    let text = '';
    const end = () => { if (text !== '') { nodes.push(...textNodes(cleanText(text), linked)); text = ''; } };
    for (const piece of pieces) {
      if (piece.code !== true) { text += piece.text; continue; }
      const last = nodes.at(-1);
      if (text === '' && last?.type === 'inlineCode') { last.value += piece.text; continue; }
      end();
      nodes.push({ type: 'inlineCode', value: piece.text });
    }
    end();
    return nodes;
  }
  const nodes: PhrasingContent[] = [];
  for (let from = 0; from < pieces.length;) {
    const value = pieces[from]?.marks[mark];
    let to = from + 1;
    while (to < pieces.length && pieces[to]?.marks[mark] === value) { to += 1; }
    const run = pieces.slice(from, to);
    if (value === undefined) { nodes.push(...spans(run, depth + 1, linked)); } else {
      const { before, inside, after } = hoisted(run);
      if (before !== '') { nodes.push({ type: 'text', value: ' ' }); }
      if (inside.length > 0) { nodes.push(wrap(mark, value, spans(inside, depth + 1, linked || mark === 'link'))); }
      if (after !== '') { nodes.push({ type: 'text', value: ' ' }); }
    }
    from = to;
  }
  return nodes;
}

/** Neighbouring text nodes as one, with no space at the line's ends or beside a break. */
function tidied(nodes: readonly PhrasingContent[]): PhrasingContent[] {
  const merged: PhrasingContent[] = [];
  for (const node of nodes) {
    const last = merged.at(-1);
    if (node.type === 'text' && last?.type === 'text') { last.value = `${last.value}${node.value}`.replace(/ {2,}/g, ' '); } else { merged.push(node.type === 'text' ? { ...node } : node); }
  }
  for (const [index, node] of merged.entries()) {
    if (node.type !== 'text') { continue; }
    if (index === 0 || merged[index - 1]?.type === 'break') { node.value = node.value.trimStart(); }
    if (index === merged.length - 1 || merged[index + 1]?.type === 'break') { node.value = node.value.trimEnd(); }
  }
  const kept = merged.filter((node) => node.type !== 'text' || node.value !== '');
  while (kept[0]?.type === 'break') { kept.shift(); }
  while (kept.at(-1)?.type === 'break') { kept.pop(); }
  return kept;
}

/** Runs in a row that lead to the same place in the file as one: a field's words may be several. */
function joinedLinks(inlines: readonly Inline[]): Inline[] {
  const out: Inline[] = [];
  for (const one of inlines) {
    const last = out.at(-1);
    if (one.kind === 'text' && last?.kind === 'text' && one.link !== undefined && one.link === last.link && /^(?:#|cite:)/.test(one.link)) { out[out.length - 1] = { ...last, text: last.text + one.text }; } else { out.push(one); }
  }
  return out;
}

/** The marks a run's look asks for, and what of it can't be written, reported. */
function marksOf(look: RunLook, link: string | undefined, context: InlineContext, where: InlinePlace): Partial<Record<Mark, string>> {
  const { report } = context;
  const url = link === undefined ? undefined : linkOf(link, context);
  // a citation whose source the file doesn't keep stays as its words
  if (link !== undefined && url === undefined && !link.startsWith('cite:')) { report.add('dropped', 'link', { how: 'not to a web address or a heading; the words are kept' }); }
  if (look.underline === true) { report.add('dropped', 'style', { how: 'underlines' }); }
  const marks = {
    ...(url === undefined ? {} : { link: url }), ...(look.bold === true ? { bold: 'bold' } : {}), ...(look.italic === true ? { italic: 'italic' } : {}), ...(look.strike === true ? { strike: 'strike' } : {}),
  };
  if (context.slide === true) {
    if (look.color !== undefined || look.highlight !== undefined) { report.add('dropped', 'style', { how: 'the colours of words' }); }
    return marks;
  }
  const pale = look.color !== undefined && contrast(look.color, '#ffffff') < LEAST_CONTRAST;
  // a cell's went with its fill, which is reported on its own
  if (pale && where !== 'cell') { report.add('dropped', 'style', { how: 'colours too pale for white paper' }); }
  const color = look.color === undefined || pale ? undefined : look.color === context.accent ? 'accent' : look.color;
  return {
    ...marks, ...(look.highlight === undefined ? {} : { mark: 'mark' }), ...(color === undefined || url !== undefined ? {} : { color }),
  };
}

/** An inline as words with marks, or as nodes of its own. */
function piecesOf(one: Inline, context: InlineContext, where: InlinePlace): Piece[] {
  switch (one.kind) {
    case 'text': {
      const look = one.look ?? {};
      const marks = marksOf(look, one.link, context, where);
      if (look.code === true) { const code = cleanText(one.text); return code.trim() === '' ? [{ text: ' ', marks }] : [{ text: code, code: true, marks }]; }
      if (look.sub !== true && look.sup !== true) { return [{ text: cleanText(one.text), marks }]; }
      const moved = shifted(cleanText(one.text), look);
      return 'tex' in moved ? [{ node: [{ type: 'inlineMath', value: moved.tex }] }] : [{ text: moved.text, marks }];
    }
    case 'break': return where === 'text' ? [{ node: [{ type: 'break' }] }] : [{ text: ' ', marks: {} }];
    case 'picture': return [{ node: pictureNodes(one, context, where) }];
    case 'note': { const name = context.note(one.note); return name === undefined ? [] : [{ node: [{ type: 'footnoteReference', identifier: name, label: name }] }]; }
    case 'comment': return [];
    case 'math': return one.tex.trim() === '' ? [] : [{ node: [{ type: 'inlineMath', value: mathLine(one.tex, where) }] }];
    case 'field':
      if (one.field === 'merge') { return [{ text: `«${cleanText(one.name)}»`, marks: marksOf(one.look ?? {}, undefined, context, where) }]; }
      context.report.add('dropped', 'field', { how: 'page numbers in the text' });
      return [];
  }
}

/** A line's inlines as Markdown's. */
export function phrasing(inlines: readonly Inline[], context: InlineContext, where: InlinePlace = 'text'): PhrasingContent[] {
  const pieces: Piece[] = [];
  const line = joinedLinks(context.gather(inlines));
  for (const one of line) {
    const last = pieces.at(-1);
    const written = one.kind === 'text' && one.link !== undefined ? context.refer(one.link, one.text, isWords(last) ? last.text : '') : undefined;
    if (written === undefined) { pieces.push(...piecesOf(one, context, where)); continue; }
    if (written.lead === true && isWords(last)) { pieces[pieces.length - 1] = { ...last, text: last.text.replace(LEAD, '') }; }
    pieces.push({ node: [written.node] });
  }
  const nodes: PhrasingContent[] = [];
  let words: Words[] = [];
  const end = () => { nodes.push(...spans(words, 0, false)); words = []; };
  for (const piece of smoothed(pieces)) {
    if (isWords(piece)) { if (piece.text !== '') { words.push(piece); } } else { end(); nodes.push(...piece.node); }
  }
  end();
  return tidied(nodes);
}

/** An equation on one line; in a cell a bar would end the cell. */
export function mathLine(tex: string, where: InlinePlace): string {
  const line = tex.replace(/\s*\n\s*/g, ' ').trim();
  return where === 'cell' ? line.replace(/\\\|/g, '\\Vert ').replaceAll('|', '\\vert ') : line;
}
