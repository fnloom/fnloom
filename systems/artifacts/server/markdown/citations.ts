/**
 * Citations and the list of sources, in the two styles a document may pick, written here once so every format has the
 * same words. A list entry is inline Markdown (text, a slanted title, a link), so each exporter draws it as any other
 * line. Sources are listed by author in author-date, and in the order the text first cites them in numeric.
 */
import type { PhrasingContent } from 'mdast';
import type { Author, CitationStyle, Source } from '../../shared/sources.ts';

/** A piece of a citation or reference: its words, and the id of what it leads to. */
export interface Piece {
  readonly text: string;
  readonly target?: string;
}

/** One source in the list. */
export interface ListedSource {
  readonly key: string;
  /** The id citations lead to. */
  readonly id: string;
  /** Its number in brackets, in numeric. */
  readonly mark?: string;
  readonly text: PhrasingContent[];
}

/** One source a citation names, and where in it. */
export interface Cited {
  readonly key: string;
  readonly at?: string;
}

/** What `:cite[smith04, p. 3; lee10]` names. A comma goes before a place in the source, or before another key there is. */
export function readCitation(text: string, known: (key: string) => boolean): Cited[] {
  return text.split(';').flatMap((part): Cited[] => {
    const out: Array<{ key: string; at?: string }> = [];
    for (const piece of part.split(',').map((one) => one.trim()).filter((one) => one !== '')) {
      const key = piece.replace(/^[@#]/, '');
      const last = out.at(-1);
      if (last === undefined || known(key)) { out.push({ key }); } else { last.at = last.at === undefined ? piece : `${last.at}, ${piece}`; }
    }
    return out;
  });
}

const text = (value: string): PhrasingContent => ({ type: 'text', value });
const slanted = (value: string): PhrasingContent => ({ type: 'emphasis', children: [text(value)] });
const familyOf = (author: Author) => ('name' in author ? author.name : author.family);
/** Pages with an en dash between them. */
const dashed = (pages: string) => pages.replace(/(?<=\d)\s*[-–—]+\s*(?=\d)/g, '–');
/** Pages with "p." or "pp." before them, when they are only numbers. */
function pagesOf(pages: string): string {
  const said = dashed(pages);
  return !/^\d/.test(said) ? said : `${/[–,]/.test(said) ? 'pp.' : 'p.'} ${said}`;
}

function initials(given: string): string {
  return given.split(/\s+/).filter((name) => name !== '').map((name) => name.split('-').map((part) => `${Array.from(part)[0] ?? ''}.`).join('-')).join(' ');
}

/** Names in a row: "a", "a & b", "a, b, & c". */
function row(names: readonly string[], and: string, always: boolean): string {
  if (names.length < 2) { return names[0] ?? ''; }
  return `${names.slice(0, -1).join(', ')}${names.length > 2 || always ? ',' : ''} ${and} ${names.at(-1) ?? ''}`;
}

/** A sentence's end after text that may have one. */
const ended = (value: string) => (/[.?!…]$/.test(value) ? value : `${value}.`);

/** A title as a citation without an author names it: its first words. */
function shortTitle(source: Source): string {
  const words = (source.title ?? source.key).split(' ');
  return `“${words.slice(0, 5).join(' ').replace(/[,:;.]$/, '')}${words.length > 5 ? '…' : ''}”`;
}

/** Who a source is by, as a citation says it. */
function citedName(source: Source, and: string): string {
  const [first, second, ...more] = source.authors.map(familyOf);
  if (first === undefined) { return shortTitle(source); }
  return second === undefined ? first : more.length > 0 ? `${first} et al.` : `${first} ${and} ${second}`;
}

/** Where a source is on the web. */
function webOf({ doi, url }: Source): PhrasingContent[] {
  const address = doi === undefined ? url : `https://doi.org/${doi.replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, '')}`;
  if (address === undefined) { return []; }
  return [text(' '), /^https?:\/\//i.test(address) ? { type: 'link', url: address, children: [text(address)] } : text(ended(address))];
}

/** Whether what a source is in is a book: it has a publisher, and no volume as a journal has. */
const inBook = (source: Source) => source.publisher !== undefined && source.volume === undefined && source.issue === undefined;

/** An entry in author-date: Smith, J., & Lee, B. (2004). Title. *Journal*, 12(3), 45–67. */
function authorDate(source: Source, year: string): PhrasingContent[] {
  const names = row(source.authors.map((author) => ('name' in author ? author.name : `${author.family}, ${initials(author.given)}`)), '&', true);
  const { title, in: container, volume, issue, pages, publisher, note } = source;
  const named = title === undefined ? [] : [container === undefined ? slanted(title) : text(title), text(/[.?!…]$/.test(title) ? ' ' : '. ')];
  const out: PhrasingContent[] = names === '' ? [...named, text(`(${year}).`)] : [text(`${ended(names)} (${year}). `), ...named];
  if (names === '') { out.push(text(' ')); }
  if (container !== undefined) {
    const book = inBook(source);
    out.push(...(book ? [text('In ')] : []), slanted(container));
    const where = [...(volume === undefined && issue === undefined ? [] : [`${volume ?? ''}${issue === undefined ? '' : `(${issue})`}`]), ...(pages === undefined || book ? [] : [volume === undefined ? pagesOf(pages) : dashed(pages)])];
    out.push(text(`${book && pages !== undefined ? ` (${pagesOf(pages)})` : ''}${where.map((one) => `, ${one}`).join('')}. `));
  }
  if (publisher !== undefined) { out.push(text(`${ended(publisher)} `)); }
  if (note !== undefined) { out.push(text(`${ended(note)} `)); }
  return tidy([...out, ...webOf(source)]);
}

/** An entry in numeric: J. Smith and B. Lee, “Title,” *Journal*, vol. 12, no. 3, pp. 45–67, 2004. */
function numeric(source: Source): PhrasingContent[] {
  const names = row(source.authors.map((author) => ('name' in author ? author.name : `${initials(author.given)} ${author.family}`)), 'and', false);
  const { title, in: container, volume, issue, pages, publisher, year, note } = source;
  const out: PhrasingContent[] = [...(names === '' ? [] : [text(title === undefined ? names : `${names}, `)])];
  const rest: string[] = [];
  if (title !== undefined && container === undefined) { out.push(slanted(title)); }
  if (title !== undefined && container !== undefined) { out.push(text(`“${title}${/[?!]$/.test(title) ? '' : ','}” ${inBook(source) ? 'in ' : ''}`)); }
  if (container !== undefined) { out.push(slanted(container)); }
  if (volume !== undefined) { rest.push(`vol. ${volume}`); }
  if (issue !== undefined) { rest.push(`no. ${issue}`); }
  if (publisher !== undefined) { rest.push(publisher); }
  if (year !== undefined) { rest.push(year); }
  if (pages !== undefined) { rest.push(pagesOf(pages)); }
  out.push(text(`${rest.map((one) => `, ${one}`).join('')}. `));
  if (note !== undefined) { out.push(text(`${ended(note)} `)); }
  return tidy([...out, ...webOf(source)]);
}

/** Text nodes in a row as one, with one space between words and none at the end. */
function tidy(nodes: readonly PhrasingContent[]): PhrasingContent[] {
  const out: PhrasingContent[] = [];
  for (const node of nodes) {
    const last = out.at(-1);
    if (node.type === 'text' && last?.type === 'text') { last.value += node.value; } else { out.push(node.type === 'text' ? { ...node } : node); }
  }
  for (const node of out) { if (node.type === 'text') { node.value = node.value.replace(/ {2,}/g, ' ').replace(/\.\. /g, '. '); } }
  const last = out.at(-1);
  if (last?.type === 'text') { last.value = last.value.trimEnd(); }
  return out;
}

/** What a source is sorted by. */
const sortedBy = (source: Source) => [...source.authors.map(familyOf), source.authors.length === 0 ? source.title ?? '' : ''].join(' ').toLowerCase();

/** A document's citations, ready to write. */
export class Citations {
  readonly listed: readonly ListedSource[];
  readonly #sources: ReadonlyMap<string, Source>;
  readonly #style: CitationStyle;
  readonly #ids = new Map<string, string>();
  readonly #numbers = new Map<string, number>();
  /** Each source's year, with a letter where the same people have more than one that year. */
  readonly #years = new Map<string, string>();
  readonly #linked: boolean;

  /** `cited`: the keys the text cites, in order. `linked`: whether the list is shown, so citations can lead to it. `idOf` gives an id nothing else has. */
  constructor(sources: readonly Source[], style: CitationStyle, cited: readonly string[], linked: boolean, idOf: (key: string) => string) {
    this.#sources = new Map(sources.map((source) => [source.key, source]));
    this.#style = style;
    this.#linked = linked;
    const wanted = new Set(cited);
    // a document that cites nothing lists what it has read
    const inOrder = wanted.size === 0 ? [...sources] : [...wanted].flatMap((key) => { const source = this.#sources.get(key); return source === undefined ? [] : [source]; });
    const list = style === 'numeric' ? inOrder : inOrder.toSorted((a, b) => sortedBy(a).localeCompare(sortedBy(b), 'en') || (a.year ?? '').localeCompare(b.year ?? '') || (a.title ?? '').localeCompare(b.title ?? '', 'en'));
    const same = new Map<string, Source[]>();
    for (const source of list) { const name = `${citedName(source, '&')} ${source.year ?? 'n.d.'}`; same.set(name, [...(same.get(name) ?? []), source]); }
    for (const group of same.values()) {
      for (const [index, source] of group.entries()) {
        const year = source.year ?? 'n.d.';
        this.#years.set(source.key, group.length < 2 ? year : `${year}${source.year === undefined ? '-' : ''}${String.fromCharCode(97 + (index % 26))}`);
      }
    }
    for (const [index, source] of list.entries()) { this.#numbers.set(source.key, index + 1); this.#ids.set(source.key, idOf(source.key)); }
    this.listed = list.map((source, index) => ({
      key: source.key, id: this.#ids.get(source.key) ?? source.key, ...(style === 'numeric' ? { mark: `[${String(index + 1)}]` } : {}),
      text: style === 'numeric' ? numeric(source) : authorDate(source, this.#years.get(source.key) ?? 'n.d.'),
    }));
  }

  has(key: string): boolean {
    return this.#sources.has(key);
  }

  /** A citation's words: (Smith, 2004, p. 3; Lee, 2010) or [1, p. 3; 2]; `inText`: Smith (2004, p. 3) or Smith [1, p. 3], where the author is part of the sentence. */
  pieces(written: string, inText: boolean): Piece[] {
    const numbers = this.#style === 'numeric';
    const [open, close] = numbers ? ['[', ']'] : ['(', ')'];
    const cited = readCitation(written, (key) => this.has(key)).map(({ key, at }) => {
      const source = this.#sources.get(key);
      const id = this.#linked ? this.#ids.get(key) : undefined;
      const place = at === undefined ? '' : `, ${pagesOf(at)}`;
      if (source === undefined) { return { name: undefined, words: `${key}?${place}` }; }
      return { name: citedName(source, inText ? 'and' : '&'), words: `${numbers ? String(this.#numbers.get(key) ?? '') : this.#years.get(key) ?? ''}${place}`, ...(id === undefined ? {} : { target: id }) };
    });
    const to = (one: (typeof cited)[number], words: string): Piece => ({ text: words, ...('target' in one ? { target: one.target } : {}) });
    if (inText) {
      return cited.flatMap((one, index): Piece[] => [...(index === 0 ? [] : [{ text: index === cited.length - 1 ? ' and ' : ', ' }]), to(one, one.name === undefined ? `${open}${one.words}${close}` : `${one.name} ${open}${one.words}${close}`)]);
    }
    return [{ text: open }, ...cited.flatMap((one, index): Piece[] => [...(index === 0 ? [] : [{ text: numbers && cited.every(({ words }) => !words.includes(',')) ? ', ' : '; ' }]), to(one, numbers || one.name === undefined ? one.words : `${one.name}, ${one.words}`)]), { text: close }];
  }
}
