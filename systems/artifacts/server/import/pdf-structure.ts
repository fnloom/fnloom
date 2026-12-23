/**
 * What a PDF's pages say beyond the parser's reading of them, worked out from where each line stands: a PDF holds
 * words at places on pages, so its running lines, footnotes, small headings, captions and printed contents come out as
 * loose paragraphs, a paragraph over two pages as two, and a ruled table with a column for each gap between its rules.
 * This puts officeparser's pages right before they are read into the tree (`officeparser.ts`; the only other file that
 * knows its nodes). Every step moves or names what is there: no word is changed, and what it isn't sure of stays.
 */
import type { OfficeContentNode, TextFormatting } from 'officeparser';
import { cleanText } from './inlines.ts';
import type { RunningLine } from './tree.ts';

type NodeOf<Type extends OfficeContentNode['type']> = Extract<OfficeContentNode, { type: Type }>;
type Page = NodeOf<'page'>;
type Text = NodeOf<'text'>;
type Paragraph = NodeOf<'paragraph'>;
type Table = NodeOf<'table'>;
type Cell = NodeOf<'cell'>;

/** What the pages gave, put right. */
export interface PdfStructure {
  readonly content: OfficeContentNode[];
  readonly header?: RunningLine;
  readonly footer?: RunningLine;
  /** The first page shows neither. */
  readonly bareFirstPage: boolean;
  /** Pages with no words, only pictures. */
  readonly scanned: readonly number[];
  readonly toc: boolean;
  /** What the pages show that doesn't come over as it was. */
  readonly changed: PdfChanges;
  /** The size and font most words have, and the page's margins, in points. */
  readonly size?: number;
  readonly font?: string;
  readonly headingFont?: string;
  readonly headingColour?: string;
  readonly margins?: Margins;
}
/** The page each thing that doesn't come over as it was stands on, one entry a thing. */
export interface PdfChanges {
  /** Links to another place in the file, now plain text. */
  readonly links: readonly number[];
  /** Formulas, now their letters in a line. */
  readonly formulas: readonly number[];
  /** Pictures that had words beside them, now on their own. */
  readonly floats: readonly number[];
  /** Tables with rows of fewer cells than the others, which a merged cell leaves. */
  readonly merged: readonly number[];
  /** Headings that held only a printed table of contents, taken out with it. */
  readonly headings: readonly string[];
}
interface Margins { readonly top: number; readonly right: number; readonly bottom: number; readonly left: number }

type Edge = 'top' | 'bottom';
type Line = { left?: string; center?: string; right?: string };

/** The part of a page's height its running lines stand in, at each end. */
const EDGE = 0.1;
/** How much of its page a picture covers when the page is a scan. */
const WHOLE = 0.7;
/** How a caption starts. */
const CAPTION = /^(?:fig(?:ure|\.)?|table|tab\.|chart|scheme|plate|abb(?:ildung|\.)|tabelle|tableau|figura|tabla|tabella)\s*(?:\d+(?:[.-]\d+)*|[IVX]+)\s*(?:[:.–—-]|\s\p{Lu}|$)/iu;
/** A line of a printed table of contents: words, dots, a page number. */
const LISTED = /\S.*?(?:\s*[.·…]\s*){4,}\s*(?:\d{1,4}|[ivxl]{1,7})$/i;
/** Letters written as their shapes: a formula's (𝑚) and joined ones (ﬁ). */
const SHAPED = /[\u{1D400}-\u{1D7FF}\uFB00-\uFB06]+/gu;
/** What an entry of a printed table of contents without dots says before its page's number. */
const ENTRY = /^(.+?)\s+(?:\d{1,4}|[ivxl]{1,7})$/i;
/** What comes before a power, not a note's mark. */
const UNIT = /(?:^|[^\p{L}])(?:[mcdkµ]?m|ft|in|yd|s|[a-z])\s*$/u;
/** The fonts formulas are set in: Word's, TeX's and the web's. */
const FORMULA_FONT = /math|^(?:[A-Z]{6}\+)?(?:CM(?:MI|SY|EX)|MSBM|MSAM)\d*/i;
/** How near the middle of its page a centred line's own middle is, in points. */
const CENTRED = 2.5;
/** A line that is only its page's number. */
const NUMBER_LINE = /^\W*(?:page\s*)?\{page\}\W*(?:(?:of|\/)?\s*\{pages\})?\W*$/i;

const sizeOf = (format: TextFormatting | undefined) => Number.parseFloat(format?.size ?? '');

/** The text runs under a node, in order. */
function* runsOf(node: OfficeContentNode): Generator<Text> {
  if (node.type === 'text') { yield node; }
  for (const child of node.children ?? []) { yield* runsOf(child); }
}

/** A node's words on one line. */
function wordsOf(node: OfficeContentNode): string {
  return [...runsOf(node)].map((run) => run.text ?? '').join('').replace(/\s+/g, ' ').trim();
}

