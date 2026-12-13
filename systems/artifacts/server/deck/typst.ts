/**
 * A deck as Typst: one page per slide at the slide's size, a theme as a preamble, and each layout as markup around the
 * slide's Markdown (written by the documents' own converter, `typstBody`). Each slide's content sits in a block of
 * the content area's exact height, clipped, so a slide that is too full never spills onto another page; the check
 * measures the same markup on pages of automatic height to say which slides are too full and by how much.
 */
import type { Heading, Root, RootContent } from 'mdast';
import { parseDoc, walkTree, type ParsedDoc } from '../markdown/parse.ts';
import { str, typstBody, type Asset, type DocAssets } from '../markdown/typst.ts';
import { compileTypst } from '../render/offload.ts';
import { shadowName, TypstFailed } from '../render/typst.ts';
import type { DeckFront, DeckLayout, DeckSize, DeckTheme, Slide } from './parse.ts';

/** A slide's size in points (13.333 × 7.5 in and 10 × 7.5 in, PowerPoint's own). */
export const SLIDE_SIZES: Readonly<Record<DeckSize, { width: number; height: number }>> = {
  '16:9': { width: 960, height: 540 },
  '4:3': { width: 720, height: 540 },
};

/** The margins around a slide's content area, in points (the bottom one holds the slide number). */
export const MARGIN = { x: 48, top: 36, bottom: 44 } as const;

/** The gap between a two-column slide's columns, in points. */
export const GUTTER = 28;

/** A theme's colours and fonts. */
export interface ThemeLook {
  readonly background: string;
  readonly text: string;
  readonly dim: string;
  readonly accent: string;
  readonly code: string;
  readonly rule: string;
  /** Typst's font for the body and for titles. */
  readonly font: string;
  readonly heading: string;
  /** PowerPoint's fonts (what most machines have). */
  readonly pptFont: string;
  readonly pptHeading: string;
}

/** The deck themes. */
export const THEMES: Readonly<Record<DeckTheme, ThemeLook>> = {
  light: { background: '#ffffff', text: '#1f2328', dim: '#59636e', accent: '#4f46e5', code: '#f3f4f6', rule: '#d0d7de', font: 'Inter', heading: 'Inter', pptFont: 'Inter', pptHeading: 'Inter' },
  dark: { background: '#0f172a', text: '#e2e8f0', dim: '#94a3b8', accent: '#a5b4fc', code: '#1e293b', rule: '#334155', font: 'Inter', heading: 'Inter', pptFont: 'Inter', pptHeading: 'Inter' },
  classic: { background: '#fbfaf7', text: '#222222', dim: '#5f5a52', accent: '#8b1e1e', code: '#f0ede6', rule: '#cfc8bb', font: 'Libertinus Serif', heading: 'Libertinus Serif', pptFont: 'Georgia', pptHeading: 'Georgia' },
};

/** The content area of a slide of a size, in points. */
export function contentArea(size: DeckSize): { width: number; height: number } {
  const slide = SLIDE_SIZES[size];
  return { width: slide.width - 2 * MARGIN.x, height: slide.height - MARGIN.top - MARGIN.bottom };
}

/** The room a slide's pictures get: the width of their column and the height they may take, each. */
export function pictureBudget(layout: DeckLayout, size: DeckSize, titled: boolean, count: number): { width: number; height: number } {
  const area = contentArea(size);
  const below = area.height - (titled ? 62 : 0);
  const width = layout === 'two-column' ? (area.width - GUTTER) / 2 : area.width;
  const share = layout === 'image' ? below - 18 : layout === 'content' || layout === 'two-column' ? below * 0.78 : area.height * 0.5;
  return { width, height: Math.max(40, share / Math.max(1, count)) };
}

/** A colour for Typst. */
function rgb(hex: string): string {
  return `rgb(${str(hex)})`;
}

