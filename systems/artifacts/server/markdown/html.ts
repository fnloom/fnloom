/**
 * Markdown (mdast) → one self-contained HTML file: every text escaped, raw HTML dropped, maths as MathML (KaTeX, so
 * the file needs no fonts), diagrams and widgets as inline SVG, pictures as data URLs, and one small stylesheet. It
 * fetches nothing when opened. A document's page setup becomes print CSS (`@page`: size, margins, running header and
 * footer), so printing it from a browser gives its pages; its look becomes a second stylesheet over the first.
 *
 * `toLiveHtml` writes the same document for the app's View: the same markup and styles, with the pictures, diagrams and
 * widgets left as places the app draws them live (`live.ts`), and its fonts apart, so the app asks for each only once.
 */
import katex from 'katex';
import type { Definition, FootnoteDefinition, Heading, Image, PhrasingContent, Root, RootContent, Table } from 'mdast';
import type { ContainerDirective, LeafDirective, TextDirective } from 'mdast-util-directive';
import type { Math as MathBlock } from 'mdast-util-math';
import { CALLOUT_LOOKS, hexColor, mix } from '../../shared/deck-look.ts';
import { PAPERS, RUNNING_SIDES, TOC_DEPTH, resolveDocLook, runningParts, type DocLook, type RunningLine } from '../../shared/doc-look.ts';
import { readWidgetFence } from '../../shared/embeds.ts';
import { fontFaceCss, fontFaces, type Italics } from '../render/fonts.ts';
import type { CodePiece } from '../render/typst.ts';
import { attribute, calloutName, classesOf, labelled } from './directives.ts';
import { captionOf, FLOAT_SHARE, onlyImage, placementOf, separateFloats, type Figure, type Figures, type Placement } from './figures.ts';
import type { Piece } from './citations.ts';
import { headingsOf, startsPage, tocDepth, type Headings } from './headings.ts';
import { boxOf, columnsOf, docColors, settingOf, spaceOf } from './layout.ts';
import { LIVE_STYLE, liveBox, liveLookStyle, livePicture } from './live.ts';
import { definitionsOf, isPhrasing, walkTree, type FrontMatter } from './parse.ts';
import { References } from './references.ts';
import { contentWidths, gridOf, tableOf, type TableSpec } from './tables.ts';
import { readTex } from './tex.ts';
import { LOGO_BOX, SPAN_SIZES } from './typst.ts';

/** What the HTML embeds: SVG for fences by start offset, data URLs for pictures by their URL. */
export interface HtmlAssets {
  readonly fences: ReadonlyMap<number, { readonly svg: string; readonly caption?: string; readonly stamp?: string } | { readonly problem: string }>;
  readonly images: ReadonlyMap<string, { readonly dataUrl: string } | { readonly problem: string }>;
  /** Code in its colours, by `codeKey`; what isn't there is plain. */
  readonly code?: ReadonlyMap<string, readonly CodePiece[]> | undefined;
}

/** The key a block of code is kept under. */
export function codeKey(lang: string, text: string): string {
  return `${lang}\n${text}`;
}

/** HTML-escaped text. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char);
}

/** A link target that can't run script. */
function safeUrl(url: string): string {
  const trimmed = url.trim();
  return /^(?:javascript|vbscript|data):/i.test(trimmed) ? '#' : trimmed;
}

const STYLE = `
:root { color-scheme: light; }
body { font: 16px/1.6 Inter, system-ui, -apple-system, "Segoe UI", sans-serif; color: #1f2328; max-width: 46rem; margin: 2.5rem auto; padding: 0 1.25rem; }
h1, h2, h3, h4 { line-height: 1.25; margin: 1.6em 0 0.5em; }
.title { text-align: center; margin-bottom: 0.2em; }
.byline { text-align: center; color: #59636e; margin-top: 0; }
a { color: #1d4ed8; }
code { font: 0.9em ui-monospace, "SFMono-Regular", Consolas, monospace; background: #f3f4f6; padding: 0.1em 0.3em; border-radius: 4px; }
pre { background: #f6f8fa; padding: 0.9rem 1rem; border-radius: 6px; overflow: auto; }
pre code { background: none; padding: 0; }
blockquote { margin: 1em 0; padding: 0.1em 1em; border-left: 3px solid #d0d7de; color: #424a53; }
table { border-collapse: collapse; margin: 1em 0; }
th, td { border: 1px solid #d0d7de; padding: 0.35em 0.7em; }
th { background: #f3f4f6; }
figure { margin: 1.5em 0; text-align: center; }
figure svg, figure img, p img { max-width: 100%; height: auto; }
figcaption { color: #59636e; font-size: 0.85em; }
.missing { border: 1px dashed #d0d7de; padding: 0.8em; color: #59636e; }
hr { border: 0; border-top: 1px solid #d0d7de; margin: 2em 0; }
.footnotes { font-size: 0.9em; color: #424a53; }
`;

