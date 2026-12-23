/**
 * A deck as Typst: one page per slide at the slide's size, the deck's look (theme, colours, fonts, scale) as a
 * preamble, each slide's own background (a colour, a gradient, a picture with dimming, a split picture), its brand
 * (footer, number, logo) and its layout as markup around the slide's Markdown (written by the documents' own converter,
 * `typstBody`), with panels, callouts and table looks drawn here. Each slide's content sits in a block of the content
 * area's exact height, clipped, so a slide that is too full never spills onto another page; the check measures the
 * same markup on pages of automatic height to say which slides are too full and by how much.
 */
import type { Root, RootContent, Table } from 'mdast';
import { boxColors, calloutColors, mix, panelLook, resolveLook, titleOn, type Fill, type Look } from '../../shared/deck-look.ts';
import { parseSlide, walkTree, type ParsedDoc } from '../markdown/parse.ts';
import { contentWidths, gridOf } from '../markdown/tables.ts';
import { str, typstBody, type Asset, type DocAssets } from '../markdown/typst.ts';
import { compileTypst } from '../render/offload.ts';
import { shadowName, TypstFailed } from '../render/typst.ts';
import { designLook, segmentNodes, slideDesign, type Segment, type SlideDesign } from './design.ts';
import { COLUMN_LAYOUTS, type DeckFront, type DeckLayout, type DeckSize, type Slide } from './parse.ts';

/** A slide's size in points (13.333 × 7.5 in and 10 × 7.5 in, PowerPoint's own). */
export const SLIDE_SIZES: Readonly<Record<DeckSize, { width: number; height: number }>> = {
  '16:9': { width: 960, height: 540 },
  '4:3': { width: 720, height: 540 },
};

/** The margins around a slide's content area, in points (the bottom one holds the footer and slide number). */
export const MARGIN = { x: 48, top: 36, bottom: 44 } as const;

/** The gap between a slide's columns, in points. */
export const GUTTER = 28;

/** The height of a deck's logo, in points. */
export const LOGO_HEIGHT = 26;

/** A deck's look from its front matter. */
export function lookOf(front: DeckFront): Look {
  return resolveLook(front);
}

/** The content area of a slide of a size, in points. */
export function contentArea(size: DeckSize): { width: number; height: number } {
  const slide = SLIDE_SIZES[size];
  return { width: slide.width - 2 * MARGIN.x, height: slide.height - MARGIN.top - MARGIN.bottom };
}

/** Where a slide's content goes across the content area: its offset from the left margin and its width, in points. */
export function textSpan(size: DeckSize, design: Pick<SlideDesign, 'split'>): { offset: number; width: number } {
  const area = contentArea(size);
  if (design.split === undefined) { return { offset: 0, width: area.width }; }
  const picture = SLIDE_SIZES[size].width * design.split.share;
  return { offset: design.split.side === 'left' ? picture : 0, width: Math.max(120, area.width - picture) };
}

/** The number of columns a layout has. */
export function columnCount(layout: DeckLayout): number {
  return COLUMN_LAYOUTS[layout] ?? 1;
}

/** The room a slide's pictures get: the width of their column and the height they may take, each. */
export function pictureBudget(layout: DeckLayout, size: DeckSize, titled: boolean, count: number, width = contentArea(size).width): { width: number; height: number } {
  const area = contentArea(size);
  const below = area.height - (titled ? 62 : 0);
  const columns = columnCount(layout);
  const column = (width - GUTTER * (columns - 1)) / columns;
  const share = layout === 'image' ? below - 18 : layout === 'content' || columns > 1 || layout === 'agenda' ? below * 0.78 : area.height * 0.5;
  return { width: column, height: Math.max(40, share / Math.max(1, count)) };
}

/** A colour for Typst. */
export function rgb(hex: string): string {
  return `rgb(${str(hex)})`;
}