/** The preamble of a deck: the page (slide) and its theme. `measure` sets pages of the content width and any height. */
export function deckPreamble(front: DeckFront, measure: boolean): string {
  const look = THEMES[front.theme];
  const slide = SLIDE_SIZES[front.size];
  const page = measure
    ? `#set page(width: ${String(contentArea(front.size).width)}pt, height: auto, margin: 0pt, fill: none)`
    : `#set page(width: ${String(slide.width)}pt, height: ${String(slide.height)}pt, margin: (left: ${String(MARGIN.x)}pt, right: ${String(MARGIN.x)}pt, top: ${String(MARGIN.top)}pt, bottom: ${String(MARGIN.bottom)}pt), fill: ${rgb(look.background)}, footer: context align(right, text(size: 10pt, fill: ${rgb(look.dim)}, counter(page).display())))`;
  return [
    page,
    `#set text(font: ${str(look.font)}, size: 22pt, fill: ${rgb(look.text)}, lang: "en")`,
    '#set par(justify: false, leading: 0.55em, spacing: 0.9em)',
    `#show heading: set text(font: ${str(look.heading)}, weight: "semibold", fill: ${rgb(look.text)})`,
    '#show heading.where(level: 1): set text(size: 30pt)',
    '#show heading.where(level: 2): set text(size: 25pt)',
    '#show heading: set block(above: 0.8em, below: 0.5em)',
    '#show raw: set text(font: "DejaVu Sans Mono", size: 0.8em)',
    `#show raw.where(block: true): block.with(fill: ${rgb(look.code)}, inset: 8pt, radius: 3pt, width: 100%)`,
    `#show link: set text(fill: ${rgb(look.accent)})`,
    `#set table(stroke: 0.5pt + ${rgb(look.rule)}, inset: 6pt)`,
    '#show table.cell.where(y: 0): set text(weight: "semibold")',
    '#set list(spacing: 0.55em)',
    '#set enum(spacing: 0.55em)',
    `#show quote.where(block: true): block.with(stroke: (left: 3pt + ${rgb(look.accent)}), inset: (left: 14pt, y: 6pt))`,
    `#set line(stroke: 0.5pt + ${rgb(look.rule)})`,
    '',
  ].join('\n');
}

/** Whether a node is a `<!-- column -->` marker. */
function isColumn(node: RootContent): boolean {
  return node.type === 'html' && /^<!--\s*column\s*-->$/.test(node.value.trim());
}

/** A slide's title and the rest of its nodes, split into columns at its markers. */
export function slideParts(slide: Slide, doc: ParsedDoc): { title?: Heading; columns: RootContent[][] } {
  const nodes = doc.tree.children.filter((node) => node.type !== 'yaml');
  const first = nodes[0];
  const title = slide.layout !== 'blank' && first?.type === 'heading' && first.depth <= 2 ? first : undefined;
  const rest = title === undefined ? nodes : nodes.slice(1);
  const columns: RootContent[][] = [[]];
  for (const node of rest) {
    if (isColumn(node)) { columns.push([]); continue; }
    columns.at(-1)?.push(node);
  }
  return { ...(title === undefined ? {} : { title }), columns };
}

/** Markup of some nodes. */
function markupOf(nodes: RootContent[], assets: DocAssets, problems: string[]): string {
  const tree: Root = { type: 'root', children: nodes };
  const out = typstBody(tree, assets);
  problems.push(...out.problems);
  return out.source;
}

/** A slide's markup (without the block around it), with the pictures it uses. */
export function slideMarkup(slide: Slide, doc: ParsedDoc, front: DeckFront, assets: DocAssets, problems: string[]): string {
  const look = THEMES[front.theme];
  const parts = slideParts(slide, doc);
  const title = parts.title === undefined ? '' : markupOf([{ type: 'paragraph', children: parts.title.children }], assets, problems);
  const columns = parts.columns.map((column) => markupOf(column, assets, problems));
  const body = columns.join('\n\n');
  const titleBlock = title === '' ? '' : `#block(width: 100%, below: 16pt)[#text(font: ${str(look.heading)}, size: 32pt, weight: "bold", fill: ${rgb(look.accent)})[${title}]]\n`;
  switch (slide.layout) {
    case 'title':
      return `#align(center + horizon)[\n#text(font: ${str(look.heading)}, size: 44pt, weight: "bold", fill: ${rgb(look.text)})[${title}]\n${body === '' ? '' : `#v(14pt)\n#block[#set text(size: 24pt, fill: ${rgb(look.dim)})\n${body}]`}\n]`;
    case 'section':
      return `#align(left + horizon)[#block(stroke: (left: 6pt + ${rgb(look.accent)}), inset: (left: 20pt, y: 10pt))[\n#text(font: ${str(look.heading)}, size: 40pt, weight: "bold")[${title}]\n${body === '' ? '' : `#v(8pt)\n#block[#set text(size: 22pt, fill: ${rgb(look.dim)})\n${body}]`}\n]]`;
    case 'quote':
      return `${titleBlock}#align(center + horizon)[#block(width: 85%)[#set text(size: 28pt, style: "italic")\n${body}]]`;
    case 'image':
      return `${titleBlock}#align(center + horizon)[${body}]`;
    case 'two-column':
      return `${titleBlock}#grid(columns: (1fr, 1fr), column-gutter: ${String(GUTTER)}pt, [\n${columns[0] ?? ''}\n], [\n${columns.slice(1).join('\n\n')}\n])`;
    case 'blank':
      return body;
    case 'content':
      return `${titleBlock}${body}`;
  }
}