/** What directives need on top, added only when a document uses one or a look of its own. */
const DIRECTIVE_STYLE = `
.callout { margin: 1.2em 0; padding: 0.7em 1em; border-left: 4px solid var(--c); border-radius: 0 6px 6px 0; background: var(--f); break-inside: avoid; }
.callout > :last-child { margin-bottom: 0; }
.callout-title { margin: 0 0 0.3em; font-weight: 700; color: var(--c); }
.page-break { height: 2rem; }
.toc { margin: 1.5em 0; }
.toc ul { list-style: none; margin: 0; padding: 0; }
.toc li { margin: 0.25em 0; }
.toc a { color: inherit; text-decoration: none; }
.toc a:hover { text-decoration: underline; }
.toc .toc-2 { padding-left: 1.4em; } .toc .toc-3 { padding-left: 2.8em; } .toc .toc-4 { padding-left: 4.2em; } .toc .toc-5 { padding-left: 5.6em; } .toc .toc-6 { padding-left: 7em; }
.toc .number, h1 .number, h2 .number, h3 .number, h4 .number, h5 .number, h6 .number { margin-right: 0.25em; }
kbd { font: 0.85em ui-monospace, Consolas, monospace; border: 1px solid #c9d1d9; border-bottom-width: 2px; border-radius: 4px; padding: 0.05em 0.4em; background: #f6f8fa; }
.smallcaps { font-variant-caps: small-caps; }
figure.align-left { text-align: left; } figure.align-right { text-align: right; }
.float-left { float: left; margin: 0.3em 1.4em 0.8em 0; } .float-right { float: right; margin: 0.3em 0 0.8em 1.4em; }
h1, h2, h3, h4, h5, h6, hr, pre, table, .callout, .box, .columns, .toc, .landscape, .page-break, figure:not(.float-left):not(.float-right) { clear: both; }
.callout, .box, .columns, .column { display: flow-root; }
caption { caption-side: top; text-align: left; color: #59636e; font-size: 0.85em; padding-bottom: 0.4em; }
th { text-align: left; } td, th { vertical-align: top; } [rowspan] { vertical-align: middle; }
.table-striped th, .table-striped td, .table-minimal th, .table-minimal td { border: none; }
.table-striped thead tr:last-child th { border-bottom: 1px solid #d0d7de; } .table-striped tbody tr:nth-child(even) td { background: #f6f7f9; }
.table-minimal th, .table-minimal td { background: none; border-bottom: 1px solid #d0d7de; } .table-minimal thead tr:last-child th { border-bottom: 2px solid currentColor; }
.table-grid th, .table-grid td { border-width: 1.5px; }
.table-accent-header th { background: var(--a); color: var(--o); }
.box { margin: 1.2em 0; padding: 0.9em 1.1em; border-radius: 6px; background: var(--f); break-inside: avoid; }
.box > :first-child, .column > :first-child, .columns.even > :first-child { margin-top: 0; } .box > :last-child, .column > :last-child { margin-bottom: 0; }
.box-title { font-weight: 700; margin: 0 0 0.4em; }
.box.own-text { color: var(--t); } .box.own-text > :not(pre):not(table):not(.callout) :is(a, code), .box.own-text :is(h1, h2, h3, h4, h5, h6, figcaption, blockquote, p > a) { color: inherit; }
.box.dark :is(pre, table, .callout, kbd, mark) { color: #1f2328; } .box.dark :is(table, .missing) { background: #fff; } .box.dark :not(pre) > code { background: rgb(255 255 255 / 0.18); }
.columns { margin: 1em 0; column-gap: var(--g); }
@media print, (min-width: 34rem) { .columns.even { columns: var(--n); } .columns.split { display: grid; grid-template-columns: var(--w); gap: 1em var(--g); } }
@media screen and (max-width: 34rem) { .float-left, .float-right { float: none; width: auto !important; max-width: none !important; margin: 1.5em 0; } }
.align-left, .align-left p { text-align: left; } .align-center, .align-center p { text-align: center; } .align-right, .align-right p { text-align: right; } .align-justify p { text-align: justify; hyphens: auto; }
.align-center table { margin-inline: auto; } .align-right table { margin-left: auto; } .align-center :is(ul, ol) { list-style-position: inside; padding: 0; }
.spaced p, .spaced li { line-height: inherit; } .paragraph-space p { margin: 0 0 var(--s); }
@page landscape { size: landscape; }
@media print { figure, tr { break-inside: avoid; } .page-break { height: 0; break-after: page; } .starts-page { break-before: page; } .landscape { page: landscape; } }
`;

/** The columns of aligned equations, cases and matrices, whose `columnalign` Chromium doesn't read; added only when a document has one. */
const MATH_TABLE_STYLE = `
mtable[columnalign^="left"] > mtr > mtd, mtable[columnalign^="right left"] > mtr > mtd:nth-child(even) { text-align: left; }
mtable[columnalign^="right"] > mtr > mtd { text-align: right; }
mtable[columnalign^="right left"][columnspacing^="0em"] > mtr > mtd { padding-inline: 0; }
`;

/** What numbered equations, references and a list of sources need on top, added only when a document has one. */
const REFERENCE_STYLE = `
a.ref { text-decoration: none; } a.ref:hover { text-decoration: underline; }
.equation { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 1em; margin: 1em 0; overflow: auto hidden; }
.equation > :first-child { grid-column: 2; } .equation > .number { grid-column: 3; justify-self: end; }
.sources { margin: 1em 0; } .sources p { margin: 0 0 0.6em; padding-left: 2em; text-indent: -2em; text-align: left; overflow-wrap: anywhere; break-inside: avoid; }
.sources.numbered p { display: grid; grid-template-columns: minmax(1.6em, max-content) minmax(0, 1fr); gap: 0.6em; padding-left: 0; text-indent: 0; }
:is(h1, h2, h3, h4, h5, h6, figure, table, .callout, .equation, .sources p):target { outline: 2px solid color-mix(in srgb, currentColor 30%, transparent); outline-offset: 4px; border-radius: 2px; }
`;

