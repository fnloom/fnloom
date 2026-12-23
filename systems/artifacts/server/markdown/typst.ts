/**
 * Markdown (mdast) → Typst: our own converter, so we decide every mapping. Text is escaped for Typst markup; every
 * structure is written as a function call (`#heading`, `#list`, `#table`, `#raw`, `#link`), never as Typst's own
 * markup shorthands, so a character in the text can't start one. Maths goes LaTeX → Typst with `tex2typst`;
 * diagrams, widgets and images are pictures the caller has already made and mapped (`DocAssets`). A document that asks
 * for no page setup gets the preamble documents always had; one that does gets a preamble from its look
 * (`resolveDocLook`): page, running header and footer, fonts, heading numbers, a title page and contents.
 */
import type { Heading, Root, RootContent, PhrasingContent, Table, List, FootnoteDefinition, Definition, AlignType } from 'mdast';
import type { ContainerDirective, LeafDirective, TextDirective } from 'mdast-util-directive';
import { tex2typst } from 'tex2typst';
import { CALLOUT_LOOKS, hexColor, mix, type FontFace } from '../../shared/deck-look.ts';
import { PAPERS as SHEETS, RUNNING_SIDES, TOC_DEPTH, resolveDocLook, runningParts, type DocLook, type RunningLine } from '../../shared/doc-look.ts';
import { attribute, calloutName, classesOf, labelled } from './directives.ts';
import { headingsOf, isUnnumbered, startsPage, tocDepth, type Headings } from './headings.ts';
import { definitionsOf, isPhrasing, type FrontMatter } from './parse.ts';

/** A picture the caller made for a node: its mapped name and its size in points, or why there is none. */
export type Asset = { readonly name: string; readonly width: number; readonly height: number; readonly caption?: string } | { readonly problem: string };

/** The pictures for a document: fences by their start offset, images by their URL. */
export interface DocAssets {
  readonly fences: ReadonlyMap<number, Asset>;
  readonly images: ReadonlyMap<string, Asset>;
}

/** A Typst document and the maths that could not be read. */
export interface TypstDoc {
  readonly source: string;
  readonly problems: string[];
}

/** The preamble of a document that sets only its paper and theme. */
export function preamble(front: FrontMatter): string {
  const paper = SHEETS[front.paper ?? 'a4'].typst;
  const modern = front.theme === 'modern';
  const body = modern ? '"Inter"' : '"Libertinus Serif"';
  const lines = [
    `#set page(paper: "${paper}", margin: (x: 2.2cm, y: 2.4cm), numbering: "1")`,
    `#set text(font: ${body}, size: ${modern ? '10pt' : '11pt'}, lang: "en")`,
    `#set par(justify: ${modern ? 'false' : 'true'}, leading: 0.65em)`,
    '#set heading(numbering: none)',
    `#show heading: set text(font: "Inter", weight: "semibold")`,
    '#show raw: set text(font: "DejaVu Sans Mono", size: 0.9em)',
    '#show raw.where(block: true): block.with(fill: luma(246), inset: 8pt, radius: 3pt, width: 100%)',
    '#show link: set text(fill: rgb("#1d4ed8"))',
    '#set table(stroke: 0.5pt + luma(190), inset: 6pt)',
    '#show table.cell.where(y: 0): set text(weight: "semibold")',
    '#show quote.where(block: true): block.with(stroke: (left: 2pt + luma(200)), inset: (left: 10pt, y: 4pt))',
  ];
  return `${lines.join('\n')}\n`;
}

