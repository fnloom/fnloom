/**
 * What a file's text refers to, written our way: a field that says "Figure 2" as `:ref[…]` with an id on the figure,
 * a citation as `:cite[…]` with its source in the front matter, and an equation beside its number as an equation with
 * an id. Words that say something else than a `:ref` would stay a link in those words.
 */
import type { PhrasingContent } from 'mdast';
import type { Author, Source } from '../../shared/sources.ts';
import { CITE } from './docx-refs.ts';
import { cleanText } from './inlines.ts';
import { blockText, inlineText, type Block, type Inline, type Table } from './tree.ts';

/** Something with an id that the text leads to. */
export interface Target {
  readonly id: string;
  readonly kind: 'heading' | 'figure' | 'table' | 'equation';
  /** What it says: a heading's words. */
  readonly words: string;
  /** Whether we number it. */
  readonly numbered: boolean;
}

/** How a link is written: its node, and whether the words before it (`Section`, `Equation`) are in it. */
export interface Written {
  readonly node: PhrasingContent;
  readonly lead?: true;
}

/** After a citation's key and place, when its words are part of the sentence: Smith (2004). */
const IN_TEXT = '\n';
/** What may stand before a number that `:ref` says itself. */
export const LEAD = /(?:\b(?:sections?|chapters?|equations?|eqn?s?\.?|figures?|figs?\.?|tables?|tab\.)|§)\s*$/i;
/** A label with its number and nothing after it. */
const LABEL = /^(?:figure|fig\.?|table|chart|picture|illustration|equation|eqn?\.?|abbildung|abb\.|tabelle|tab\.|bild|tableau|figura|tabla|tabella|figuur|tabel)\s*\(?\d+(?:[.-]\d+)*\)?$/i;
const NUMBER = /^\(?\d+(?:\.\d+)*\.?\)?$/;

const directive = (name: 'ref' | 'cite', words: string, inText = false): PhrasingContent => ({ type: 'textDirective', name, ...(inText ? { attributes: { class: 'text' } } : {}), children: [{ type: 'text', value: words }] });

/** A link to a place in the file as `:ref`, when that says what the link does. */
export function refOf(target: Target, words: string, before: string): Written | undefined {
  const said = cleanText(words).trim();
  if (target.numbered && NUMBER.test(said)) { return LEAD.test(before) ? { node: directive('ref', target.id), lead: true } : undefined; }
  const same = target.kind === 'heading' ? !target.numbered && said === target.words : target.numbered && LABEL.test(said);
  return same ? { node: directive('ref', target.id) } : undefined;
}

/** The sources a file keeps, and which of them its text cites. */
export class SourceBook {
  readonly #sources: ReadonlyMap<string, Source>;
  /** Our own files link a citation to its entry, whose bookmark is named after the key. */
  readonly #entries: ReadonlyMap<string, string>;
  readonly #cited = new Set<string>();
  #numbers = 0;

  constructor(sources: readonly Source[]) {
    this.#sources = new Map(sources.map((source) => [source.key, source]));
    this.#entries = new Map(sources.map(({ key }) => [`#${`source_${key.replace(/\W/g, '_')}`.slice(0, 40)}`, key]));
  }

  get empty(): boolean {
    return this.#sources.size === 0;
  }