/** Text as a CSS string. */
function cssString(text: string): string {
  return `"${text.replace(/[\\"<]/g, (char) => `\\${char.charCodeAt(0).toString(16)} `).replace(/\s*\n\s*/g, ' ')}"`;
}

/** A running line as the page's margin boxes. */
function marginBoxes(at: 'top' | 'bottom', line: RunningLine | undefined, front: FrontMatter): string {
  if (line === undefined) { return ''; }
  return RUNNING_SIDES.flatMap((side) => {
    const parts = runningParts(line[side] ?? '', front);
    return parts.length === 0 ? [] : [`@${at}-${side} { content: ${parts.map((part) => ('text' in part ? cssString(part.text) : `counter(${part.field})`)).join(' ')}; font-size: 0.8em; color: #59636e; }`];
  }).join(' ');
}

/** The first page without its header (and, for a title page, its footer). */
function firstPageCss(look: DocLook): string {
  if (look.firstHeader) { return ''; }
  const none = (at: 'top' | 'bottom', line: RunningLine | undefined) => RUNNING_SIDES.filter((side) => line?.[side] !== undefined).map((side) => `@${at}-${side} { content: none; }`);
  const boxes = [...none('top', look.header), ...(look.titlePage ? none('bottom', look.footer) : [])];
  return boxes.length === 0 ? '' : `@page :first { ${boxes.join(' ')} }\n`;
}

/** The font families a look is set in. */
function familiesOf(look: DocLook): string[] {
  return [...new Set([look.font.name, look.heading.name])];
}

/** The stylesheet of a document with a look or page of its own; its fonts are embedded unless they go apart (`undefined`). */
function lookStyle(front: FrontMatter, look: DocLook, italics: Italics | undefined): string {
  const paper = PAPERS[look.paper].css;
  const faces = (italics === undefined ? [] : familiesOf(look).flatMap((family) => fontFaceCss(family, italics))).map((rule) => `${rule}\n`).join('');
  // on a screen text is a little larger than on paper: 11pt reads as 16px
  const screen = Math.round((look.size / 11) * 160) / 10;
  const scaled = look.scale.map((scale, index) => `h${String(index + 1)}:not(.title) { font-size: ${String(scale)}em; }`).join(' ');
  const running = `${marginBoxes('top', look.header, front)} ${marginBoxes('bottom', look.footer, front)}`.trim();
  return `${faces}@page { size: ${paper} ${look.landscape ? 'landscape' : 'portrait'}; margin: ${look.margins.y} ${look.margins.x}; ${running} }
@page landscape { size: ${paper} landscape; }
${firstPageCss(look)}body { font-family: ${look.font.css}; font-size: ${String(screen)}px;${look.lineHeight === undefined ? '' : ` line-height: ${String(look.lineHeight)};`} }
h1, h2, h3, h4, h5, h6 { font-family: ${look.heading.css};${look.headingColor === undefined ? '' : ` color: ${look.headingColor};`} }
${scaled}
${look.headingRule ? `h1:not(.title) { border-bottom: 1px solid ${look.accent}; padding-bottom: 0.2em; }\n` : ''}${look.justify ? 'p { text-align: justify; hyphens: auto; }\n' : ''}${look.paragraphSpace === undefined ? '' : `p { margin: 0 0 ${look.paragraphSpace}; }\n`}main a { color: ${look.accent}; }
${look.columns > 1 ? `@media print, (min-width: 60rem) { main { columns: ${String(look.columns)}; column-gap: 2.2em; } main :is(h1, h2, h3, h4, h5, h6) { break-after: avoid; } .landscape { column-span: all; } }\n` : ''}.title-block { text-align: ${look.titleAlign}; margin-bottom: 2em; }
.title-block .title-rule { border-top: 2px solid ${look.accent}; margin: 1em 0; }
.title-block .title { text-align: inherit; margin: 0 0 0.2em; font-size: ${String(Math.round((look.titleSize / look.size) * 100) / 100)}em; }
.title-block .subtitle { text-align: inherit; margin: 0 0 0.4em; font-size: 1.25em; color: #424a53; }
.title-block .byline { text-align: inherit; margin: 0; }
.title-block .abstract { text-align: left; margin: 1.2em ${look.titleAlign === 'center' ? '2.5em' : '0'} 0; }
.title-block .logo { max-width: ${String(LOGO_BOX.width)}pt; max-height: ${String(LOGO_BOX.height)}pt; display: inline-block; margin-bottom: 0.8em; }
.toc-title { font: 600 1.2em ${look.heading.css}; margin: 0 0 0.5em;${look.headingColor === undefined ? '' : ` color: ${look.headingColor};`} }
@media print { body { max-width: none; margin: 0; padding: 0; font-size: ${String(look.size)}pt; } .title-page { min-height: 90vh; display: flex; flex-direction: column; justify-content: center; break-after: page; }${look.titlePage ? ' .title-page + .toc { break-after: page; }' : ''} }
`;
}

/** A part as a percentage. */
function percent(share: number): string {
  return `${String(Math.round(share * 10000) / 100)}%`;
}

/** Table columns by their parts of the width. */
function columnsHtml(widths: readonly number[]): string {
  return `<colgroup>${widths.map((width) => `<col style="width: ${percent(width)}">`).join('')}</colgroup>`;
}

function widthCss({ width }: Placement): string | undefined {
  return width === undefined ? undefined : 'share' in width ? percent(width.share) : width.length;
}