/** Text escaped for Typst markup: every character that can start markup gets a backslash. */
export function escapeText(text: string): string {
  return text.replace(/[\\*_`#$@<>[\]~/=+\-"'^]/g, (char) => `\\${char}`);
}

/** A Typst string literal. */
export function str(text: string): string {
  return JSON.stringify(text);
}

/** Inline content in square brackets. */
function content(text: string): string {
  return `[${text}]`;
}

/** A colour for Typst. */
function rgb(hex: string): string {
  return `rgb(${str(hex)})`;
}

/** A font list for Typst: the family, then Inter for any glyph it lacks. */
function fonts(face: FontFace): string {
  return face.typst === 'Inter' ? str(face.typst) : `(${str(face.typst)}, "Inter")`;
}

/** A running line's Typst: three columns, small and grey. */
function runningTypst(line: RunningLine, front: FrontMatter): string {
  const cells = RUNNING_SIDES.map((side) => content(runningParts(line[side] ?? '', front).map((part) => ('text' in part ? escapeText(part.text) : part.field === 'page' ? '#counter(page).display("1")' : '#counter(page).final().first()')).join('')));
  return `grid(columns: (1fr, auto, 1fr), align: (left, center, right), column-gutter: 1em, ${cells.join(', ')})`;
}

/** A page's header or footer: the line on every page, or on every page but the first. */
function runningOf(line: RunningLine | undefined, front: FrontMatter, first: boolean): string {
  if (line === undefined) { return 'none'; }
  const drawn = runningTypst(line, front);
  return `context { set text(size: 0.85em, fill: luma(90)); ${first ? drawn : `if here().page() > 1 { ${drawn} }`} }`;
}

/** The preamble of a document that asks for a look or page of its own. */
function lookPreamble(front: FrontMatter, look: DocLook, headings: Headings): string {
  const [lang = 'en', ...subtags] = look.lang.split('-');
  const region = subtags.find((tag) => /^[a-z]{2}$/i.test(tag));
  // a line's height counts from the top of its capitals to its baseline (about 0.7 of the size) and the space after
  const leading = look.lineHeight === undefined ? 0.65 : Math.max(0.2, Math.round((look.lineHeight - 0.7) * 100) / 100);
  const fill = look.headingColor === undefined ? '' : `, fill: ${rgb(look.headingColor)}`;
  const lines = [
    `#set page(paper: "${SHEETS[look.paper].typst}", flipped: ${String(look.landscape)}, margin: (x: ${look.margins.x}, y: ${look.margins.y}), columns: ${String(look.columns)},`,
    `  header: ${runningOf(look.header, front, look.firstHeader || look.titlePage)},`,
    `  footer: ${runningOf(look.footer, front, true)})`,
    `#set text(font: ${fonts(look.font)}, size: ${String(look.size)}pt, lang: ${str(lang.toLowerCase())}${region === undefined ? '' : `, region: ${str(region.toUpperCase())}`})`,
    `#set par(justify: ${String(look.justify)}, leading: ${String(leading)}em${look.paragraphSpace === undefined ? '' : `, spacing: ${look.paragraphSpace}`})`,
    look.numbered ? `#set heading(numbering: (..n) => n.pos().slice(${String(headings.base - 1)}).map(str).join("."))` : '#set heading(numbering: none)',
    `#show heading: set text(font: ${fonts(look.heading)}, weight: "semibold"${fill})`,
    ...look.scale.slice(0, 3).map((scale, index) => `#show heading.where(level: ${String(index + 1)}): set text(size: ${String(Math.round(look.size * scale * 10) / 10)}pt)`),
    ...(look.headingRule ? [`#show heading.where(level: 1): it => block(width: 100%, stroke: (bottom: 0.75pt + ${rgb(look.accent)}), inset: (bottom: 5pt), it)`] : []),
    '#show raw: set text(font: "DejaVu Sans Mono", size: 0.9em)',
    '#show raw.where(block: true): block.with(fill: luma(246), inset: 8pt, radius: 3pt, width: 100%)',
    `#show link: set text(fill: ${rgb(look.accent)})`,
    '#show outline: it => { show link: set text(fill: black); it }',
    '#set table(stroke: 0.5pt + luma(190), inset: 6pt)',
    '#show table.cell.where(y: 0): set text(weight: "semibold")',
    '#show quote.where(block: true): block.with(stroke: (left: 2pt + luma(200)), inset: (left: 10pt, y: 4pt))',
  ];
  return `${lines.join('\n')}\n`;
}

/** A contents list: its levels count from the highest heading the document has. */
function outlineTypst(title: string, depth: number, headings: Headings): string {
  return `#outline(title: ${title === '' ? 'none' : content(escapeText(title))}, depth: ${String(headings.base + depth - 1)}, indent: auto)`;
}

/** The converter over one tree. */
class Writer {
  readonly problems: string[] = [];
  readonly #defs: Map<string, Definition>;
  readonly #notes: Map<string, FootnoteDefinition>;
  readonly #assets: DocAssets;
  /** The document's look and headings; none for a slide or a fragment. */
  readonly #doc: { readonly look: DocLook; readonly headings: Headings } | undefined;

  constructor(tree: Root, assets: DocAssets, doc?: { look: DocLook; headings: Headings }) {
    this.#assets = assets;
    this.#doc = doc;
    const found = definitionsOf(tree);
    this.#defs = found.defs;
    this.#notes = found.notes;
  }

  /** `top`: whether the nodes stand on the page itself, where a page may break. */
  blocks(nodes: readonly RootContent[], top = false): string {
    return nodes.map((node) => this.block(node, top)).filter((text) => text !== '').join('\n\n');
  }

  block(node: RootContent, top = false): string {
    if (isPhrasing(node)) { return this.phrase(node); }
    switch (node.type) {
      case 'heading': return this.heading(node, top);
      case 'paragraph': return this.paragraph(node.children);
      case 'thematicBreak': return '#line(length: 100%, stroke: 0.5pt + luma(180))';
      case 'blockquote': return `#quote(block: true)${content(this.blocks(node.children))}`;
      case 'list': return this.list(node);
      case 'code': return this.code(node.lang ?? undefined, node.value, node.position?.start.offset ?? -1);
      case 'math': return this.math(node.value, true);
      case 'table': return this.table(node);
      case 'containerDirective': return this.container(node, top);
      case 'leafDirective': return this.leaf(node, top);
      case 'yaml': case 'definition': case 'footnoteDefinition': case 'listItem': case 'tableRow': case 'tableCell': return '';
    }
  }

  heading(node: Heading, top: boolean): string {
    const breaks = top && this.#doc !== undefined && startsPage(node, this.#doc.look) ? '#pagebreak(weak: true)\n' : '';
    return `${breaks}#heading(level: ${String(node.depth)}${isUnnumbered(node) ? ', numbering: none' : ''})${content(this.inline(node.children))}`;
  }

  container(node: ContainerDirective, top: boolean): string {
    const { label, content: inner } = labelled(node);
    const callout = calloutName(node);
    if (callout !== undefined) {
      const { color, label: word } = CALLOUT_LOOKS[callout];
      const title = `#text(fill: ${rgb(color)}, weight: "bold")${content(label.length === 0 ? word : this.inline(label))}`;
      return `#block(width: 100%, fill: ${rgb(mix('#ffffff', color, 0.08))}, stroke: (left: 3pt + ${rgb(color)}), inset: (left: 12pt, rest: 9pt), radius: (right: 3pt))[${[title, this.blocks(inner)].filter((text) => text !== '').join('\n\n')}]`;
    }
    if (node.name === 'landscape' && top) { return `#page(flipped: true)[\n${this.blocks(inner, true)}\n]`; }
    return this.blocks(node.children, top);
  }

  leaf(node: LeafDirective, top: boolean): string {
    if (node.name === 'pagebreak') { return top ? '#pagebreak(weak: true)' : ''; }
    if (node.name === 'toc' && this.#doc !== undefined) {
      // its own title is a line of text, so it isn't in the list
      const title = node.children.length === 0 ? '' : `#strong${content(this.inline(node.children))}\n\n`;
      return `${title}${outlineTypst('', tocDepth(attribute(node, 'depth'), TOC_DEPTH), this.#doc.headings)}`;
    }
    return '';
  }

  /** An inline directive: a styled span, a key, a highlight; others show their text. */
  span(node: TextDirective): string {
    const text = this.inline(node.children);
    if (node.name === 'kbd') { return `#box(stroke: 0.5pt + luma(170), fill: luma(248), inset: (x: 3pt), outset: (y: 2.5pt), radius: 2pt)[#text(size: 0.88em)${content(text)}]`; }
    if (node.name === 'mark') { return `#highlight${content(text)}`; }
    if (node.name !== 'span') { return text; }
    const wanted = attribute(node, 'color');
    const color = wanted === 'accent' ? this.#doc?.look.accent : hexColor(wanted);
    const size = SPAN_SIZES[attribute(node, 'size') ?? ''];
    const args = [...(color === undefined ? [] : [`fill: ${rgb(color)}`]), ...(size === undefined ? [] : [`size: ${String(size)}em`])];
    const inner = classesOf(node).includes('smallcaps') ? this.smallCaps(text) : text;
    return args.length === 0 ? inner : `#text(${args.join(', ')})${content(inner)}`;
  }

  /** Small capitals: the font's own where it has them, else capitals drawn small. */
  smallCaps(text: string): string {
    return this.#doc?.look.fontKey === 'book' ? `#smallcaps${content(text)}` : `#[#show regex("\\p{Ll}+"): it => text(size: 0.8em, upper(it))\n${text}]`;
  }

  paragraph(children: readonly PhrasingContent[]): string {
    // a paragraph that is only a picture is a centred figure
    const only = children.length === 1 ? children[0] : undefined;
    if (only !== undefined && (only.type === 'image' || only.type === 'imageReference')) {
      const url = only.type === 'image' ? only.url : this.#defs.get(only.identifier)?.url;
      return this.picture(url === undefined ? undefined : this.#assets.images.get(url), only.alt ?? '', true);
    }
    return this.inline(children);
  }

  list(node: List): string {
    const items = node.children.map((item) => {
      const mark = item.checked === true ? '☑ ' : item.checked === false ? '☐ ' : '';
      const body = item.children.map((child) => (child.type === 'paragraph' ? this.inline(child.children) : this.block(child))).filter((text) => text !== '').join(node.spread || item.spread ? '\n\n' : '\n');
      return content(`${mark === '' ? '' : escapeText(mark)}${body}`);
    });
    const tight = node.spread === true ? 'false' : 'true';
    if (node.ordered === true) { return `#enum(tight: ${tight}, start: ${String(node.start ?? 1)}, ${items.join(', ')})`; }
    return `#list(tight: ${tight}, ${items.join(', ')})`;
  }

  code(lang: string | undefined, value: string, offset: number): string {
    if (lang === 'mermaid' || lang === 'widget') {
      return this.picture(this.#assets.fences.get(offset), lang === 'mermaid' ? 'Diagram' : 'Widget', true);
    }
    return `#raw(block: true, ${lang === undefined || lang === '' ? '' : `lang: ${str(lang)}, `}${str(value)})`;
  }

  table(node: Table): string {
    const columns = Math.max(...node.children.map((row) => row.children.length), 1);
    const align = (node.align ?? []).concat(Array<AlignType>(columns).fill(null)).slice(0, columns).map((side) => side ?? 'left').join(', ');
    const cells = (cellsOf: Table['children'][number]) => {
      const row = cellsOf.children.map((cell) => content(this.inline(cell.children)));
      while (row.length < columns) { row.push('[]'); }
      return row.join(', ');
    };
    const [head, ...rows] = node.children;
    const header = head === undefined ? '' : `table.header(${cells(head)}),\n  `;
    return `#table(\n  columns: ${String(columns)},\n  align: (${align},),\n  fill: (_, y) => if y == 0 { luma(240) },\n  ${header}${rows.map(cells).join(',\n  ')}\n)`;
  }

  math(tex: string, display: boolean): string {
    try {
      const converted = tex2typst(tex.trim());
      return display ? `$ ${converted} $` : `$${converted}$`;
    } catch (error) {
      this.problems.push(`The maths "${tex.trim().slice(0, 60)}" can't be read: ${error instanceof Error ? error.message : String(error)}.`);
      return `#raw(${str(tex)})`;
    }
  }

  picture(asset: Asset | undefined, alt: string, block: boolean): string {
    if (asset === undefined || 'problem' in asset) {
      const why = asset === undefined ? `${alt}: not drawn` : asset.problem;
      return `#block(stroke: 0.5pt + luma(180), inset: 8pt, width: 100%)[#text(fill: luma(90))[${escapeText(why)}]]`;
    }
    // at most the text width, never larger than drawn
    const path = str(`/${asset.name}`);
    if (!block) { return `#box(image(${path}, height: 1.2em, alt: ${str(alt)}))`; }
    const image = `layout(size => image(${path}, width: calc.min(${String(asset.width)}pt, size.width), alt: ${str(alt)}))`;
    const caption = asset.caption === undefined ? '' : `\n#align(center)[#text(size: 0.85em, fill: luma(90))[${escapeText(asset.caption)}]]`;
    return `#align(center, ${image})${caption}`;
  }

  inline(nodes: readonly PhrasingContent[]): string {
    return nodes.map((node) => this.phrase(node)).join('');
  }

  phrase(node: PhrasingContent): string {
    switch (node.type) {
      case 'text': return escapeText(node.value);
      case 'emphasis': return `#emph${content(this.inline(node.children))}`;
      case 'strong': return `#strong${content(this.inline(node.children))}`;
      case 'delete': return `#strike${content(this.inline(node.children))}`;
      case 'inlineCode': return `#raw(${str(node.value)})`;
      case 'break': return '#linebreak()';
      case 'link': return `#link(${str(node.url)})${content(this.inline(node.children))}`;
      case 'linkReference': {
        const def = this.#defs.get(node.identifier);
        return def === undefined ? this.inline(node.children) : `#link(${str(def.url)})${content(this.inline(node.children))}`;
      }
      case 'image': return this.picture(this.#assets.images.get(node.url), node.alt ?? '', false);
      case 'imageReference': {
        const url = this.#defs.get(node.identifier)?.url;
        return this.picture(url === undefined ? undefined : this.#assets.images.get(url), node.alt ?? '', false);
      }
      case 'inlineMath': return this.math(node.value, false);
      case 'textDirective': return this.span(node);
      case 'footnoteReference': {
        const note = this.#notes.get(node.identifier);
        return note === undefined ? '' : `#footnote${content(note.children.map((child) => (child.type === 'paragraph' ? this.inline(child.children) : this.block(child))).join(' '))}`;
      }
      case 'html': return '';
    }
  }
}

/** A title block from the front matter, when it has a title. */
function titleBlock(front: FrontMatter): string {
  if (front.title === undefined) { return ''; }
  const byline = [front.author, front.date].filter((part): part is string => part !== undefined).map(escapeText).join(' · ');
  return [
    `#align(center)[#text(font: "Inter", size: 20pt, weight: "bold")[${escapeText(front.title)}]]`,
    ...(byline === '' ? [] : [`#align(center)[#text(fill: luma(90))[${byline}]]`]),
    '#v(1em)',
  ].join('\n');
}

/** The sizes a span may take, in text sizes. */
export const SPAN_SIZES: Readonly<Partial<Record<string, number>>> = { small: 0.85, large: 1.25 };

/** The most a logo takes, in points. */
export const LOGO_BOX = { width: 170, height: 56 } as const;

/** The title, subtitle, byline, logo and abstract of a styled document: a page of their own, or the head of the first. */
function lookTitle(front: FrontMatter, look: DocLook, assets: DocAssets): string {
  const parts: string[] = [];
  const logo = front.logo === undefined ? undefined : assets.images.get(front.logo);
  if (logo !== undefined && !('problem' in logo)) {
    const scale = Math.min(1, LOGO_BOX.width / Math.max(1, logo.width), LOGO_BOX.height / Math.max(1, logo.height));
    parts.push(`#image(${str(`/${logo.name}`)}, width: ${String(Math.round(logo.width * scale * 10) / 10)}pt, alt: "Logo")`, '#v(0.6em)');
  }
  const color = look.headingColor === undefined ? '' : `, fill: ${rgb(look.headingColor)}`;
  const gap = `${String(Math.round(look.titleSize * (look.titlePage ? 0.75 : 0.6)))}pt`;
  if (front.title !== undefined) { parts.push(`#block(below: ${gap})[#set par(justify: false, leading: 0.4em)\n#text(font: ${fonts(look.heading)}, size: ${String(Math.round(look.titleSize * (look.titlePage ? 1.35 : 1)))}pt, weight: "bold"${color})${content(escapeText(front.title))}]`); }
  if (front.subtitle !== undefined) { parts.push(`#block(above: ${gap}, below: ${gap})[#text(font: ${fonts(look.heading)}, size: ${String(Math.round(look.titleSize * 0.65))}pt, fill: luma(80))${content(escapeText(front.subtitle))}]`); }
  const byline = [front.author, front.date].filter((part): part is string => part !== undefined).map(escapeText).join(' · ');
  if (byline !== '') { parts.push(`#block(above: 0.9em)[#text(fill: luma(90))${content(byline)}]`); }
  if (parts.length > 0 && look.titleRule) { parts.push(`#line(length: 100%, stroke: 1pt + ${rgb(look.accent)})`); }
  if (front.abstract !== undefined) {
    const text = front.abstract.split(/\n\s*\n/).map((one) => escapeText(one.trim())).join('\n\n');
    parts.push(`#block(above: 1.4em, inset: (x: ${look.titleAlign === 'center' ? '2.5em' : '0pt'}))[#set align(left)\n${text}]`);
  }
  if (parts.length === 0) { return ''; }
  const head = `#align(${look.titleAlign})[\n${parts.join('\n')}\n]`;
  if (look.titlePage) {
    const bare = look.firstHeader ? '' : 'header: none, footer: none, ';
    return `#page(${bare}columns: 1)[#align(horizon)[\n${head}\n#v(4em)\n]]`;
  }
  return look.columns > 1 ? `#place(top, scope: "parent", float: true, clearance: 1.6em)[#block(width: 100%)[\n${head}\n]]` : `${head}\n#v(1em)`;
}

/** Write a parsed document as Typst. */
export function toTypst(tree: Root, front: FrontMatter, assets: DocAssets): TypstDoc {
  const look = resolveDocLook(front);
  const headings = headingsOf(tree, look);
  const writer = new Writer(tree, assets, { look, headings });
  const meta = front.title === undefined ? '' : `#set document(title: ${str(front.title)}${front.author === undefined ? '' : `, author: ${str(front.author)}`})\n`;
  const body = writer.blocks(tree.children, true);
  if (look.styled) {
    const contents = look.toc === undefined || headings.entries.size === 0 ? '' : `${outlineTypst(look.toc.title, look.toc.depth, headings)}\n${look.titlePage ? '#pagebreak(weak: true)' : '#v(1em)'}`;
    return { source: `${lookPreamble(front, look, headings)}${meta}\n${[lookTitle(front, look, assets), contents, body].filter((text) => text !== '').join('\n\n')}\n`, problems: writer.problems };
  }
  const title = titleBlock(front);
  return { source: `${preamble(front)}${meta}\n${title === '' ? '' : `${title}\n\n`}${body}\n`, problems: writer.problems };
}

/** Write a tree's blocks as Typst markup without the preamble or title block (a slide's body, a heading's text). */
export function typstBody(tree: Root, assets: DocAssets): TypstDoc {
  const writer = new Writer(tree, assets);
  return { source: writer.blocks(tree.children), problems: writer.problems };
}