  /** A line with each of our citations, brackets and all, as one run with a citation's link. */
  gathered(inlines: readonly Inline[]): readonly Inline[] {
    const keyOf = (one: Inline | undefined) => (one?.kind === 'text' && one.link !== undefined ? this.#entries.get(one.link) : undefined);
    if (this.empty || !inlines.some((one) => keyOf(one) !== undefined)) { return inlines; }
    const out: Inline[] = [];
    const words = (one: Inline | undefined) => (one?.kind === 'text' ? one.text : '');
    let rest = [...inlines];
    while (rest.length > 0) {
      const [here, ...after] = rest;
      if (here === undefined) { break; }
      if (keyOf(here) === undefined) { out.push(here); rest = after; continue; }
      const cited: Array<{ key: string; words: string }> = [];
      for (;;) {
        const key = keyOf(rest[0]);
        if (key === undefined) { break; }
        // one link may be several runs
        let said = '';
        while (keyOf(rest[0]) === key) { said += words(rest[0]); rest = rest.slice(1); }
        cited.push({ key, words: said });
        if (words(rest[0]).trim() !== ';' || keyOf(rest[1]) === undefined) { break; }
        rest = rest.slice(1);
      }
      const [first] = cited;
      const [before, next] = [out.at(-1), rest[0]];
      const list = cited.map(({ key, words: said }) => `${key}${placeIn(said)}`).join('; ');
      const opened = before?.kind === 'text' && before.link === undefined && /[([]$/.test(before.text);
      const closed = next?.kind === 'text' && next.link === undefined && /^[)\]]/.test(next.text);
      const text = cited.map((one) => one.words).join('; ');
      if (opened && closed) {
        out[out.length - 1] = { ...before, text: before.text.slice(0, -1) };
        rest = [{ ...next, text: next.text.slice(1) }, ...rest.slice(1)];
        out.push({ kind: 'text', text: `${before.text.slice(-1)}${text}${next.text.charAt(0)}`, link: `${CITE}${list}` });
      } else if (cited.length === 1 && first !== undefined && /[)\]]$/.test(first.words)) {
        out.push({ kind: 'text', text, link: `${CITE}${list}${IN_TEXT}` });
      } else { out.push({ kind: 'text', text }); }
    }
    return out;
  }

  /** A citation's link as `:cite`, when the file keeps all its sources. */
  cite(link: string, words: string): Written | undefined {
    const inText = link.endsWith(IN_TEXT);
    const list = link.slice(CITE.length, inText ? -IN_TEXT.length : undefined);
    const keys = list.split('; ').map((one) => one.split(', ')[0] ?? '');
    if (keys.some((key) => !this.#sources.has(key))) { return undefined; }
    for (const key of keys) { this.#cited.add(key); }
    if (/\[\d/.test(words)) { this.#numbers += 1; }
    return { node: directive('cite', list, inText) };
  }

  /** What the front matter says of them: the sources cited (all, when none is), and their style. */
  front(): { references?: Record<string, unknown>; citations?: 'numeric' } {
    const kept = [...this.#sources.values()].filter(({ key }) => this.#cited.size === 0 || this.#cited.has(key));
    if (kept.length === 0) { return {}; }
    return { references: Object.fromEntries(kept.map((source) => [source.key, fieldsOf(source)])), ...(this.#numbers * 2 > this.#cited.size ? { citations: 'numeric' as const } : {}) };
  }
}

/** Where in a source its citation's words point: `Smith, 2004, p. 3` → `, p. 3`. */
function placeIn(words: string): string {
  const place = /(?:\b\d{4}[a-z]?|n\.d\.(?:-?[a-z])?|^\[?\d+|\[\d+), ([^)\]]+)[)\]]?$/.exec(cleanText(words))?.[1];
  return place === undefined ? '' : `, ${place.replaceAll('–', '-').replaceAll(';', ',')}`;
}

/** A source as the front matter writes it. */
function fieldsOf({ authors, title, year, in: container, volume, issue, pages, publisher, url, doi, note }: Source): Record<string, unknown> {
  const name = (author: Author) => ('name' in author ? author.name : `${author.family}, ${author.given}`);
  // a comma in an organisation's name would part it into a family and a given name
  const simple = authors.every((author) => !('name' in author) || !/[,;]/.test(author.name));
  const number = (value: string | undefined) => (value !== undefined && /^[1-9]\d{0,8}$/.test(value) ? Number(value) : value);
  const fields = { author: authors.length === 0 ? undefined : simple ? authors.map(name).join('; ') : authors, title, year: number(year), in: container, volume: number(volume), issue: number(issue), pages, publisher, url, doi, note };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

/** An equation set beside its number in a table without lines, as Word users (and our own files) do: the equation, and the number's paragraph. */
export function numberedEquation(table: Table): { tex: string; anchors: readonly string[] } | undefined {
  const [row = [], more] = table.rows;
  const last = row.at(-1);
  if (more !== undefined || row.length < 2 || last === undefined || !/^\(\s*[\w.-]{1,8}\s*\)$/.test(blockText(last.blocks).trim())) { return undefined; }
  const filled = row.slice(0, -1).flatMap((cell) => cell.blocks).filter((block) => blockText([block]).trim() !== '');
  const [only] = filled;
  const tex = filled.length === 1 ? texIn(only) : undefined;
  return tex === undefined ? undefined : { tex, anchors: last.blocks.flatMap((block) => (block.kind === 'paragraph' ? block.anchors ?? [] : [])) };
}

/** The equation a block is, when it is nothing else. */
function texIn(block: Block | undefined): string | undefined {
  if (block?.kind === 'math') { return block.tex; }
  if (block?.kind !== 'paragraph') { return undefined; }
  const [only, more] = block.inlines.filter((one) => !(one.kind === 'text' && one.text.trim() === ''));
  return only?.kind === 'math' && more === undefined ? only.tex : undefined;
}

/** An id from the name a file has for a place, when someone chose it (Word's own are `_Ref123`), else from words. */
export function idFrom(anchors: readonly string[], words: string, kind: 'fig' | 'tbl' | 'eq'): string {
  const slug = (text: string) => text.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  const chosen = anchors.filter((anchor) => !anchor.startsWith('_')).map(slug).find((one) => /^[a-z]/.test(one));
  const said = slug(words);
  return chosen ?? `${kind}${said === '' ? '' : `-${said}`}`;
}

/** The plain words of a heading. */
export const headingWords = (inlines: readonly Inline[]) => cleanText(inlineText(inlines)).trim();