/** A picture's size as CSS: it keeps its shape, and is never wider than its room. '' when it gives none. */
function sizeCss(placement: Placement): string {
  const width = widthCss(placement);
  const { height } = placement;
  if (width === undefined) { return height === undefined ? '' : `height: ${height}; width: auto; max-width: 100%; object-fit: contain`; }
  return `width: ${width}; max-width: 100%; height: auto${height === undefined ? '' : `; max-height: ${height}; object-fit: contain`}`;
}

/** A drawing at a size of its own: it scales by its view box, so one without gets the size it was drawn at. */
function sizedSvg(svg: string, style: string): string {
  const open = /^<svg[^>]*>/.exec(svg)?.[0] ?? '';
  const [width, height] = ['width', 'height'].map((name) => new RegExp(`\\s${name}="([\\d.]+)"`).exec(open)?.[1]);
  const box = open.includes('viewBox') || width === undefined || height === undefined ? '' : ` viewBox="0 0 ${width} ${height}"`;
  return svg.replace(/^<svg/, `<svg${box} style="${style}"`);
}

/** A document's look, headings and references, and whether every heading gets an id to link to. */
interface HtmlDoc {
  readonly look: DocLook;
  readonly headings: Headings;
  readonly references: References;
  readonly linked: boolean;
}

/** The converter over one tree. */
class HtmlWriter {
  readonly #defs: Map<string, Definition>;
  readonly #notes: Map<string, FootnoteDefinition>;
  readonly #used: string[] = [];
  readonly #assets: HtmlAssets;
  /** The document's look and headings; none for a slide. */
  readonly #doc: HtmlDoc | undefined;
  readonly #figures: Figures;
  /** Whether pictures, diagrams and widgets are left as places the app draws them. */
  readonly #live: boolean;
  /** Whether anything needs the directives' stylesheet. */
  directives = false;
  /** Whether anything needs the references' stylesheet. */
  references = false;
  /** The italics its text uses. */
  italics: Italics = { italic: false, boldItalic: false };
  #bold = 0;
  #italic = 0;