/** What most of the letters under some nodes have of something. */
function most<T>(nodes: readonly OfficeContentNode[], of: (run: Text) => T | undefined): T | undefined {
  const counts = new Map<T, number>();
  for (const node of nodes) {
    for (const run of runsOf(node)) {
      const value = of(run);
      if (value !== undefined && !Number.isNaN(value)) { counts.set(value, (counts.get(value) ?? 0) + (run.text ?? '').trim().length); }
    }
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
}
/** The size most of a node's letters have. */
const nodeSize = (node: OfficeContentNode) => most([node], (run) => sizeOf(run.formatting));

interface Box { readonly left: number; readonly right: number; readonly top: number; readonly bottom: number }
function boxOf(node: OfficeContentNode): Box | undefined {
  const { bounds } = node;
  return bounds === undefined ? undefined : { left: bounds.x, right: bounds.x + bounds.width, top: bounds.y, bottom: bounds.y + bounds.height };
}

const widthOf = (page: Page) => page.metadata?.pageWidth ?? 595;
const heightOf = (page: Page) => page.metadata?.pageHeight ?? 842;
const numberOf = (page: Page) => page.metadata?.pageNumber ?? 0;

/** The pictures under a node. */
function pictures(node: OfficeContentNode): Array<NodeOf<'image'>> {
  return node.type === 'image' ? [node] : (node.children ?? []).flatMap(pictures);
}

/** Whether every line of a paragraph stands in the middle of its page, clear of the margins. */
function centred(page: Page, node: Paragraph, margin: number): boolean {
  const lines = new Map<number, Box>();
  for (const run of runsOf(node)) {
    const box = (run.text ?? '').trim() === '' ? undefined : boxOf(run);
    if (box === undefined) { continue; }
    const key = Math.round(box.bottom / 4);
    const line = lines.get(key) ?? lines.get(key - 1) ?? lines.get(key + 1);
    lines.set(line === undefined ? key : [...lines].find(([, one]) => one === line)?.[0] ?? key, line === undefined ? box : { left: Math.min(line.left, box.left), right: Math.max(line.right, box.right), top: Math.min(line.top, box.top), bottom: Math.max(line.bottom, box.bottom) });
  }
  const all = [...lines.values()];
  return all.length > 0 && all.every((line) => Math.abs((line.left + line.right - widthOf(page)) / 2) < CENTRED) && all.some((line) => line.left > margin + widthOf(page) * 0.05);
}

/** Whether a picture stands beside a paragraph as wide as a page's text (one in a column of its own doesn't float). */
function floats(page: Page, picture: Box): boolean {
  return (page.children ?? []).some((node) => {
    const box = node.type === 'paragraph' ? boxOf(node) : undefined;
    return box !== undefined && box.right - box.left > widthOf(page) * 0.4 && (box.right <= picture.left + 2 || box.left >= picture.right - 2)
      && Math.min(box.bottom, picture.bottom) - Math.max(box.top, picture.top) > Math.min(box.bottom - box.top, picture.bottom - picture.top) * 0.5;
  });
}

/** The side of the page something stands on, by the middle of it. */
function sideOf(middle: number): 'left' | 'center' | 'right' {
  return middle < 0.4 ? 'left' : middle > 0.6 ? 'right' : 'center';
}

/** The page a running line of the parser's was found on. */
function pageOfRunning(node: OfficeContentNode): number | undefined {
  return node.type === 'header' || node.type === 'footer' ? node.metadata?.page : undefined;
}

/** Put a PDF's pages right. `count` is how many the whole file has, `unread` the pages with a picture that couldn't be taken out. */
export function structurePdf(content: readonly OfficeContentNode[], running: readonly OfficeContentNode[], count: number, unread: ReadonlySet<number>): PdfStructure {
  return new Structure(content, running, count, unread).done();
}

class Structure {
  readonly #pages: Page[];
  readonly #running: readonly OfficeContentNode[];
  readonly #count: number;
  readonly #unread: ReadonlySet<number>;
  readonly #size: number | undefined;
  readonly #colour: string | undefined;
  #toc = false;
  /** How many notes were put in place. */
  #noted = 0;
  /** The words right before each printed table of contents. */
  readonly #listed = new Set<string>();
  /** The page of each table with a row of fewer cells than there are columns, and no merged cell named. */
  readonly #merged: number[] = [];

  constructor(content: readonly OfficeContentNode[], running: readonly OfficeContentNode[], count: number, unread: ReadonlySet<number>) {
    this.#unread = unread;
    this.#pages = content.filter((node): node is Page => node.type === 'page').map((page) => ({ ...page, children: ordered(page, (page.children ?? []).map(loosened)) }));
    for (const run of this.#pages.flatMap((page) => [...runsOf(page)])) { if (run.text !== undefined) { run.text = run.text.replace(SHAPED, (letters) => letters.normalize('NFKC')); } }
    this.#running = running;
    this.#count = count;
    this.#size = most(this.#pages, (run) => sizeOf(run.formatting));
    this.#colour = most(this.#pages, (run) => run.formatting?.color ?? '#000000');
  }

  done(): PdfStructure {
    const scanned = this.#scans();
    const lines = this.#runningLines();
    const margins = this.#margins();
    const font = most(this.#pages, (run) => run.formatting?.font);
    for (const page of this.#pages) {
      // a tagged file's own notes stand in place already: the mark before one says it twice
      for (const node of page.children ?? []) { dropDoubled(node); }
      this.#notes([page]);
    }
    // and those at the end of the text
    this.#notes(this.#pages);
    for (const page of this.#pages) {
      page.children = this.#contents((page.children ?? []).map((node) => node.type === 'table' ? this.#table(node, numberOf(page)) : node));
      page.children = this.#captions(this.#headings(page.children));
    }
    this.#titles();
    const named = new Set(this.#pages.flatMap((page) => (page.children ?? []).filter((node) => node.type === 'heading').map(wordsOf)));
    for (const page of this.#pages) { page.children = this.#contents(page.children ?? [], named); }
    const emptied = this.#emptied();
    const floating = this.#pages.flatMap((page) => pictures(page).flatMap((picture) => { const box = boxOf(picture); return box !== undefined && floats(page, box) ? [numberOf(page)] : []; }));
    this.#join();
    this.#centre(margins?.left ?? 72);
    const changed: PdfChanges = { links: this.#links(), formulas: this.#formulas(), floats: floating, merged: this.#merged, headings: emptied };
    const headings = this.#pages.flatMap((page) => (page.children ?? []).filter((node) => node.type === 'heading'));
    const headingFont = most(headings, (run) => run.formatting?.font);
    const headingColour = most(headings, (run) => run.formatting?.color ?? '#000000');
    return {
      content: this.#content(), ...lines, scanned, toc: this.#toc, changed,
      ...(this.#size === undefined ? {} : { size: this.#size }), ...(font === undefined ? {} : { font }), ...(headingFont === undefined ? {} : { headingFont }),
      ...(headingColour === undefined || headingColour === '#000000' ? {} : { headingColour }), ...(margins === undefined ? {} : { margins }),
    };
  }

  /** The pages one after another, with a break only where they turn: a page's end by itself says nothing. */
  #content(): OfficeContentNode[] {
    const out: OfficeContentNode[] = [];
    let last: Page | undefined;
    for (const page of this.#pages) {
      if (last !== undefined && (widthOf(page) > heightOf(page)) !== (widthOf(last) > heightOf(last))) {
        out.push({ type: 'break', metadata: { breakType: 'page', section: out.length, pageSetup: { width: widthOf(page), height: heightOf(page) } } });
      }
      out.push(page);
      last = page;
    }
    return out;
  }

  /** The pages that are only pictures; a picture under its page's own words (a scan with its text laid under it) is taken out. */
  #scans(): number[] {
    return this.#pages.flatMap((page) => {
      const words = wordsOf(page);
      const nodes = page.children ?? [];
      if (words === '') { return pictures(page).length > 0 || this.#unread.has(numberOf(page)) ? [numberOf(page)] : []; }
      const area = widthOf(page) * heightOf(page);
      const whole = (node: OfficeContentNode) => wordsOf(node) === '' && pictures(node).some(({ bounds }) => bounds !== undefined && bounds.width * bounds.height > area * WHOLE);
      const kept = nodes.filter((node) => !whole(node));
      if (kept.length < nodes.length && words.length > 40) { page.children = kept; }
      return [];
    });
  }

  /** The margins the text keeps: where its lines start, and the furthest they go. */
  #margins(): Margins | undefined {
    const texted = this.#pages.filter((page) => wordsOf(page) !== '');
    const [first] = texted;
    if (first === undefined) { return undefined; }
    const boxes = texted.filter((page) => widthOf(page) === widthOf(first)).map((page) => (page.children ?? []).flatMap((node) => boxOf(node) ?? [])).filter((page) => page.length > 0);
    const all = boxes.flat();
    /** The least of some distances but for a stray few, when it is one a margin has. */
    const least = (values: number[], or: number, part = 0.02) => { const value = values.sort((a, b) => a - b)[Math.floor(values.length * part)] ?? or; return value >= 18 && value <= 170 ? Math.round(value) : or; };
    const left = least(all.map((box) => box.left), 72);
    const top = least(boxes.map((page) => Math.min(...page.map((box) => box.top))), 72, 0.3);
    // short and ragged lines say little of the right and the foot: no more than the other side leaves
    return {
      left, top, right: Math.min(least(all.map((box) => widthOf(first) - box.right), left), Math.max(left, 36)),
      bottom: Math.min(least(boxes.map((page) => heightOf(first) - Math.max(...page.map((box) => box.bottom))), top, 0.3), Math.max(top, 36)),
    };
  }

  /** The end of its page a line stands at, when it may be a running one. */
  #edgeOf(page: Page, node: OfficeContentNode): Edge | undefined {
    const box = boxOf(node);
    if ((node.type !== 'paragraph' && node.type !== 'heading') || box === undefined) { return undefined; }
    // a note's mark with its words beside it isn't the page's number
    const beside = boxOf((page.children ?? [])[(page.children ?? []).indexOf(node) + 1] ?? node);
    if (this.#markOf(node)?.alone === true && beside !== undefined && beside.left > box.right - 1 && beside.left < box.right + 40 && beside.top < box.bottom && beside.bottom > box.top) { return undefined; }
    return box.bottom < heightOf(page) * EDGE ? 'top' : box.top > heightOf(page) * (1 - EDGE) ? 'bottom' : undefined;
  }

  /** A line with its page's number, and how many pages there are, as the fields they are. */
  #fielded(page: Page, node: OfficeContentNode): string {
    const [own, all] = [String(numberOf(page)), String(this.#count)];
    return cleanText(wordsOf(node)).replace(/\d+/g, (digits, index: number, line: string) => {
      const before = line.slice(0, index);
      if (digits === all && /(?:\bof|\/|\bvon|\bde|\bsur|\bvan)\s*$/i.test(before)) { return '{pages}'; }
      return digits === own && !/\d[.,]$/.test(before) ? '{page}' : digits;
    }).trim();
  }

  /** The header and footer: the parser's, with the lines that repeat at the pages' ends and each page's own number taken out of the pages. */
  #runningLines(): Pick<PdfStructure, 'header' | 'footer' | 'bareFirstPage'> {
    const said: Readonly<Record<Edge, Line | undefined>> = { top: this.#parserLine('header'), bottom: this.#parserLine('footer') };
    const found: Readonly<Record<Edge, Map<string, { pages: Set<number>; middle: number }>>> = { top: new Map(), bottom: new Map() };
    for (const page of this.#pages) {
      for (const node of page.children ?? []) {
        const edge = this.#edgeOf(page, node);
        const box = boxOf(node);
        const line = edge === undefined ? '' : this.#fielded(page, node);
        if (edge === undefined || box === undefined || line === '' || line.length > 200) { continue; }
        const kept = found[edge].get(line) ?? { pages: new Set<number>(), middle: (box.left + box.right) / 2 / widthOf(page) };
        kept.pages.add(numberOf(page));
        found[edge].set(line, kept);
      }
    }
    const texted = this.#pages.filter((page) => wordsOf(page) !== '').length;
    const repeats = (edge: Edge, line: string) => {
      const times = found[edge].get(line)?.pages.size ?? 0;
      return NUMBER_LINE.test(line) || Object.values(said[edge] ?? {}).includes(line) || (times >= 2 && times >= texted * 0.4);
    };
    const first = this.#pages[0] === undefined ? 0 : numberOf(this.#pages[0]);
    let onFirst = this.#running.some((node) => pageOfRunning(node) === first);
    for (const page of this.#pages) {
      page.children = (page.children ?? []).filter((node) => {
        const edge = this.#edgeOf(page, node);
        const line = edge === undefined ? '' : this.#fielded(page, node);
        if (edge === undefined || line === '' || !repeats(edge, line)) { return true; }
        onFirst ||= numberOf(page) === first;
        return false;
      });
    }
    const whole = (edge: Edge): Line | undefined => {
      const line: Line = { ...said[edge] };
      for (const [text, { middle, pages }] of [...found[edge]].sort((a, b) => b[1].pages.size - a[1].pages.size)) {
        // one seen on a single page of several is only that page's
        if (repeats(edge, text) && (pages.size > 1 || texted === 1) && !Object.values(line).some((one) => one.includes(text))) { line[sideOf(middle)] ??= text; }
      }
      return Object.keys(line).length === 0 ? undefined : line;
    };
    const [header, footer] = [whole('top'), whole('bottom')];
    return { ...(header === undefined ? {} : { header }), ...(footer === undefined ? {} : { footer }), bareFirstPage: (header ?? footer) !== undefined && !onFirst };
  }

  /** The header or footer the parser found, each piece at the side of the page it stands on. */
  #parserLine(which: 'header' | 'footer'): Line | undefined {
    const nodes = this.#running.filter((node) => (node.type === 'header' || node.type === 'footer') && node.type === which && node.metadata?.hidden !== true && (node.metadata?.type ?? 'default') === 'default');
    const on = nodes[0] === undefined ? undefined : pageOfRunning(nodes[0]);
    const page = this.#pages.find((one) => numberOf(one) === on) ?? this.#pages[0];
    const line: Line = {};
    for (const piece of nodes.filter((one) => pageOfRunning(one) === on).flatMap((node) => node.children ?? [])) {
      const box = boxOf(piece);
      const text = cleanText([...runsOf(piece)].map((run) => (run.metadata?.field === undefined ? run.text ?? '' : `{${run.metadata.field}}`)).join('')).trim();
      if (text === '') { continue; }
      const side = box === undefined || page === undefined ? 'left' : sideOf((box.left + box.right) / 2 / widthOf(page));
      line[side] = line[side] === undefined ? text : `${line[side]} · ${text}`;
    }
    return Object.keys(line).length === 0 ? undefined : line;
  }

  /** Whether a node is a paragraph in smaller print than the text. */
  #small(node: OfficeContentNode | undefined): node is Paragraph {
    const size = node?.type === 'paragraph' ? nodeSize(node) : undefined;
    return size !== undefined && size < (this.#size ?? 0) * 0.93;
  }

  /** The mark a note at a page's foot starts with, and whether it is all the paragraph says. */
  #markOf(node: OfficeContentNode | undefined): { mark: string; alone: boolean } | undefined {
    if (!this.#small(node)) { return undefined; }
    const [first] = runsOf(node);
    const words = wordsOf(node);
    if (/^(?:\d{1,3}|[ivx]{1,5}|[a-z]|[*†‡§])$/.test(words)) { return { mark: words, alone: true }; }
    const lead = /^(\d{1,3}|[ivx]{1,5}|[*†‡§])[.)]?\s*$/.exec((first?.text ?? '').trim())?.[1] ?? /^(\d{1,3}|[*†‡§])[.)]?\s+\S/.exec(words)?.[1];
    return lead === undefined ? undefined : { mark: lead, alone: false };
  }

  /** The notes at a page's foot (or, over every page, at the text's end), put where the text refers to them. */
  #notes(pages: readonly Page[]): void {
    const nodes = pages.flatMap((page) => page.children ?? []);
    const refs = new Map<string, Text>();
    const following = new Map<Text, Text>();
    for (const node of nodes) {
      if (this.#small(node)) { continue; }
      let before = '';
      let marked: Text | undefined;
      for (const run of runsOf(node)) {
        const mark = (run.text ?? '').trim();
        if (marked !== undefined) { following.set(marked, run); }
        marked = run.formatting?.superscript === true ? run : undefined;
        if (run.formatting?.superscript === true && mark !== '' && !refs.has(mark) && !UNIT.test(before)) { refs.set(mark, run); }
        // a link that covers only a word's end is a run of its own, so the word is read whole
        before = `${before}${run.text ?? ''}`.slice(-20);
      }
    }
    if (refs.size === 0) { return; }
    const taken = new Set<OfficeContentNode>();
    for (const [index, node] of nodes.entries()) {
      const found = this.#markOf(node);
      const ref = found === undefined ? undefined : refs.get(found.mark);
      if (found === undefined || ref === undefined || (ref.text ?? '').trim() === '' || node.type !== 'paragraph') { continue; }
      const words: OfficeContentNode[] = found.alone ? [] : [withoutMark(node, found.mark)];
      const own: OfficeContentNode[] = [node];
      // what follows in small print without a mark of its own goes on
      for (let next = nodes[index + 1], at = index + 1; this.#small(next) && this.#markOf(next) === undefined; at += 1, next = nodes[at]) { words.push(next); own.push(next); }
      if (words.length === 0) { continue; }
      for (const one of own) { taken.add(one); }
      this.#noted += 1;
      // the space after its mark comes after the note
      const after = following.get(ref);
      if (/\s$/.test(ref.text ?? '') && after?.text !== undefined) { after.text = ` ${after.text.trimStart()}`; }
      ref.text = '';
      ref.notes = [{ type: 'note', text: '', children: words, metadata: { noteType: 'footnote', noteId: `${String(this.#noted)}-${found.mark}` } }];
      delete ref.formatting;
    }
    for (const page of pages) { page.children = (page.children ?? []).filter((node) => !taken.has(node)); }
  }

  /** The lines of a printed table of contents left out: ours is made anew. */
  #contents(nodes: readonly OfficeContentNode[], named: ReadonlySet<string> = new Set()): OfficeContentNode[] {
    const listed = nodes.map((node) => {
      if (node.type === 'table' || node.type === 'image') { return false; }
      const words = wordsOf(node);
      return LISTED.test(words) || named.has(ENTRY.exec(words)?.[1] ?? '');
    });
    const out: OfficeContentNode[] = [];
    for (let index = 0; index < nodes.length; index += 1) {
      const node = nodes[index];
      let end = index;
      while (listed[end] === true) { end += 1; }
      if (end - index >= 3) {
        this.#toc = true;
        const title = out.at(-1);
        // its own title goes with it
        if (title !== undefined && /^(?:(?:table of )?contents|inhalt(?:sverzeichnis)?|sommaire|table des matières|índice|indice)$/i.test(wordsOf(title))) { out.pop(); } else if (title !== undefined) { this.#listed.add(wordsOf(title)); }
        index = end - 1;
      } else if (node !== undefined) { out.push(node); }
    }
    return out;
  }

  /** Headings with nothing under them once the printed contents are gone, taken out; what they said. */
  #emptied(): string[] {
    const all = this.#pages.flatMap((page) => page.children ?? []);
    const gone = new Set<OfficeContentNode>();
    for (const [index, node] of all.entries()) {
      if (node.type !== 'heading' || node.metadata?.style === 'Title' || !this.#listed.has(wordsOf(node))) { continue; }
      const next = all[index + 1];
      // pages that weren't asked for may hold the rest of it
      const last = next === undefined && numberOf(this.#pages.at(-1) ?? { type: 'page' }) >= this.#count;
      if (last || (next?.type === 'heading' && (next.metadata?.level ?? 1) <= (node.metadata?.level ?? 1))) { gone.add(node); }
    }
    for (const page of this.#pages) { page.children = (page.children ?? []).filter((node) => !gone.has(node)); }
    return [...gone].map(wordsOf);
  }

  /** Lines in the middle of the page are centred. */
  #centre(margin: number): void {
    for (const page of this.#pages) {
      for (const node of page.children ?? []) {
        if (node.type === 'paragraph' && node.metadata?.style === undefined && node.metadata?.alignment === undefined && centred(page, node, margin)) { node.metadata = { ...node.metadata, alignment: 'center' }; }
      }
    }
  }

  /** Links to another place in the file made plain text (what they lead to is only a guess); the page of each. */
  #links(): number[] {
    return this.#pages.flatMap((page) => {
      const found: Array<{ readonly to: string; readonly runs: Text[] }> = [];
      let open: { readonly to: string; readonly runs: Text[] } | undefined;
      for (const run of runsOf(page)) {
        const to = run.metadata?.linkType === 'internal' ? run.metadata.link : undefined;
        if (to === undefined) { open = undefined; continue; }
        if (open?.to !== to) { open = { to, runs: [] }; found.push(open); }
        open.runs.push(run);
        const { link: _link, linkType: _type, ...rest } = run.metadata ?? {};
        run.metadata = rest;
      }
      // a note's mark leads to its note, which is a note of ours
      const real = found.filter(({ runs }) => runs.some((run) => /[\p{L}\p{N}]/u.test(run.text ?? '')) && !runs.some((run) => run.notes !== undefined || run.formatting?.superscript === true));
      return real.map(() => numberOf(page));
    });
  }

  /** The page of each paragraph with a formula in it. */
  #formulas(): number[] {
    return this.#pages.flatMap((page) => (page.children ?? []).flatMap((node) => {
      if (node.type === 'table') { return []; }
      return [...runsOf(node)].some((run) => FORMULA_FONT.test(run.formatting?.font ?? '') && (run.text ?? '').trim() !== '') ? [numberOf(page)] : [];
    }));
  }

  /** A table without the columns that are only the gaps between rules, its cells' text at the side it stands on. */
  #table(table: Table, page: number): Table {
    const rows = (table.children ?? []).filter((row): row is NodeOf<'row'> => row.type === 'row').map((row) => ({ row, cells: (row.children ?? []).filter((cell): cell is Cell => cell.type === 'cell') }));
    const columns = Math.max(0, ...rows.flatMap(({ cells }) => cells.map((cell, index) => (cell.metadata?.col ?? index) + (cell.metadata?.colSpan ?? 1))));
    const all = rows.map(({ cells }) => cells);
    if (!all.flat().some((cell) => (cell.metadata?.rowSpan ?? 1) > 1) && all.some((cells) => cells.length > 0 && cells.reduce((sum, cell) => sum + (cell.metadata?.colSpan ?? 1), 0) < columns)) { this.#merged.push(page); }
    const placed = rows.map(({ row, cells }) => ({ row, cells: placeCells(cells, columns, all) }));
    // a column is one when some cell of its own says something in it
    const used = new Set(placed.flatMap(({ cells }) => cells.flatMap((cell) => ((cell.metadata?.colSpan ?? 1) === 1 && (wordsOf(cell) !== '' || pictures(cell).length > 0) ? [cell.metadata?.col ?? 0] : []))));
    const every = Array.from({ length: columns }, (_unused, index) => index);
    const kept = used.size === 0 ? every : every.filter((index) => used.has(index));
    const right = rightward(placed.map(({ cells }) => cells));
    // cells that reach down leave gaps of their own in the rows under them
    const gaps = !placed.some(({ cells }) => cells.some((cell) => (cell.metadata?.rowSpan ?? 1) > 1));
    return { ...table, children: placed.map(({ row, cells }, rowAt) => {
      let next = 0;
      return { ...row, children: cells.flatMap((cell): Cell[] => {
        const from = cell.metadata?.col ?? 0;
        const covers = kept.filter((index) => index >= from && index < from + (cell.metadata?.colSpan ?? 1));
        const [first] = covers;
        if (first === undefined) { return []; }
        const at = kept.indexOf(first);
        const empty = Array.from({ length: gaps ? Math.max(0, at - next) : 0 }, (_unused, index): Cell => ({ type: 'cell', text: '', children: [], metadata: { row: rowAt, col: next + index } }));
        next = at + covers.length;
        const { colSpan: _span, ...metadata } = { row: rowAt, ...cell.metadata, col: at };
        const whole = { ...cell, metadata: covers.length > 1 ? { ...metadata, colSpan: covers.length } : metadata };
        return [...empty, right.has(first) && covers.length === 1 ? towards(whole, 'right') : aligned(whole)];
      }) };
    }) };
  }

  /** Short lines larger or bolder than the text, over a paragraph, as headings. */
  #headings(nodes: readonly OfficeContentNode[]): OfficeContentNode[] {
    const body = this.#size;
    if (body === undefined) { return [...nodes]; }
    return nodes.map((node, index): OfficeContentNode => {
      const next = nodes[index + 1];
      const words = wordsOf(node);
      const size = node.type === 'paragraph' ? nodeSize(node) : undefined;
      if (node.type !== 'paragraph' || size === undefined || next === undefined || next.type === 'heading' || words.length < 2 || words.length > 90 || /[.,;:!?]$/.test(words) || !/\p{L}/u.test(words) || CAPTION.test(words)) { return node; }
      const runs = [...runsOf(node)].filter((run) => (run.text ?? '').trim() !== '');
      const lines = new Set(runs.map((run) => Math.round(run.bounds?.y ?? 0))).size;
      const bold = runs.every((run) => run.formatting?.bold === true);
      const coloured = runs.every((run) => (run.formatting?.color ?? '#000000') !== this.#colour);
      const over = (nodeSize(next) ?? body) <= body * 1.02;
      const stands = size >= body * 1.2 || (bold && (size > body * 1.02 || (coloured && size > body * 0.98)));
      return lines <= 2 && over && stands ? { ...node, type: 'heading', metadata: { level: 6 } } : node;
    });
  }

  /** A document's title and subtitle, and every heading's level by its size, the largest first (a tagged file's own levels stay). */
  #titles(): void {
    const all = this.#pages.flatMap((page) => (page.children ?? []).filter((node): node is NodeOf<'heading'> => node.type === 'heading'));
    const size = (node: OfficeContentNode) => Math.round((nodeSize(node) ?? 0) * 2) / 2;
    const [first, second, third] = this.#pages[0]?.children ?? [];
    const title = first?.type === 'heading' && all.length > 1 && all.slice(1).every((node) => size(node) < size(first)) ? first : undefined;
    if (title !== undefined) {
      title.metadata = { level: 1, ...title.metadata, style: 'Title' };
      if (second?.type === 'paragraph' && third !== undefined && third.type !== 'paragraph' && wordsOf(second).length <= 120 && size(second) > (this.#size ?? 0) * 1.05) { second.metadata = { ...second.metadata, style: 'Subtitle' }; }
    }
    const rest = all.filter((node) => node !== title);
    if (rest.every((node) => node.metadata?.levelSource === 'tags')) { return; }
    const kind = (node: OfficeContentNode) => size(node) * 2 + Number(most([node], (run) => run.formatting?.bold === true) === true);
    const kinds = [...new Set(rest.map(kind))].sort((a, b) => b - a);
    for (const node of rest) { node.metadata = { ...node.metadata, level: Math.min(6, kinds.indexOf(kind(node)) + 1) }; }
  }

  /** The words right by a picture or table that name it (`Figure 2: …`) as its caption. */
  #captions(nodes: readonly OfficeContentNode[]): OfficeContentNode[] {
    const shows = (node: OfficeContentNode | undefined) => node !== undefined && (node.type === 'table' || (wordsOf(node) === '' && pictures(node).length > 0));
    return nodes.map((node, index): OfficeContentNode => {
      if (node.type !== 'paragraph' && node.type !== 'heading') { return node; }
      const words = wordsOf(node);
      return words.length <= 300 && CAPTION.test(words) && (shows(nodes[index - 1]) || shows(nodes[index + 1])) ? { ...node, type: 'paragraph', metadata: { style: 'Caption' } } : node;
    });
  }

  /** A paragraph left mid-sentence at the foot of a page or column goes on in the next one, past the tables and pictures between them. */
  #join(): void {
    let open: { node: Paragraph; page: Page } | undefined;
    for (const page of this.#pages) {
      const gone = new Set<OfficeContentNode>();
      for (const node of page.children ?? []) {
        if (node.type === 'table' || node.type === 'image' || (node.type === 'paragraph' && (node.metadata?.style === 'Caption' || wordsOf(node) === ''))) { continue; }
        if (node.type !== 'paragraph') { open = undefined; continue; }
        if (open === undefined || !goesOn(open.node, node, open.page !== page)) { open = { node, page }; continue; }
        const last = [...runsOf(open.node)].at(-1);
        if (last?.text !== undefined && !/\s$/.test(last.text)) { last.text = /\p{Ll}-$/u.test(last.text) && /^\p{Ll}/u.test(wordsOf(node)) ? last.text.slice(0, -1) : `${last.text} `; }
        open.node.children = [...open.node.children ?? [], ...node.children ?? []];
        // the paragraph now ends where the rest of it did
        if (node.bounds !== undefined) { open.node.bounds = node.bounds; }
        open.page = page;
        gone.add(node);
      }
      page.children = (page.children ?? []).filter((node) => !gone.has(node));
    }
  }
}