/** The fence offsets and picture URLs of a slide's Markdown. */
export function embedsIn(doc: ParsedDoc): { fences: number[]; images: string[] } {
  const fences: number[] = [];
  const images: string[] = [];
  for (const node of walkTree(doc.tree)) {
    if (node.type === 'code' && (node.lang === 'mermaid' || node.lang === 'widget')) {
      fences.push(node.position?.start.offset ?? -1);
    } else if (node.type === 'image' && !images.includes(node.url)) {
      images.push(node.url);
    }
  }
  return { fences, images };
}

/** How full each slide is: its content's height against the content area's, by slide. */
export interface Fullness {
  readonly id: string;
  readonly height: number;
  readonly room: number;
}

/**
 * Measure each slide's content as it is laid out (pictures as boxes of the room they get), without drawing anything
 * from outside. Gives each slide's height in points, or a problem when Typst can't lay the deck out.
 */
export async function measureDeck(front: DeckFront, slides: readonly Slide[]): Promise<{ fullness: Fullness[] } | { problem: string }> {
  const files = new Map<string, Uint8Array>();
  const room = contentArea(front.size).height;
  const pages: string[] = [];
  const problems: string[] = [];
  for (const slide of slides) {
    const doc = parseDoc(slide.markdown);
    const found = embedsIn(doc);
    const titled = slideParts(slide, doc).title !== undefined;
    const budget = pictureBudget(slide.layout, front.size, titled, found.fences.length + found.images.length);
    const box = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="${String(budget.width)}" height="${String(budget.height)}"/>`);
    const name = shadowName(box, 'svg');
    files.set(name, box);
    const asset: Asset = { name, width: budget.width, height: budget.height };
    const assets: DocAssets = { fences: new Map(found.fences.map((offset) => [offset, asset])), images: new Map(found.images.map((url) => [url, asset])) };
    pages.push(`#page[\n${slideMarkup(slide, doc, front, assets, problems)}\n]`);
  }
  try {
    const out = await compileTypst(`${deckPreamble(front, true)}\n${pages.join('\n')}\n`, files);
    const fullness = slides.map((slide, index) => {
      const svg = out.svgs[index] ?? '';
      const height = Number(/<svg[^>]*\sheight="([\d.]+)pt"/.exec(svg)?.[1] ?? '0');
      return { id: slide.id, height, room };
    });
    return { fullness };
  } catch (error) {
    return { problem: error instanceof TypstFailed ? error.message : error instanceof Error ? error.message : String(error) };
  }
}

/** A whole deck as Typst: each slide's markup in a block of the content area's height, one page each. */
export function deckTypst(front: DeckFront, slides: ReadonlyArray<{ slide: Slide; doc: ParsedDoc; assets: DocAssets }>): { source: string; problems: string[] } {
  const room = contentArea(front.size);
  const problems: string[] = [];
  const pages = slides.map(({ slide, doc, assets }) => `#block(width: 100%, height: ${String(room.height)}pt, clip: true, breakable: false)[\n${slideMarkup(slide, doc, front, assets, problems)}\n]`);
  const meta = front.title === undefined ? '' : `#set document(title: ${str(front.title)}${front.author === undefined ? '' : `, author: ${str(front.author)}`})\n`;
  return { source: `${deckPreamble(front, false)}${meta}\n${pages.join('\n#pagebreak()\n')}\n`, problems };
}
