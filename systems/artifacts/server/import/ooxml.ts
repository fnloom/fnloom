/** What reading Word's and PowerPoint's own parts shares: the relationships between parts, a theme's colours and fonts, and fonts and paper in our terms. */
import type { Document, Element, ParentNode } from 'domhandler';
import { isTag } from 'domutils';
import type { Unzipped } from 'fflate';
import { hexColor, readPptFontScheme, type DeckFont, type FontFace } from '../../shared/deck-look.ts';
import { readXml, type Budget } from './limits.ts';
import { PAPERS, type PageSetup, type Paper } from './tree.ts';

/** English Metric Units in a point. */
export const EMU = 12_700;

/** An element's own children, all or those named `name`. */
export function kids(node: ParentNode | undefined, name?: string): Element[] {
  return (node?.children ?? []).filter((child): child is Element => isTag(child) && (name === undefined || child.name === name));
}

/** The element down a path of child names (`w:rPr/w:color`). */
export function at(node: ParentNode | undefined, path: string): Element | undefined {
  let here: Element | undefined;
  let parent = node;
  for (const name of path.split('/')) {
    here = kids(parent, name)[0];
    parent = here;
  }
  return here;
}

/** Every element under a node in document order, but not in `mc:Fallback` (Word writes a new drawing twice, the second time as a fallback). */
export function* walk(node: ParentNode | undefined): Generator<Element> {
  const stack = kids(node).reverse();
  for (let one = stack.pop(); one !== undefined; one = stack.pop()) {
    if (one.name === 'mc:Fallback') { continue; }
    yield one;
    // one at a time: a call takes only so many arguments
    for (const child of kids(one).reverse()) { stack.push(child); }
  }
}

/** The first element named `name` under a node. */
export function find(node: ParentNode | undefined, name: string): Element | undefined {
  for (const one of walk(node)) { if (one.name === name) { return one; } }
  return undefined;
}

/** An on/off property of Word's (`<w:titlePg/>` is on, `w:val="0"` off). */
export function isOn(element: Element | undefined): boolean {
  return element !== undefined && !['0', 'false', 'off', 'none'].includes(element.attribs['w:val'] ?? '');
}

/** A number in an attribute. */
export function num(element: Element | undefined, name: string): number | undefined {
  const text = element?.attribs[name];
  const value = text === undefined || text.trim() === '' ? NaN : Number(text);
  return Number.isFinite(value) ? value : undefined;
}

/** A part's rels file (`word/document.xml` → `word/_rels/document.xml.rels`). */
function relsPath(path: string): string {
  const slash = path.lastIndexOf('/');
  return `${path.slice(0, slash + 1)}_rels/${path.slice(slash + 1)}.rels`;
}

/** Whether a part is markup a look reader may read. */
export function isMarkup(path: string): boolean {
  return /\.(xml|rels)$/i.test(path) && !path.startsWith('customXml/');
}

export interface Relation {
  readonly id: string;
  /** The last part of its type (`theme`, `header`, `slideLayout`). */
  readonly type: string;
  /** The part it leads to, by its path in the zip. */
  readonly path: string;
}

/** What a part leads to inside the file (`''`: the file itself). */
export function relations(parts: Unzipped, path: string, budget: Budget): Relation[] {
  const folder = path.slice(0, path.lastIndexOf('/') + 1);
  return kids(at(readXml(parts, relsPath(path), budget), 'Relationships'), 'Relationship').filter((rel) => rel.attribs['TargetMode'] !== 'External').map((rel) => {
    const target = rel.attribs['Target'] ?? '';
    return { id: rel.attribs['Id'] ?? '', type: (rel.attribs['Type'] ?? '').split('/').at(-1) ?? '', path: resolve(target.startsWith('/') ? target : folder + target) };
  });
}

/** A path with its `.` and `..` worked out, from the zip's root. */
function resolve(path: string): string {
  const out: string[] = [];
  for (const step of path.split('/')) {
    if (step === '..') { out.pop(); } else if (step !== '.' && step !== '') { out.push(step); }
  }
  return out.join('/');
}

/** The main part of a file (`word/document.xml`), as its own rels name it. */
export function mainPart(parts: Unzipped, usual: string, budget: Budget): string {
  return relations(parts, '', budget).find((rel) => rel.type === 'officeDocument')?.path ?? usual;
}

/** A theme's colours by their names (`accent1`, `dk1`) and its two fonts. */
export interface Theme {
  readonly colours: ReadonlyMap<string, string>;
  /** The headings' font. */
  readonly major?: string;
  /** The text's. */
  readonly minor?: string;
}