/** Whether `next` is the rest of `before`: it starts another page or column, in the same print, where a sentence was left open. */
function goesOn(before: Paragraph, next: Paragraph, turned: boolean): boolean {
  const [ends, starts] = [wordsOf(before), wordsOf(next)];
  const [from, to] = [boxOf(before), boxOf(next)];
  if (ends.length < 40 || starts === '' || from === undefined || to === undefined || nodeSize(before) !== nodeSize(next) || before.metadata?.style !== undefined || next.metadata?.style !== undefined) { return false; }
  const column = to.left > from.right - 2 && to.top < from.bottom;
  if ((!turned && !column) || /[.!?:;。！？]["'”’)\]]*$/.test(ends)) { return false; }
  return /^[\p{Ll}\d(“"‘]/u.test(starts) || /[\p{Ll},-]$/u.test(ends);
}

/** A note the file's own tags left standing by itself, as the paragraph it is. */
function loosened(node: OfficeContentNode): OfficeContentNode {
  if (node.type !== 'note') { return node; }
  return { type: 'paragraph', children: (node.children ?? []).flatMap((child) => child.type === 'paragraph' ? child.children ?? [] : [child]), ...(node.bounds === undefined ? {} : { bounds: node.bounds }) };
}

/** A page's blocks, with those in its middle (a formula, a centred line) moved back over the ones below them they were read after. */
function ordered(page: Page, nodes: readonly OfficeContentNode[]): OfficeContentNode[] {
  const out: OfficeContentNode[] = [];
  for (const node of nodes) {
    const box = boxOf(node);
    let at = out.length;
    if (box !== undefined && Math.abs((box.left + box.right) / 2 / widthOf(page) - 0.5) < 0.08) {
      for (let before = boxOf(out[at - 1] ?? node); at > 0 && before !== undefined && before.top >= box.bottom - 2; before = boxOf(out[at - 1] ?? node)) { at -= 1; }
    }
    out.splice(at, 0, node);
  }
  return out;
}

/** The mark run right before a note the file itself tagged, taken out. */
function dropDoubled(node: OfficeContentNode): void {
  const children = node.children ?? [];
  for (const [index, child] of children.entries()) {
    const after = [child, children[index + 1]].find((one) => (one?.notes ?? []).length > 0);
    if (child.type === 'text' && child.formatting?.superscript === true && after !== undefined && /^(?:\d{1,3}|[*†‡§])[.,]?\s*$/.test((child.text ?? '').trim())) { child.text = /[.,]\s*$/.exec(child.text ?? '')?.[0] ?? ''; delete child.formatting; }
    dropDoubled(child);
  }
}

/** A note without its own mark. */
function withoutMark(node: Paragraph, mark: string): Paragraph {
  let left = mark;
  return { ...node, children: (node.children ?? []).flatMap((child): OfficeContentNode[] => {
    if (left === '' || child.type !== 'text') { return [child]; }
    const text = (child.text ?? '').trimStart();
    const marked = text.startsWith(left);
    const rest = marked ? text.slice(left.length).replace(/^[.)]?\s*/, '') : text;
    left = '';
    return rest === '' ? [] : [{ ...child, text: rest }];
  }) };
}

/**
 * A row's cells, each at its column. A row with fewer cells than there are columns (a merged cell the file doesn't
 * name as one) has them where their words stand among the other rows'.
 */
function placeCells(cells: readonly Cell[], columns: number, rows: ReadonlyArray<readonly Cell[]>): Cell[] {
  const at = (cell: Cell, col: number): Cell => ({ ...cell, metadata: { row: 0, ...cell.metadata, col } });
  const spanned = rows.some((row) => row.some((cell) => (cell.metadata?.rowSpan ?? 1) > 1));
  const full = rows.filter((row) => row.length === columns && row.every((cell) => (cell.metadata?.colSpan ?? 1) === 1 && boxOf(cell) !== undefined));
  const wide = cells.reduce((sum, cell) => sum + (cell.metadata?.colSpan ?? 1), 0);
  if (wide >= columns || full.length === 0 || spanned || cells.some((cell) => boxOf(cell) === undefined)) { return cells.map((cell, index) => at(cell, cell.metadata?.col ?? index)); }
  const lanes = Array.from({ length: columns }, (_unused, index): Box[] => full.flatMap((row) => { const cell = row[index]; return cell === undefined ? [] : boxOf(cell) ?? []; }))
    .map((boxes) => ({ left: Math.min(...boxes.map((box) => box.left)), right: Math.max(...boxes.map((box) => box.right)) }));
  let from = 0;
  return cells.map((cell, index) => {
    const box = boxOf(cell);
    let [best, least] = [from, Number.POSITIVE_INFINITY];
    for (let col = from; col <= columns - (cells.length - index); col += 1) {
      const lane = lanes[col];
      const away = lane === undefined || box === undefined ? 0 : Math.max(0, Math.max(lane.left, box.left) - Math.min(lane.right, box.right));
      if (away < least) { [best, least] = [col, away]; }
    }
    from = best + 1;
    return at(cell, best);
  });
}

/** The columns whose cells all end at one place and start at several: set to the right (a tagged file's cells are only as wide as their words). */
function rightward(rows: ReadonlyArray<readonly Cell[]>): ReadonlySet<number> {
  const columns = new Map<number, Box[]>();
  for (const cell of rows.flat()) {
    const box = wordsOf(cell) === '' || (cell.metadata?.colSpan ?? 1) > 1 ? undefined : boxOf(cell);
    if (box !== undefined) { columns.set(cell.metadata?.col ?? 0, [...columns.get(cell.metadata?.col ?? 0) ?? [], box]); }
  }
  const spread = (values: number[]) => Math.max(...values) - Math.min(...values);
  return new Set([...columns].filter(([, boxes]) => boxes.length > 1 && spread(boxes.map((box) => box.right)) < 1.5 && spread(boxes.map((box) => box.left)) > 3).map(([column]) => column));
}

/** A cell whose text stands at its right or in its middle says so. */
function aligned(cell: Cell): Cell {
  const box = boxOf(cell);
  const boxes = (cell.children ?? []).flatMap((child) => boxOf(child) ?? []);
  if (box === undefined || boxes.length === 0) { return cell; }
  const [left, right] = [Math.min(...boxes.map((one) => one.left)) - box.left, box.right - Math.max(...boxes.map((one) => one.right))];
  const align = left > right + 6 && right < 12 ? 'right' as const : left > 12 && Math.abs(left - right) < 4 ? 'center' as const : undefined;
  return align === undefined ? cell : towards(cell, align);
}
/** A cell with its text set to one side. */
function towards(cell: Cell, align: 'right' | 'center'): Cell {
  return { ...cell, children: (cell.children ?? []).map((child) => child.type === 'paragraph' ? { ...child, metadata: { ...child.metadata, alignment: align } } : child) };
}