/** A fill for Typst: a colour or a gradient from the top left to the bottom right. */
function paint(fill: Fill): string {
  return fill.kind === 'solid' ? rgb(fill.color) : `gradient.linear(${rgb(fill.from)}, ${rgb(fill.to)}, angle: 35deg)`;
}

/** A font list for Typst: the family, then Inter for any glyph it lacks. */
function fonts(family: string): string {
  return family === 'Inter' ? str(family) : `(${str(family)}, "Inter")`;
}

/** Points scaled by the deck's text scale. */
function sized(points: number, look: Look): string {
  return `${String(Math.round(points * look.scale * 10) / 10)}pt`;
}

/** The preamble of a deck: the page (slide) and its look. `measure` sets pages of the content width and any height. */
export function deckPreamble(front: DeckFront, measure: boolean): string {
  const look = lookOf(front);
  const slide = SLIDE_SIZES[front.size];
  const page = measure
    ? `#set page(width: ${String(contentArea(front.size).width)}pt, height: auto, margin: 0pt, fill: none)`
    : `#set page(width: ${String(slide.width)}pt, height: ${String(slide.height)}pt, margin: (left: ${String(MARGIN.x)}pt, right: ${String(MARGIN.x)}pt, top: ${String(MARGIN.top)}pt, bottom: ${String(MARGIN.bottom)}pt), fill: ${paint(look.fill)})`;
  return [
    page,
    `#set text(font: ${fonts(look.font.typst)}, size: ${sized(22, look)}, fill: ${rgb(look.text)}, lang: "en")`,
    '#set par(justify: false, leading: 0.55em, spacing: 0.9em)',
    `#show heading: set text(font: ${fonts(look.heading.typst)}, weight: "semibold")`,
    `#show heading.where(level: 1): set text(size: ${sized(30, look)})`,
    `#show heading.where(level: 2): set text(size: ${sized(25, look)})`,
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

/** The table fill the documents' converter writes, which slides replace with their look's. */
const DOC_TABLE_FILL = 'fill: (_, y) => if y == 0 { luma(240) },';

/** How the documents' converter writes a drawing's caption, which slides give their own secondary colour. */
const DOC_CAPTION = '#text(size: 0.85em, fill: luma(90))';

/**
 * Some nodes through the documents' own converter, their tables as wide as the room they have: columns share it by what
 * they hold (`contentWidths`), as the PowerPoint and HTML files draw them.
 */
function bodyOf(nodes: RootContent[], assets: DocAssets, problems: string[]): string {
  const tree: Root = { type: 'root', children: nodes };
  const out = typstBody(tree, assets);
  problems.push(...out.problems);
  const tables = [...walkTree(tree)].filter((node) => node.type === 'table');
  let at = 0;
  return out.source.replace(/#table\(\n {2}columns: \d+,/g, (whole) => {
    const table = tables[at];
    at += 1;
    return table === undefined ? whole : `#table(\n  columns: (${contentWidths(gridOf(table)).map((width) => `${String(Math.round(width * 10_000) / 100)}fr`).join(', ')},),`;
  });
}

/** Markup of some nodes, tables given the look's header fill. */
function markupOf(nodes: RootContent[], assets: DocAssets, problems: string[], look: Look): string {
  return bodyOf(nodes, assets, problems).split(DOC_TABLE_FILL).join(`fill: (_, y) => if y == 0 { ${rgb(look.code)} },`).split(DOC_CAPTION).join(`#text(size: 0.85em, fill: ${rgb(look.dim)})`);
}

/** A table in one of the looks. */
function tableMarkup(node: Table, look: Look, kind: string, assets: DocAssets, problems: string[]): string {
  const fill = {
    striped: `fill: (_, y) => if y == 0 { ${rgb(look.code)} } else if calc.even(y) { ${rgb(look.stripe)} },\n  stroke: (_, y) => if y == 0 { (bottom: 1pt + ${rgb(look.rule)}) } else { none },`,
    minimal: `fill: none,\n  stroke: (_, y) => if y == 0 { (bottom: 1.2pt + ${rgb(look.text)}) } else { (bottom: 0.5pt + ${rgb(look.rule)}) },`,
    grid: `fill: (_, y) => if y == 0 { ${rgb(look.code)} },\n  stroke: 0.9pt + ${rgb(look.rule)},`,
    'accent-header': `fill: (_, y) => if y == 0 { ${rgb(look.accent)} },\n  stroke: 0.5pt + ${rgb(look.rule)},`,
  }[kind] ?? `fill: (_, y) => if y == 0 { ${rgb(look.code)} },`;
  const table = bodyOf([node], assets, problems).split(DOC_TABLE_FILL).join(fill);
  return kind === 'accent-header' ? `#[#show table.cell.where(y: 0): set text(fill: ${rgb(look.onAccent)})\n${table}]` : table;
}

/** A column's segments as markup. */
function segmentsMarkup(segments: readonly Segment[], look: Look, assets: DocAssets, problems: string[]): string {
  return segments.map((segment) => {
    switch (segment.kind) {
      case 'flow': return markupOf(segment.nodes, assets, problems, look);
      case 'table': return tableMarkup(segment.node, look, segment.look, assets, problems);
      case 'callout': {
        const colors = calloutColors(segment.callout, look);
        const label = segment.title === '' ? colors.label : segment.title;
        return `#block(width: 100%, fill: ${rgb(colors.fill)}, stroke: (left: 4pt + ${rgb(colors.color)}), radius: 4pt, inset: (x: 14pt, y: 10pt))[#text(size: 0.8em, weight: "bold", fill: ${rgb(colors.color)})[${escapeText(label)}]\n\n${markupOf(segment.nodes, assets, problems, look)}]`;
      }
      case 'box': {
        const colors = boxColors(segment.tone, look);
        const inner = { ...panelLook(look, colors), dim: mix(colors.text, colors.fill, 0.35) };
        const links = inner.accent === look.accent ? '' : `#show link: set text(fill: ${rgb(inner.accent)})\n`;
        return `#block(width: 100%, fill: ${rgb(colors.fill)}, radius: 8pt, inset: 14pt)[#set text(fill: ${rgb(colors.text)})\n${links}${segmentsMarkup(segment.inner, inner, assets, problems)}]`;
      }
    }
  }).filter((text) => text !== '').join('\n\n');
}

/** Text escaped for Typst markup (as the documents' converter does). */
function escapeText(text: string): string {
  return text.replace(/[\\*_`#$@<>[\]~/=+\-"'^]/g, (char) => `\\${char}`);
}

/** A comparison column: its first heading as a header band, the rest in a panel. */
function comparisonColumn(segments: readonly Segment[], look: Look, assets: DocAssets, problems: string[]): string {
  const first = segments[0];
  const head = first?.kind === 'flow' && first.nodes[0]?.type === 'heading' ? first.nodes[0] : undefined;
  const rest: Segment[] = head === undefined || first?.kind !== 'flow' ? [...segments] : [{ kind: 'flow', nodes: first.nodes.slice(1) }, ...segments.slice(1)];
  const band = head === undefined ? '' : `#block(width: 100%, fill: ${rgb(look.accent)}, radius: 6pt, inset: (x: 12pt, y: 8pt), below: 10pt)[#text(font: ${fonts(look.heading.typst)}, fill: ${rgb(look.onAccent)}, weight: "bold")[${markupOf([{ type: 'paragraph', children: head.children }], assets, problems, look)}]]`;
  return `#block(width: 100%, fill: ${rgb(look.code)}, radius: 8pt, inset: 12pt)[\n${band}\n${segmentsMarkup(rest, look, assets, problems)}\n]`;
}

/** The least room between a slide's title and what is under it, and the room it has when the slide isn't full, in points. */
const TITLE_GAP = 16;
const TITLE_GAP_ROOMY = 30;
/** What the last line's letters reach under it, which a block's height leaves out. */
const TAILS = 8;

/** A slide's markup (without the block around it); `gap` is the room under its title, as Typst. */
export function slideMarkup(slide: Slide, design: SlideDesign, front: DeckFront, assets: DocAssets, problems: string[], gap = `${String(TITLE_GAP)}pt`): string {
  const look = designLook(lookOf(front), design);
  const title = design.title === undefined ? '' : markupOf([{ type: 'paragraph', children: design.title.children }], assets, problems, look);
  const columns = design.columns.map((column) => segmentsMarkup(column, look, assets, problems));
  const body = columns.join('\n\n');
  const heading = fonts(look.heading.typst);
  const titleColor = titleOn(look, design.color);
  const titleBlock = title === '' ? '' : `#block(width: 100%, below: ${gap})[#text(font: ${heading}, size: ${sized(32, look)}, weight: "bold", fill: ${rgb(titleColor)})[${title}]]\n`;
  const side = design.align === 'center' ? 'center' : 'left';
  const grid = (count: number, cells: string[]) => `#grid(columns: (${Array.from({ length: count }, () => '1fr').join(', ')}), column-gutter: ${String(GUTTER)}pt, ${cells.map((cell) => `[\n${cell}\n]`).join(', ')})`;
  let markup: string;
  switch (slide.layout) {
    case 'title':
    case 'title-image':
      markup = `#align(${side} + horizon)[\n#text(font: ${heading}, size: ${sized(44, look)}, weight: "bold", fill: ${rgb(look.text)})[${title}]\n${body === '' ? '' : `#v(14pt)\n#block[#set text(size: ${sized(24, look)}, fill: ${rgb(look.dim)})\n${body}]`}\n]`;
      break;
    case 'section':
      markup = `#align(left + horizon)[#block(stroke: (left: 6pt + ${rgb(look.accent)}), inset: (left: 20pt, y: 10pt))[\n#text(font: ${heading}, size: ${sized(40, look)}, weight: "bold")[${title}]\n${body === '' ? '' : `#v(8pt)\n#block[#set text(size: ${sized(22, look)}, fill: ${rgb(look.dim)})\n${body}]`}\n]]`;
      break;
    case 'big-number':
      markup = `#align(${side} + horizon)[\n#text(font: ${heading}, size: ${sized(110, look)}, weight: "bold", fill: ${rgb(titleColor)})[${title}]\n${body === '' ? '' : `#v(4pt)\n#block[#set text(size: ${sized(26, look)}, fill: ${rgb(look.dim)})\n${body}]`}\n]`;
      break;
    case 'quote':
      markup = `${titleBlock}#align(center + horizon)[#block(width: 85%)[#set text(size: ${sized(28, look)}, style: "italic")\n${body}]]`;
      break;
    case 'image':
      markup = `${titleBlock}#align(center + horizon)[${body}]`;
      break;
    case 'two-column':
      markup = `${titleBlock}${grid(2, [columns[0] ?? '', columns.slice(1).join('\n\n')])}`;
      break;
    case 'three-column':
      markup = `${titleBlock}${grid(3, [columns[0] ?? '', columns[1] ?? '', columns.slice(2).join('\n\n')])}`;
      break;
    case 'comparison':
      markup = `${titleBlock}${grid(2, [comparisonColumn(design.columns[0] ?? [], look, assets, problems), comparisonColumn(design.columns.slice(1).flat(), look, assets, problems)])}`;
      break;
    case 'agenda': {
      const number = `n => box(fill: ${rgb(look.accent)}, radius: 50%, width: 1.5em, height: 1.5em, align(center + horizon, text(fill: ${rgb(look.onAccent)}, weight: "bold", size: 0.8em, str(n))))`;
      markup = `${titleBlock}#[#set enum(numbering: ${number}, body-indent: 12pt, spacing: 0.9em)\n#show list: it => enum(..it.children.map(item => enum.item(item.body)))\n${body}]`;
      break;
    }
    case 'blank':
      markup = body;
      break;
    case 'content':
      markup = `${titleBlock}${body}`;
      break;
  }
  const own = [
    ...(design.color === undefined && look.text === lookOf(front).text ? [] : [`#set text(fill: ${rgb(look.text)})`]),
    ...(design.align === 'center' && slide.layout !== 'title' && slide.layout !== 'big-number' ? ['#set align(center)'] : []),
  ];
  return own.length === 0 ? markup : `${own.join('\n')}\n${markup}`;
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

/** The pictures drawn in a slide's flow (not its backdrop or split picture), counted for their share of the room. */
export function flowPictures(design: SlideDesign): number {
  let count = 0;
  for (const node of walkTree({ type: 'root', children: design.columns.flatMap(segmentNodes) })) {
    if ((node.type === 'code' && (node.lang === 'mermaid' || node.lang === 'widget')) || node.type === 'image') { count += 1; }
  }
  return count;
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
    const doc = parseSlide(slide.markdown);
    const design = slideDesign(slide, doc);
    const found = embedsIn(doc);
    const span = textSpan(front.size, design);
    const budget = pictureBudget(slide.layout, front.size, design.title !== undefined, flowPictures(design), span.width);
    const box = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="${String(budget.width)}" height="${String(budget.height)}"/>`);
    const name = shadowName(box, 'svg');
    files.set(name, box);
    const asset: Asset = { name, width: budget.width, height: budget.height };
    const assets: DocAssets = { fences: new Map(found.fences.map((offset) => [offset, asset])), images: new Map(found.images.map((url) => [url, asset])) };
    pages.push(`#page[#block(width: ${String(span.width)}pt)[\n${slideMarkup(slide, design, front, assets, problems)}\n]]`);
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

/** The deck-wide pictures a deck draws: its logo, mapped, with its size in points. */
export interface DeckAssets {
  readonly logo?: Asset;
}

/** A slide's backdrop and split pictures, mapped (by URL, in the slide's assets). */
export interface PagePictures {
  readonly backdrop?: Asset;
  readonly split?: Asset;
}

/** Whether a slide shows the deck's brand (footer, number, logo). */
export function branded(front: DeckFront, slide: Slide): boolean {
  return !(front.skipTitle && (slide.layout === 'title' || slide.layout === 'title-image'));
}

/** The page's own settings for a slide: its fill, background pictures, footer and logo. */
function pageArgs(front: DeckFront, slide: Slide, design: SlideDesign, pictures: PagePictures, deck: DeckAssets): string {
  const page = SLIDE_SIZES[front.size];
  const look = designLook(lookOf(front), design);
  const args: string[] = [];
  if (design.fill !== undefined) { args.push(`fill: ${paint(design.fill)}`); }
  const background: string[] = [];
  const picture = (asset: Asset | undefined, x: number, width: number, fit: string) => {
    if (asset === undefined || 'problem' in asset) { return; }
    background.push(`place(top + left, dx: ${String(x)}pt, image(${str(`/${asset.name}`)}, width: ${String(width)}pt, height: ${String(page.height)}pt, fit: ${str(fit)}))`);
  };
  if (design.backdrop !== undefined) {
    picture(pictures.backdrop, 0, page.width, design.backdrop.fit);
    if (design.dim > 0) { background.push(`place(top + left, rect(width: ${String(page.width)}pt, height: ${String(page.height)}pt, fill: rgb(0, 0, 0, ${String(Math.round(design.dim * 100))}%)))`); }
  }
  if (design.split !== undefined) {
    const width = page.width * design.split.share;
    picture(pictures.split, design.split.side === 'left' ? 0 : page.width - width, width, design.split.fit);
  }
  if (background.length > 0) { args.push(`background: {\n${background.join('\n')}\n}`); }
  const brand = branded(front, slide);
  const logo = deck.logo !== undefined && !('problem' in deck.logo) && brand ? deck.logo : undefined;
  const logoWidth = logo === undefined ? 0 : (logo.width / Math.max(1, logo.height)) * LOGO_HEIGHT;
  const footerText = brand && front.footer !== undefined ? `text(size: ${sized(11, look)}, fill: ${rgb(look.dim)})[${escapeText(front.footer)}]` : '';
  const number = brand && front.numbers ? `text(size: ${sized(10, look)}, fill: ${rgb(look.dim)}, counter(page).display())` : '';
  if (footerText === '' && number === '') {
    args.push('footer: none');
  } else {
    const pad = logo !== undefined && front.logoAt === 'bottom-left' ? logoWidth + 10 : 0;
    const right = logo !== undefined && front.logoAt === 'bottom-right' ? logoWidth + 10 : 0;
    args.push(`footer: context pad(left: ${String(pad)}pt, right: ${String(right)}pt, grid(columns: (1fr, auto), align(left, ${footerText === '' ? '[]' : footerText}), align(right, ${number === '' ? '[]' : number})))`);
  }
  if (logo !== undefined) {
    const v = front.logoAt.startsWith('top') ? 'top' : 'bottom';
    const h = front.logoAt.endsWith('left') ? 'left' : 'right';
    const dx = h === 'left' ? MARGIN.x : -MARGIN.x;
    const dy = v === 'top' ? 12 : -12;
    args.push(`foreground: place(${v} + ${h}, dx: ${String(dx)}pt, dy: ${String(dy)}pt, image(${str(`/${logo.name}`)}, height: ${String(LOGO_HEIGHT)}pt))`);
  }
  return args.join(', ');
}

/** One slide made for the deck: its parse, design, assets and page pictures. */
export interface TypstSlide {
  readonly slide: Slide;
  readonly doc: ParsedDoc;
  readonly design: SlideDesign;
  readonly assets: DocAssets;
  readonly pictures: PagePictures;
}

/** A whole deck as Typst: each slide's markup in a block of the content area's height on a page of its own. */
export function deckTypst(front: DeckFront, slides: readonly TypstSlide[], deck: DeckAssets = {}): { source: string; problems: string[] } {
  const room = contentArea(front.size);
  const problems: string[] = [];
  const pages = slides.map(({ slide, design, assets, pictures }) => {
    const span = textSpan(front.size, design);
    const titled = design.title !== undefined && !['title', 'title-image', 'section', 'big-number'].includes(slide.layout);
    const box = `block(width: ${String(span.width)}pt, height: ${String(room.height)}pt, clip: true, breakable: false`;
    // a title has PowerPoint's room under it, as far as the slide has any left: a full one keeps the least, which the check measures
    const inner = titled
      ? `#context {\n  let slide(gap) = [\n${slideMarkup(slide, design, front, assets, problems, 'gap')}\n]\n  let left = ${String(room.height - TAILS)}pt - measure(block(width: ${String(span.width)}pt, slide(${String(TITLE_GAP)}pt))).height\n  ${box}, slide(${String(TITLE_GAP)}pt + calc.max(0pt, calc.min(${String(TITLE_GAP_ROOMY - TITLE_GAP)}pt, left))))\n}`
      : `#${box})[\n${slideMarkup(slide, design, front, assets, problems)}\n]`;
    const placed = span.offset > 0 ? `#pad(left: ${String(span.offset)}pt)[${inner}]` : inner;
    return `#page(${pageArgs(front, slide, design, pictures, deck)})[\n${placed}\n]`;
  });
  const meta = front.title === undefined ? '' : `#set document(title: ${str(front.title)}${front.author === undefined ? '' : `, author: ${str(front.author)}`})\n`;
  return { source: `${deckPreamble(front, false)}${meta}\n${pages.join('\n')}\n`, problems };
}