/** Read a theme part. */
export function readTheme(doc: Document | undefined): Theme {
  const elements = at(doc, 'a:theme/a:themeElements');
  const colours = new Map<string, string>();
  for (const one of kids(at(elements, 'a:clrScheme'))) {
    const inner = kids(one)[0];
    const hex = hexColor(`#${inner?.attribs['lastClr'] ?? inner?.attribs['val'] ?? ''}`);
    if (hex !== undefined) { colours.set(one.name.slice(2), hex); }
  }
  const font = (which: string) => { const face = at(elements, `a:fontScheme/a:${which}/a:latin`)?.attribs['typeface']; return face === '' ? undefined : face; };
  // a deck of ours names Office's fonts and says which of ours they stand for; one changed since stays as it says
  const ours = readPptFontScheme(at(elements, 'a:fontScheme')?.attribs['name']);
  const named = (face: string | undefined, own: FontFace | undefined) => own !== undefined && face === own.ppt ? own.name : face;
  const major = named(font('majorFont'), ours?.heading);
  const minor = named(font('minorFont'), ours?.body);
  return { colours, ...(major === undefined ? {} : { major }), ...(minor === undefined ? {} : { minor }) };
}

/** Office's own accents and heading colours over the years: a file with one of these has picked none. */
const OFFICE_COLOURS = new Set(['#4472c4', '#5b9bd5', '#4f81bd', '#156082', '#2e74b5', '#2f5496', '#1f3763', '#1f4d78', '#0f4761', '#365f91', '#17365d', '#243f60', '#345a8a']);

/** A colour someone picked as an accent: not Office's default, nor a grey, black or white. */
export function pickedAccent(colour: string | undefined): string | undefined {
  if (colour === undefined || OFFICE_COLOURS.has(colour)) { return undefined; }
  const shades = shadesOf(colour);
  return Math.max(...shades) - Math.min(...shades) >= 24 ? colour : undefined;
}

/** Whether a colour is black or near it, as plain text is. */
export function nearBlack(colour: string): boolean {
  return Math.max(...shadesOf(colour)) < 0x30;
}

/** A #rrggbb colour's red, green and blue. */
function shadesOf(colour: string): number[] {
  return [1, 3, 5].map((i) => Number.parseInt(colour.slice(i, i + 2), 16));
}

/** Font names by kind, tried in order (`Courier New`, `Arial Narrow`, `Times New Roman`). */
const KINDS: ReadonlyArray<readonly [DeckFont, RegExp]> = [
  ['mono', /mono(?!type)|consolas|courier|menlo|typewriter|\bcode\b/i],
  ['condensed', /condensed|narrow|compressed|impact|oswald|bebas/i],
  ['rounded', /nunito|rounded|quicksand|varela|comfortaa|comic|fredoka|baloo/i],
  ['sans', /sans|gothic|grotesk/i],
  ['serif', /serif|times|georgia|cambria|garamond|palatino|antiqua|baskerville|bodoni|didot|caslon|century|constantia|merriweather|playfair|lora|minion|roman|bookman|charter|crimson|tinos|sitka/i],
];

/** The nearest of our fonts to one by its name; an unknown name is sans, as most are. */
export function nearestFont(name: string): DeckFont {
  return KINDS.find(([, pattern]) => pattern.test(name))?.[0] ?? 'sans';
}

/** Fonts as look hints: their names and the nearest of ours. */
export function fontHints(body: string | undefined, heading: string | undefined): { fontName?: string; font?: DeckFont; headingFontName?: string; headingFont?: DeckFont } {
  return {
    ...(body === undefined ? {} : { fontName: body, font: nearestFont(body) }),
    ...(heading === undefined ? {} : { headingFontName: heading, headingFont: nearestFont(heading) }),
  };
}

const PAPER_SIZES: Readonly<Record<Paper, readonly [number, number]>> = { a4: [595.3, 841.9], letter: [612, 792], legal: [612, 1008], a5: [419.5, 595.3] };

/** A page setup from its lengths in points, with the paper it is. */
export function pageSetup(width: number, height: number, more: { margins?: PageSetup['margins']; columns?: number | undefined } = {}): PageSetup {
  const short = Math.min(width, height);
  const long = Math.max(width, height);
  const paper = PAPERS.find((name) => Math.abs(PAPER_SIZES[name][0] - short) < 3 && Math.abs(PAPER_SIZES[name][1] - long) < 3);
  return {
    width, height, orientation: width > height ? 'landscape' : 'portrait', ...(paper === undefined ? {} : { paper }),
    ...(more.margins === undefined ? {} : { margins: more.margins }), ...(more.columns === undefined || more.columns < 2 ? {} : { columns: more.columns }),
  };
}