  constructor(tree: Root, assets: HtmlAssets, doc?: HtmlDoc, live = false) {
    this.#live = live;
    this.#assets = assets;
    this.#doc = doc;
    this.#figures = doc?.references.figures ?? new Map();
    if (this.#figures.size > 0) { this.directives = true; }
    const found = definitionsOf(tree);
    this.#defs = found.defs;
    this.#notes = found.notes;
  }

  blocks(nodes: readonly RootContent[]): string {
    return (this.#doc === undefined ? nodes : separateFloats(nodes)).map((node) => this.block(node)).filter((text) => text !== '').join('\n');
  }

  block(node: RootContent): string {
    if (isPhrasing(node)) { return node.type === 'html' ? '' : `<p>${this.phrase(node)}</p>`; }
    switch (node.type) {
      case 'heading': return this.heading(node);
      case 'paragraph': return this.figureOf(node) ?? `<p>${this.inline(node.children)}</p>`;
      case 'thematicBreak': return '<hr>';
      case 'blockquote': return `<blockquote>${this.blocks(node.children)}</blockquote>`;
      case 'list': {
        const tag = node.ordered === true ? 'ol' : 'ul';
        const start = node.ordered === true && node.start !== null && node.start !== undefined && node.start !== 1 ? ` start="${String(node.start)}"` : '';
        const items = node.children.map((item) => {
          const box = item.checked === true ? '<input type="checkbox" checked disabled> ' : item.checked === false ? '<input type="checkbox" disabled> ' : '';
          const body = item.children.map((child) => (child.type === 'paragraph' && node.spread !== true && this.figureOf(child) === undefined ? this.inline(child.children) : this.block(child))).join('\n');
          return `<li>${box}${body}</li>`;
        });
        return `<${tag}${start}>${items.join('')}</${tag}>`;
      }
      case 'code': return this.figureOf(node) ?? this.code(node.lang ?? undefined, node.value, node.position?.start.offset ?? -1);
      case 'math': return this.equation(node);
      case 'table': return this.table(node);
      case 'containerDirective': return this.container(node);
      case 'leafDirective': return this.leaf(node);
      case 'yaml': case 'definition': case 'footnoteDefinition': case 'listItem': case 'tableRow': case 'tableCell': return '';
    }
  }

  heading(node: Heading): string {
    const entry = this.#doc?.headings.entries.get(node);
    const own = node.data?.attributes?.id !== undefined;
    const id = entry !== undefined && (own || this.#doc?.linked === true || this.#doc?.references.isTarget(entry.id, node) === true) ? ` id="${escapeHtml(entry.id)}"` : '';
    const breaks = this.#doc !== undefined && startsPage(node, this.#doc.look);
    if (breaks) { this.directives = true; }
    const number = entry?.number === undefined ? '' : `<span class="number">${entry.number}</span> `;
    const tag = `h${String(node.depth)}`;
    return `<${tag}${id}${breaks ? ' class="starts-page"' : ''}>${number}${this.bold(() => this.inline(node.children))}</${tag}>`;
  }

  container(node: ContainerDirective): string {
    this.directives = true;
    const { label, content } = labelled(node);
    const callout = calloutName(node);
    if (callout !== undefined) {
      const { color, label: word } = CALLOUT_LOOKS[callout];
      const id = attribute(node, 'id');
      return `<aside${id === undefined ? '' : ` id="${escapeHtml(id)}"`} class="callout callout-${callout}" style="--c: ${color}; --f: ${mix('#ffffff', color, 0.08)}"><p class="callout-title">${label.length === 0 ? word : this.inline(label)}</p>${this.blocks(content)}</aside>`;
    }
    const inline = label.length === 0 ? '' : this.inline(label);
    switch (node.name) {
      case 'landscape': return `<section class="landscape">${this.blocks(content)}</section>`;
      case 'table': {
        const spec = tableOf(node);
        return spec === undefined ? this.blocks(node.children) : [this.gridTable(spec, this.#figures.get(node)), this.blocks(spec.rest)].filter((text) => text !== '').join('\n');
      }
      case 'box': {
        const { fill, text, dark } = boxOf(node, this.look);
        return this.set(node, ['box', ...(text === undefined ? [] : ['own-text']), ...(dark ? ['dark'] : [])], [`--f: ${fill}`, ...(text === undefined ? [] : [`--t: ${text}`])], `${inline === '' ? '' : `<p class="box-title">${inline}</p>`}${this.blocks(content)}`);
      }
      case 'columns': return this.columns(node);
      case 'block': case 'center': case 'right': case 'left': case 'justify': return this.set(node, [], [], this.blocks(node.children));
      default: return this.blocks(node.children);
    }
  }

  /** The document's look (a slide never asks). */
  get look(): DocLook {
    return this.#doc?.look ?? resolveDocLook({});
  }

  /** A block with its own alignment and spacing beside its classes and variables. */
  set(node: ContainerDirective, classes: readonly string[], styles: readonly string[], body: string): string {
    const { align, lineHeight, space } = settingOf(node);
    const names = [...classes, ...(align === undefined ? [] : [`align-${align}`]), ...(lineHeight === undefined ? [] : ['spaced']), ...(space === undefined ? [] : ['paragraph-space'])];
    const style = [...styles, ...(lineHeight === undefined ? [] : [`line-height: ${String(lineHeight)}`]), ...(space === undefined ? [] : [`--s: ${space}`])];
    return `<div${names.length === 0 ? '' : ` class="${names.join(' ')}"`}${style.length === 0 ? '' : ` style="${style.join('; ')}"`}>${body}</div>`;
  }

  columns(node: ContainerDirective): string {
    const { count, pieces, widths, gap } = columnsOf(node);
    if (pieces.length < 2) { return `<div class="columns even" style="--n: ${String(count)}; --g: ${gap}">${this.blocks(pieces[0] ?? [])}</div>`; }
    const sizes = widths === undefined ? `repeat(${String(count)}, minmax(0, 1fr))` : widths.map((width) => `minmax(0, ${percent(width).replace('%', 'fr')})`).join(' ');
    return `<div class="columns split" style="--w: ${sizes}; --g: ${gap}">${pieces.map((piece) => `<div class="column">${this.blocks(piece)}</div>`).join('')}</div>`;
  }

  /** A `:::table`: its caption, column widths, header rows, look and merged cells. */
  gridTable({ grid, look, widths }: TableSpec, figure: Figure | undefined): string {
    const caption = this.captionHtml(figure);
    const colors = docColors(this.look);
    const style = ['width: 100%', ...(look === 'accent-header' ? [`--a: ${colors.accent}`, `--o: ${colors.onAccent}`] : [])];
    const rows = grid.rows.map((row, y) => `<tr>${row.map((cell) => {
      const tag = y < grid.header ? 'th' : 'td';
      const side = grid.align[cell.column];
      return `<${tag}${cell.columns > 1 ? ` colspan="${String(cell.columns)}"` : ''}${cell.rows > 1 ? ` rowspan="${String(cell.rows)}"` : ''}${side === undefined ? '' : ` style="text-align:${side}"`}>${cell.node === undefined ? '' : this.inline(cell.node.children)}</${tag}>`;
    }).join('')}</tr>`);
    const head = rows.slice(0, grid.header).join('');
    return this.wide(`<table${figure?.id === undefined ? '' : ` id="${escapeHtml(figure.id)}"`}${look === undefined ? '' : ` class="table-${look}"`} style="${style.join('; ')}">${caption === '' ? '' : `<caption>${caption}</caption>`}`
      + `${columnsHtml(widths)}${head === '' ? '' : `<thead>${head}</thead>`}<tbody>${rows.slice(grid.header).join('')}</tbody></table>`);
  }

  /** A table in the app scrolls sideways when the screen is narrower than it. */
  wide(table: string): string {
    return this.#live ? `<div class="wide">${table}</div>` : table;
  }

  /** A figure's caption line; '' when it has none. */
  captionHtml(figure: Figure | undefined, drawn?: { readonly caption?: string; readonly stamp?: string }): string {
    const { label, text } = captionOf(figure, drawn);
    return [label === undefined ? '' : `<strong>${escapeHtml(label)}</strong>`, text === undefined ? '' : escapeHtml(text)].filter((part) => part !== '').join(': ');
  }

  /** A picture, diagram or widget at its size, on its side, with its caption; undefined when it has none of that. */
  figureOf(node: RootContent): string | undefined {
    const own = onlyImage(node) ?? (node.type === 'code' ? node : undefined);
    const figure = own === undefined ? undefined : this.#figures.get(own);
    if (own === undefined || figure === undefined) { return undefined; }
    const { placement } = figure;
    const { float, align } = placement;
    const drawn = own.type === 'code' ? this.#assets.fences.get(own.position?.start.offset ?? -1) : undefined;
    const fence = drawn === undefined || 'problem' in drawn ? undefined : drawn;
    // beside the text the figure has the width, so its caption keeps to it; else the picture has it
    const width = widthCss(placement);
    const own100 = float !== undefined && width !== undefined;
    const size = float === undefined ? sizeCss(placement) : sizeCss({ ...(own100 ? { width: { share: 1 } } : {}), ...(placement.height === undefined ? {} : { height: placement.height }) });
    const picture = own.type === 'image' ? this.image(own.url, own.alt ?? '', size) : this.#live ? this.liveFence(own.lang ?? '', own.value, own100 ? '100%' : width) : fence === undefined ? this.code(own.lang ?? undefined, own.value, own.position?.start.offset ?? -1) : size === '' ? fence.svg : sizedSvg(fence.svg, size);
    const caption = this.captionHtml(figure, fence);
    const classes = [...(float === undefined ? align === undefined || align === 'center' ? [] : [`align-${align}`] : [`float-${float}`])];
    const style = float === undefined ? '' : own100 ? `width: ${width}` : `max-width: ${percent(FLOAT_SHARE)}`;
    return `<figure${figure.id === undefined ? '' : ` id="${escapeHtml(figure.id)}"`}${classes.length === 0 ? '' : ` class="${classes.join(' ')}"`}${style === '' ? '' : ` style="${style}"`}>${picture}${caption === '' ? '' : `<figcaption>${caption}</figcaption>`}</figure>`;
  }

  leaf(node: LeafDirective): string {
    this.directives = true;
    if (node.name === 'pagebreak') { return '<div class="page-break"></div>'; }
    if (node.name === 'space') { return `<div class="space" style="height: ${spaceOf(node)}"></div>`; }
    if (node.name === 'toc') { return this.contents(this.inline(node.children), tocDepth(attribute(node, 'depth'), TOC_DEPTH)); }
    if (node.name === 'bibliography') { return this.sources(node); }
    return '';
  }

  /** The contents: a linked list of the headings, its levels counted from the highest. `title` is HTML. */
  contents(title: string, depth: number): string {
    if (this.#doc === undefined || this.#doc.headings.entries.size === 0) { return ''; }
    const { base, entries } = this.#doc.headings;
    const items = [...entries.values()].filter((entry) => entry.depth < base + depth).map((entry) =>
      `<li class="toc-${String(entry.depth - base + 1)}"><a href="#${escapeHtml(entry.id)}">${entry.number === undefined ? '' : `<span class="number">${entry.number}</span> `}${escapeHtml(entry.text)}</a></li>`);
    return `<nav class="toc">${title === '' ? '' : `<p class="toc-title">${title}</p>`}<ul>${items.join('')}</ul></nav>`;
  }

  /** The list of sources, each with the id its citations lead to. */
  sources(node: LeafDirective): string {
    const { listed = [], anchored = false } = this.#doc?.references.sources(node) ?? {};
    if (listed.length === 0) { return ''; }
    this.references = true;
    const title = node.children.length === 0 ? '' : `<p><strong>${this.bold(() => this.inline(node.children))}</strong></p>\n`;
    const entries = listed.map(({ id, mark, text }) => {
      const words = this.inline(text);
      return `<p${anchored ? ` id="${escapeHtml(id)}"` : ''}>${mark === undefined ? words : `<span>${mark}</span><span>${words}</span>`}</p>`;
    });
    return `${title}<div class="sources${listed[0]?.mark === undefined ? '' : ' numbered'}" role="doc-bibliography">\n${entries.join('\n')}\n</div>`;
  }

  /** The words of a reference or citation, linked to what they name. */
  pieces(pieces: readonly Piece[]): string {
    this.references = true;
    return pieces.map(({ text, target }) => (target === undefined ? escapeHtml(text) : `<a class="ref" href="#${escapeHtml(encodeURIComponent(target))}">${escapeHtml(text)}</a>`)).join('');
  }

  /** An inline directive: a reference, a citation, a styled span, a key or a highlight. */
  span(node: TextDirective): string {
    this.directives = true;
    const pieces = this.#doc?.references.pieces(node);
    if (pieces !== undefined) { return this.pieces(pieces); }
    const text = this.inline(node.children);
    if (node.name === 'kbd' || node.name === 'mark') { return `<${node.name}>${text}</${node.name}>`; }
    if (node.name !== 'span') { return text; }
    const wanted = attribute(node, 'color');
    const color = wanted === 'accent' ? this.#doc?.look.accent : hexColor(wanted);
    const size = SPAN_SIZES[attribute(node, 'size') ?? ''];
    const style = [...(color === undefined ? [] : [this.#live ? `--x: ${color}` : `color: ${color}`]), ...(size === undefined ? [] : [`font-size: ${String(size)}em`])].join('; ');
    const classes = [...(classesOf(node).includes('smallcaps') ? ['smallcaps'] : []), ...(this.#live && color !== undefined ? ['tint'] : [])];
    return `<span${classes.length === 0 ? '' : ` class="${classes.join(' ')}"`}${style === '' ? '' : ` style="${style}"`}>${text}</span>`;
  }

  code(lang: string | undefined, value: string, offset: number): string {
    if (this.#live && (lang === 'mermaid' || lang === 'widget')) { return `<figure>${this.liveFence(lang, value, undefined)}</figure>`; }
    if (lang === 'mermaid' || lang === 'widget') {
      const asset = this.#assets.fences.get(offset);
      if (asset === undefined || 'problem' in asset) {
        return `<div class="missing">${escapeHtml(asset === undefined ? `${lang === 'mermaid' ? 'Diagram' : 'Widget'}: not drawn` : asset.problem)}</div>`;
      }
      return `<figure>${asset.svg}${asset.caption === undefined ? '' : `<figcaption>${escapeHtml(asset.caption)}</figcaption>`}</figure>`;
    }
    const cls = lang === undefined || lang === '' ? '' : ` class="language-${escapeHtml(lang)}"`;
    const pieces = lang === undefined ? undefined : this.#assets.code?.get(codeKey(lang, value));
    const words = pieces === undefined ? escapeHtml(value) : pieces.map(({ text, color }) => (color === undefined ? escapeHtml(text) : `<span${this.#live ? ` class="tint" style="--x: ${color}"` : ` style="color: ${color}"`}>${escapeHtml(text)}</span>`)).join('');
    return `<pre${this.#live ? ' data-live="code"' : ''}><code${cls}>${words}</code></pre>`;
  }

  /** The place of a diagram or widget the app draws. */
  liveFence(lang: string, value: string, width: string | undefined): string {
    const read = lang === 'widget' ? readWidgetFence(value) : undefined;
    return read?.ok === false ? `<div class="missing">${escapeHtml(read.problem)}</div>` : liveBox(lang === 'widget' ? 'widget' : 'diagram', value, width);
  }

  table(node: Table): string {
    const align = node.align ?? [];
    const row = (cells: Table['children'][number], tag: 'th' | 'td') => `<tr>${cells.children.map((cell, index) => {
      const side = align[index];
      return `<${tag}${side === null || side === undefined ? '' : ` style="text-align:${side}"`}>${this.inline(cell.children)}</${tag}>`;
    }).join('')}</tr>`;
    const [head, ...rows] = node.children;
    // in a document with a look a table spans the text, as in every other format
    const spans = this.#doc?.look.styled === true;
    return this.wide(`<table${spans ? ' style="width: 100%"' : ''}>${spans ? columnsHtml(contentWidths(gridOf(node))) : ''}${head === undefined ? '' : `<thead>${row(head, 'th')}</thead>`}<tbody>${rows.map((one) => row(one, 'td')).join('')}</tbody></table>`);
  }

  /** An equation, with its number at the right when it has one. */
  equation(node: MathBlock): string {
    const id = node.data?.attributes?.id;
    if (id === undefined) { return `<p>${this.math(node.value, true)}</p>`; }
    this.references = true;
    const number = this.#doc?.references.equation(node);
    return `<div class="equation" id="${escapeHtml(id)}">${this.math(node.value, true)}${number === undefined ? '' : `<span class="number">(${String(number)})</span>`}</div>`;
  }

  math(tex: string, display: boolean): string {
    return katex.renderToString(readTex(tex), { displayMode: display, output: 'mathml', throwOnError: false });
  }

  image(url: string | undefined, alt: string, size = ''): string {
    if (this.#live && url !== undefined) { return livePicture(url, alt, size); }
    const asset = url === undefined ? undefined : this.#assets.images.get(url);
    if (asset === undefined || 'problem' in asset) { return `<span class="missing">${escapeHtml(asset === undefined ? `${alt || 'Picture'}: not included` : asset.problem)}</span>`; }
    return `<img src="${asset.dataUrl}" alt="${escapeHtml(alt)}"${size === '' ? '' : ` style="${size}"`}>`;
  }

  /** A picture in a line of text, at its own size when it gives one. */
  inlineImage(node: Image): string {
    return this.image(node.url, node.alt ?? '', sizeCss(placementOf(node.data?.attributes?.values ?? {})));
  }

  /** Write what is set in bold, or in italics, noting which faces that takes. */
  bold(write: () => string): string {
    this.#bold += 1;
    if (this.#italic > 0) { this.italics = { italic: true, boldItalic: true }; }
    const text = write();
    this.#bold -= 1;
    return text;
  }

  slanted(write: () => string): string {
    this.#italic += 1;
    this.italics = { italic: true, boldItalic: this.italics.boldItalic || this.#bold > 0 };
    const text = write();
    this.#italic -= 1;
    return text;
  }

  inline(nodes: readonly PhrasingContent[]): string {
    return nodes.map((node) => this.phrase(node)).join('');
  }

  phrase(node: PhrasingContent): string {
    switch (node.type) {
      case 'text': return escapeHtml(node.value);
      case 'emphasis': return `<em>${this.slanted(() => this.inline(node.children))}</em>`;
      case 'strong': return `<strong>${this.bold(() => this.inline(node.children))}</strong>`;
      case 'delete': return `<del>${this.inline(node.children)}</del>`;
      case 'inlineCode': return `<code>${escapeHtml(node.value)}</code>`;
      case 'break': return '<br>';
      case 'link': return `<a href="${escapeHtml(safeUrl(node.url))}">${this.inline(node.children)}</a>`;
      case 'linkReference': {
        const def = this.#defs.get(node.identifier);
        return def === undefined ? this.inline(node.children) : `<a href="${escapeHtml(safeUrl(def.url))}">${this.inline(node.children)}</a>`;
      }
      case 'image': return this.inlineImage(node);
      case 'imageReference': return this.image(this.#defs.get(node.identifier)?.url, node.alt ?? '');
      case 'inlineMath': return this.math(node.value, false);
      case 'textDirective': return this.span(node);
      case 'html': return '';
      case 'footnoteReference': {
        if (!this.#notes.has(node.identifier)) { return ''; }
        if (!this.#used.includes(node.identifier)) { this.#used.push(node.identifier); }
        const number = this.#used.indexOf(node.identifier) + 1;
        return `<sup><a href="#fn-${escapeHtml(node.identifier)}" id="ref-${escapeHtml(node.identifier)}">${String(number)}</a></sup>`;
      }
    }
  }

  footnotes(): string {
    if (this.#used.length === 0) { return ''; }
    const items = this.#used.map((id) => {
      const note = this.#notes.get(id);
      const body = note === undefined ? '' : note.children.map((child) => (child.type === 'paragraph' ? this.inline(child.children) : this.block(child))).join(' ');
      return `<li id="fn-${escapeHtml(id)}">${body} <a href="#ref-${escapeHtml(id)}">↩</a></li>`;
    });
    return `<hr><ol class="footnotes">${items.join('')}</ol>`;
  }
}

/** The title, subtitle, byline, logo and abstract of a document with a look of its own. */
function lookTitle(front: FrontMatter, look: DocLook, byline: string, assets: HtmlAssets, live: boolean): string {
  const logo = front.logo === undefined || live ? undefined : assets.images.get(front.logo);
  const parts = [
    ...(live && front.logo !== undefined ? [`<div>${livePicture(front.logo, 'Logo', '', 'logo')}</div>`] : []),
    ...(logo === undefined || 'problem' in logo ? [] : [`<img class="logo" src="${logo.dataUrl}" alt="Logo">`]),
    ...(front.title === undefined ? [] : [`<h1 class="title">${escapeHtml(front.title)}</h1>`]),
    ...(front.subtitle === undefined ? [] : [`<p class="subtitle">${escapeHtml(front.subtitle)}</p>`]),
    ...(byline === '' ? [] : [`<p class="byline">${byline}</p>`]),
    ...(look.titleRule ? ['<hr class="title-rule">'] : []),
    ...(front.abstract === undefined ? [] : [`<div class="abstract">${front.abstract.split(/\n\s*\n/).map((one) => `<p>${escapeHtml(one.trim())}</p>`).join('')}</div>`]),
  ];
  return [front.title, front.subtitle, front.abstract, front.logo, byline || undefined].every((part) => part === undefined) ? '' : `<header class="title-block${look.titlePage ? ' title-page' : ''}">\n${parts.join('\n')}\n</header>\n`;
}

/** Write a parsed document as one HTML file. */
export function toHtml(tree: Root, front: FrontMatter, title: string, assets: HtmlAssets): string {
  return write(tree, front, title, assets, false).html;
}

/** Nothing is drawn for the app: it draws pictures, diagrams and widgets itself. */
const NOTHING_DRAWN: HtmlAssets = { fences: new Map(), images: new Map() };

/** Write a parsed document for the app's View, with the fonts it is set in apart. */
export function toLiveHtml(tree: Root, front: FrontMatter, title: string, code: HtmlAssets['code'] = new Map()): { readonly html: string; readonly fonts: ReadonlyArray<{ readonly name: string; readonly css: string }> } {
  return write(tree, front, title, { ...NOTHING_DRAWN, code }, true);
}

function write(tree: Root, front: FrontMatter, title: string, assets: HtmlAssets, live: boolean): { html: string; fonts: Array<{ name: string; css: string }> } {
  const look = resolveDocLook(front);
  // headings get ids where something links to them
  const linked = live || look.toc !== undefined || [...walkTree(tree)].some((node) => node.type === 'leafDirective' && node.name === 'toc');
  const headings = headingsOf(tree, look);
  const writer = new HtmlWriter(tree, assets, { look, headings, references: new References(tree, front, look, headings), linked }, live);
  const body = writer.blocks(tree.children);
  const byline = [front.author, front.date].filter((part): part is string => part !== undefined).map(escapeHtml).join(' · ');
  const contents = look.toc === undefined ? '' : writer.contents(escapeHtml(look.toc.title), look.toc.depth);
  const head = look.styled ? `${lookTitle(front, look, byline, assets, live)}${contents === '' ? '' : `${contents}\n`}<main>\n` : front.title === undefined ? '' : `<h1 class="title">${escapeHtml(front.title)}</h1>${byline === '' ? '' : `<p class="byline">${byline}</p>`}\n`;
  const own = look.styled ? lookStyle(front, look, live ? undefined : writer.italics) : '';
  const fonts = live && look.styled ? familiesOf(look).flatMap((family) => fontFaces(family, writer.italics)) : [];
  const html = `<!doctype html>
<html lang="${escapeHtml(look.lang)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:;${look.styled ? ' font-src data:;' : ''} style-src 'unsafe-inline'">
<title>${escapeHtml(title)}</title>
<style>${STYLE}${look.styled || live || writer.directives ? DIRECTIVE_STYLE : ''}${writer.references ? REFERENCE_STYLE : ''}${body.includes('<mtable') ? MATH_TABLE_STYLE : ''}${own}${live ? `${LIVE_STYLE}${look.styled ? liveLookStyle(look) : ''}` : ''}</style>
</head>
<body>
${head}${body}
${writer.footnotes()}${look.styled ? '\n</main>' : ''}
</body>
</html>
`;
  return { html, fonts };
}

/** A tree's blocks as HTML without the page around them (a slide's body), with its footnotes after. */
export function htmlBody(tree: Root, assets: HtmlAssets): string {
  const writer = new HtmlWriter(tree, assets);
  return `${writer.blocks(tree.children)}${writer.footnotes()}`;
}
