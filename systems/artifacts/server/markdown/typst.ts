/**
 * Markdown (mdast) → Typst: our own converter, so we decide every mapping. Text is escaped for Typst markup; every
 * structure is written as a function call (`#heading`, `#list`, `#table`, `#raw`, `#link`), never as Typst's own
 * markup shorthands, so a character in the text can't start one. Maths goes LaTeX → Typst with `tex2typst`;
 * diagrams, widgets and images are pictures the caller has already made and mapped (`DocAssets`). A document that asks
 * for no page setup gets the preamble documents always had; one that does gets a preamble from its look
 * (`resolveDocLook`): page, running header and footer, fonts, heading numbers, a title page and contents. Pictures with
 * a size, side or caption, tables with a look and merged cells, boxes, columns and text settings are read once for every
 * exporter (`figures.ts`, `tables.ts`, `layout.ts`) and drawn here.
 */
import type { Heading, Image, Root, RootContent, PhrasingContent, Table, List, FootnoteDefinition, Definition, AlignType } from 'mdast';
import type { ContainerDirective, LeafDirective, TextDirective } from 'mdast-util-directive';
import type { Math as MathBlock } from 'mdast-util-math';
import { CALLOUT_LOOKS, hexColor, mix, type FontFace } from '../../shared/deck-look.ts';
import { PAPERS as SHEETS, RUNNING_SIDES, TOC_DEPTH, resolveDocLook, runningParts, type DocLook, type RunningLine } from '../../shared/doc-look.ts';
import { attribute, calloutName, classesOf, labelled } from './directives.ts';
import type { Piece } from './citations.ts';
import { captionOf, FLOAT_SHARE, onlyImage, placementOf, separateFloats, type Figure, type Figures, type Placement } from './figures.ts';
import { FLOW_TYPST } from './flow.typ.ts';
import { headingsOf, startsPage, tocDepth, type Headings } from './headings.ts';
import { boxOf, columnsOf, docColors, settingOf, spaceOf, type TextAlign, type TextSetting } from './layout.ts';
import { definitionsOf, isPhrasing, type FrontMatter } from './parse.ts';
import { References } from './references.ts';
import { contentWidths, gridOf, tableOf, type TableSpec } from './tables.ts';
import { typstMaths, type TypstMaths } from './typst-maths.ts';

/**
 * A picture the caller made for a node: its mapped name and its size in points, or why there is none. `caption` is a
 * widget's own; `stamp` the part of it that says when its data was read, which stays when the document gives another.
 */
export type Asset = { readonly name: string; readonly width: number; readonly height: number; readonly caption?: string; readonly stamp?: string } | { readonly problem: string };

/** The pictures for a document: fences by their start offset, images by their URL. */
export interface DocAssets {
  readonly fences: ReadonlyMap<number, Asset>;
  readonly images: ReadonlyMap<string, Asset>;
  /** Maths Typst turned out to refuse, as `display:tex` or `inline:tex`: shown as it was written. */
  readonly refused?: ReadonlySet<string>;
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

/** Written pieces one after the other: a `;`, a `(` or a `.name` right after a call would belong to the call, so it's escaped. */
function joined(pieces: readonly string[]): string {
  return pieces.reduce((before, piece) => (/\]$/.test(before) && /^(?:[;(]|\.\p{L})/u.test(piece) ? `${before}\\${piece}` : `${before}${piece}`), '');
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

/** The space between lines for a line height, which counts from the top of the capitals to the baseline (about 0.7 of the size) and the space after. */
function leadingOf(lineHeight: number): number {
  return Math.max(0.2, Math.round((lineHeight - 0.7) * 100) / 100);
}

/** The preamble of a document that asks for a look or page of its own. */
function lookPreamble(front: FrontMatter, look: DocLook): string {
  const [lang = 'en', ...subtags] = look.lang.split('-');
  const region = subtags.find((tag) => /^[a-z]{2}$/i.test(tag));
  const leading = look.lineHeight === undefined ? 0.65 : leadingOf(look.lineHeight);
  const fill = look.headingColor === undefined ? '' : `, fill: ${rgb(look.headingColor)}`;
  const lines = [
    `#set page(paper: "${SHEETS[look.paper].typst}", flipped: ${String(look.landscape)}, margin: (x: ${look.margins.x}, y: ${look.margins.y}), columns: ${String(look.columns)},`,
    `  header: ${runningOf(look.header, front, look.firstHeader || look.titlePage)},`,
    `  footer: ${runningOf(look.footer, front, true)})`,
    `#set text(font: ${fonts(look.font)}, size: ${String(look.size)}pt, lang: ${str(lang.toLowerCase())}${region === undefined ? '' : `, region: ${str(region.toUpperCase())}`})`,
    `#set par(justify: ${String(look.justify)}, leading: ${String(leading)}em${look.paragraphSpace === undefined ? '' : `, spacing: ${look.paragraphSpace}`})`,
    '#set heading(numbering: none)',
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

/** A number for markup, without a long tail. */
function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** A picture's width: what it asks for (its height too, keeping its shape), else its own size up to `most` of the room, and never wider than the room. */
function widthTypst(placement: Placement, asset: { readonly width: number; readonly height: number }, most: number, room = 'full'): string {
  const { width, height } = placement;
  const wanted = [
    ...(width === undefined ? [] : ['share' in width ? `${room} * ${String(round(width.share))}` : `(${width.length}).to-absolute()`]),
    ...(height === undefined ? [] : [`(${height}).to-absolute() * ${String(round(asset.width / Math.max(1, asset.height)))}`]),
  ];
  return `calc.min(${[...(wanted.length === 0 ? [`${String(asset.width)}pt`, ...(most === 1 ? [] : [`${room} * ${String(most)}`])] : wanted), room].join(', ')})`;
}

/** Table columns by their parts of the width. */
function columnShares(widths: readonly number[]): string {
  return `(${widths.map((width) => `${String(round(width * 100))}fr`).join(', ')}${widths.length === 1 ? ',' : ''})`;
}

/** A document's look, headings and references. */
interface TypstLook {
  readonly look: DocLook;
  readonly headings: Headings;
  readonly references: References;
}

/** The converter over one tree. */
class Writer {
  readonly problems: string[] = [];
  readonly #defs: Map<string, Definition>;
  readonly #notes: Map<string, FootnoteDefinition>;
  readonly #assets: DocAssets;
  /** The document's look and headings; none for a slide or a fragment. */
  readonly #doc: TypstLook | undefined;
  readonly #figures: Figures;
  /** The labels written: Typst takes each only once when something leads to it. */
  readonly #labels = new Set<string>();
  /** How the container being written lines its text up; pictures stand the same way. */
  #align: TextAlign | undefined;
  /** Whether the container being written has light text on a dark fill. */
  #dark = false;
  /** Whether something needs the functions of `flow.typ.ts`. */
  flows = false;

  constructor(tree: Root, assets: DocAssets, doc?: TypstLook) {
    this.#assets = assets;
    this.#doc = doc;
    this.#figures = doc?.references.figures ?? new Map();
    const found = definitionsOf(tree);
    this.#defs = found.defs;
    this.#notes = found.notes;
  }

  /** `top`: whether the nodes stand on the page itself, where a page may break. */
  blocks(nodes: readonly RootContent[], top = false): string {
    const out: string[] = [];
    const flow = this.#doc === undefined ? nodes : separateFloats(nodes);
    for (let index = 0; index < flow.length; index += 1) {
      const node = flow[index];
      if (node === undefined) { break; }
      const floating = this.floating(node);
      if (floating === undefined) { out.push(this.block(node, top)); continue; }
      // what stands beside it: the text up to the next heading, table or other thing of its own
      const text: RootContent[] = [];
      for (let next = flow[index + 1]; next !== undefined && this.runsBeside(next); next = flow[index + 1]) { text.push(next); index += 1; }
      out.push(this.beside(floating, text));
    }
    return out.filter((text) => text !== '').join('\n\n');
  }

  /** A picture or fence that stands beside the text, and what it is drawn from. */
  floating(node: RootContent): { figure: Figure; asset: Asset | undefined; alt: string } | undefined {
    const image = onlyImage(node);
    const own = image ?? (node.type === 'code' ? node : undefined);
    const figure = own === undefined ? undefined : this.#figures.get(own);
    if (own === undefined || figure?.placement.float === undefined) { return undefined; }
    if (own.type === 'image') { return { figure, asset: this.#assets.images.get(own.url), alt: own.alt ?? '' }; }
    return { figure, asset: this.#assets.fences.get(own.position?.start.offset ?? -1), alt: own.lang === 'mermaid' ? 'Diagram' : 'Widget' };
  }

  /** Whether a block is text that runs beside a picture. */
  runsBeside(node: RootContent): boolean {
    if (node.type === 'paragraph') { const image = onlyImage(node); return image === undefined || !this.#figures.has(image); }
    return node.type === 'list' || node.type === 'math' || node.type === 'definition' || node.type === 'footnoteDefinition' || node.type === 'html';
  }

  /** A picture with the text after it running beside it and on below. */
  beside({ figure, asset, alt }: { figure: Figure; asset: Asset | undefined; alt: string }, text: readonly RootContent[]): string {
    const side = figure.placement.float ?? 'right';
    const { float: _float, ...alone } = figure.placement;
    const body = this.blocks(text);
    if (body === '') { return this.figure({ ...figure, placement: { ...alone, align: alone.align ?? side } }, asset, alt); }
    this.flows = true;
    const natural = asset === undefined || 'problem' in asset ? undefined : asset;
    const width = natural === undefined ? `full => full * ${String(FLOAT_SHARE)}` : `full => ${widthTypst(alone, natural, FLOAT_SHARE)}`;
    const picture = this.figure({ ...figure, placement: { width: { share: 1 } } }, asset, alt);
    return `#flow-beside(${side}, ${width}, [${picture}])[${body}]`;
  }

  /** The label after an element, once for each id. */
  label(id: string | undefined): string {
    if (id === undefined || this.#labels.has(id)) { return ''; }
    this.#labels.add(id);
    return ` #label(${str(id)})`;
  }

  block(node: RootContent, top = false): string {
    if (isPhrasing(node)) { return this.phrase(node); }
    switch (node.type) {
      case 'heading': return this.heading(node, top);
      case 'paragraph': return this.paragraph(node.children);
      case 'thematicBreak': return '#line(length: 100%, stroke: 0.5pt + luma(180))';
      case 'blockquote': return `#quote(block: true)${content(this.blocks(node.children))}`;
      case 'list': return this.list(node);
      case 'code': {
        const figure = this.#figures.get(node);
        const offset = node.position?.start.offset ?? -1;
        if (figure !== undefined) { return this.figure(figure, this.#assets.fences.get(offset), node.lang === 'mermaid' ? 'Diagram' : 'Widget'); }
        return this.onPaper(() => this.code(node.lang ?? undefined, node.value, offset), node.lang === 'mermaid' || node.lang === 'widget' ? 'padded' : 'own');
      }
      case 'math': return this.equation(node);
      case 'table': return this.onPaper(() => this.table(node), 'flush');
      case 'containerDirective': return this.container(node, top);
      case 'leafDirective': return this.leaf(node, top);
      case 'yaml': case 'definition': case 'footnoteDefinition': case 'listItem': case 'tableRow': case 'tableCell': return '';
    }
  }

  heading(node: Heading, top: boolean): string {
    // its number is the one every format shows, not Typst's own count
    const { number, id } = this.#doc?.headings.entries.get(node) ?? {};
    const label = this.#doc?.references.isTarget(id, node) === true ? this.label(id) : '';
    const breaks = top && this.#doc !== undefined && startsPage(node, this.#doc.look) ? '#pagebreak(weak: true)\n' : '';
    return `${breaks}#heading(level: ${String(node.depth)}${number === undefined ? '' : `, numbering: (..) => ${str(number)}`})${content(this.inline(node.children))}${label}`;
  }

  container(node: ContainerDirective, top: boolean): string {
    const { label, content: inner } = labelled(node);
    const callout = calloutName(node);
    if (callout !== undefined) {
      if (this.#dark) { return this.onPaper(() => this.container(node, top), 'own'); }
      const { color, label: word } = CALLOUT_LOOKS[callout];
      const title = `#text(fill: ${rgb(color)}, weight: "bold")${content(label.length === 0 ? word : this.inline(label))}`;
      return `#block(width: 100%, fill: ${rgb(mix('#ffffff', color, 0.08))}, stroke: (left: 3pt + ${rgb(color)}), inset: (left: 12pt, rest: 9pt), radius: (right: 3pt))[${over(title, this.blocks(inner))}]${this.label(attribute(node, 'id'))}`;
    }
    switch (node.name) {
      case 'landscape': return top ? `#page(flipped: true)[\n${this.blocks(inner, true)}\n]` : this.blocks(node.children, top);
      case 'table': return this.tableBlock(node, top);
      case 'box': return this.box(node, label, inner);
      case 'columns': return this.columns(node);
      case 'block': case 'center': case 'right': case 'left': case 'justify': return this.set(settingOf(node), () => this.blocks(node.children));
      default: return this.blocks(node.children, top);
    }
  }

  /** Text with its own alignment and spacing. */
  set(setting: TextSetting, write: () => string): string {
    const { align, lineHeight, space } = setting;
    const before = this.#align;
    this.#align = align ?? before;
    const body = write();
    this.#align = before;
    if (body === '') { return ''; }
    const par = [
      ...(align === undefined ? [] : [`justify: ${String(align === 'justify')}`]), ...(lineHeight === undefined ? [] : [`leading: ${String(leadingOf(lineHeight))}em`]), ...(space === undefined ? [] : [`spacing: ${space}`]),
    ];
    const lines = [...(align === undefined || align === 'justify' ? [] : [`#set align(${align})`]), ...(par.length === 0 ? [] : [`#set par(${par.join(', ')})`])];
    return lines.length === 0 ? body : `#block(width: 100%)[${lines.join('\n')}\n${body}]`;
  }

  /**
   * What stands on paper, in the text's own colour when the box around it is dark: on white with a little room around
   * it (a drawing), on white up to its edges (a table, which spans its room), or on a fill of its own (a callout, code).
   */
  onPaper(write: () => string, paper: 'padded' | 'flush' | 'own'): string {
    if (!this.#dark) { return write(); }
    this.#dark = false;
    const body = write();
    this.#dark = true;
    const look = { padded: ', fill: white, inset: 6pt, radius: 3pt', flush: ', fill: white', own: '' }[paper];
    return `#block(width: 100%${look})[#set text(fill: black)\n${body}]`;
  }

  /** A filled panel. */
  box(node: ContainerDirective, label: readonly PhrasingContent[], inner: readonly RootContent[]): string {
    const { fill, text, dark } = boxOf(node, this.#look());
    const before = this.#dark;
    this.#dark = text === undefined ? before && dark : dark;
    const body = this.set(settingOf(node), () => over(label.length === 0 ? '' : `#strong${content(this.inline(label))}`, this.blocks(inner)));
    this.#dark = before;
    // links and headings take the box's text colour
    const color = text ?? (before ? '#000000' : undefined);
    const own = color === undefined ? '' : `#set text(fill: ${rgb(color)})\n#show link: set text(fill: ${rgb(color)})\n#show heading: set text(fill: ${rgb(color)})\n`;
    return `#block(width: 100%, fill: ${rgb(fill)}, inset: 11pt, radius: 4pt)[${own}${body}]`;
  }

  columns(node: ContainerDirective): string {
    const { count, pieces, widths, gap } = columnsOf(node);
    const [only = []] = pieces;
    if (pieces.length < 2) {
      this.flows = true;
      return `#flow-columns(${String(count)}, ${gap})[${this.blocks(only)}]`;
    }
    const sizes = widths === undefined ? `(1fr,) * ${String(count)}` : `(${widths.map((width) => `${String(round(width * 100))}fr`).join(', ')})`;
    return `#grid(columns: ${sizes}, column-gutter: ${gap}, row-gutter: 1em, ${pieces.map((piece) => content(this.blocks(piece))).join(', ')})`;
  }

  /** The document's look (a slide or fragment never asks). */
  #look(): DocLook {
    return this.#doc?.look ?? resolveDocLook({});
  }

  /** A `:::table`: its caption above it, then the table and whatever else stands in the container. */
  tableBlock(node: ContainerDirective, top: boolean): string {
    const spec = tableOf(node);
    if (spec === undefined) { return this.blocks(node.children, top); }
    const figure = this.#figures.get(node);
    const caption = this.caption(figure, undefined, this.#align === 'center' || this.#align === 'right' ? this.#align : 'left');
    const table = this.onPaper(() => this.gridTable(spec), 'flush');
    const id = this.label(figure?.id);
    // a caption stays on its table's page
    const drawn = caption === '' ? `${table}${id}` : `#block(below: 0.6em, sticky: true, width: 100%)[${caption}]${id}\n${table}`;
    return [drawn, this.blocks(spec.rest, top)].filter((text) => text !== '').join('\n\n');
  }

  gridTable({ grid, look: kind, widths }: TableSpec): string {
    const colors = docColors(this.#look());
    const head = `y < ${String(grid.header)}`;
    const last = `y == ${String(grid.header - 1)}`;
    const looks = {
      striped: [`(_, y) => if ${head} { ${rgb(colors.code)} } else if calc.odd(y - ${String(grid.header)}) { ${rgb(colors.stripe)} }`, `(_, y) => if ${last} { (bottom: 1pt + ${rgb(colors.rule)}) }`],
      minimal: ['none', `(_, y) => if ${last} { (bottom: 1.2pt + ${rgb(colors.text)}) } else { (bottom: 0.5pt + ${rgb(colors.rule)}) }`],
      grid: [`(_, y) => if ${head} { ${rgb(colors.code)} }`, `0.9pt + ${rgb(colors.rule)}`],
      'accent-header': [`(_, y) => if ${head} { ${rgb(colors.accent)} }`, `0.5pt + ${rgb(colors.rule)}`],
      plain: [`(_, y) => if ${head} { luma(240) }`, '0.5pt + luma(190)'],
    } as const;
    const [fill, stroke] = looks[kind ?? 'plain'];
    const rows = grid.rows.map((row, y) => row.map((cell) => {
      const text = cell.node === undefined ? '' : this.inline(cell.node.children);
      // the first row is set bold by the preamble
      const args = [...(y < grid.header ? ['weight: "semibold"', ...(kind === 'accent-header' ? [`fill: ${rgb(colors.onAccent)}`] : [])] : y === 0 ? ['weight: "regular"'] : [])];
      const body = content(args.length === 0 || text === '' ? text : `#text(${args.join(', ')})${content(text)}`);
      const spans = [...(cell.columns > 1 ? [`colspan: ${String(cell.columns)}`] : []), ...(cell.rows > 1 ? [`rowspan: ${String(cell.rows)}`, 'align: horizon'] : [])];
      return spans.length === 0 ? body : `table.cell(${spans.join(', ')})${body}`;
    }).join(', '));
    const heads = rows.slice(0, grid.header).filter((row) => row !== '');
    return `#table(\n  columns: ${columnShares(widths)},\n  align: (${grid.align.map((side) => side ?? 'left').join(', ')},),\n  fill: ${fill},\n  stroke: ${stroke},\n  ${[...(heads.length === 0 ? [] : [`table.header(${heads.join(', ')})`]), ...rows.slice(grid.header).filter((row) => row !== '')].join(',\n  ')}\n)`;
  }

  /** A figure's caption line. */
  caption(figure: Figure | undefined, asset: Asset | undefined, align: 'left' | 'center' | 'right'): string {
    const { label, text } = captionOf(figure, asset === undefined || 'problem' in asset ? undefined : asset);
    const words = [label === undefined ? '' : `#strong${content(escapeText(label))}`, text === undefined ? '' : escapeText(text)].filter((part) => part !== '').join(': ');
    return words === '' ? '' : `#align(${align})[#set par(justify: false)\n#text(size: 0.85em${this.#dark ? '' : ', fill: luma(90)'})[${words}]]`;
  }

  /** A picture at its size, on its side, with its caption. */
  figure(figure: Figure, asset: Asset | undefined, alt: string): string {
    const { placement, id } = figure;
    const align = placement.align ?? (this.#align === 'justify' || this.#align === undefined ? 'center' : this.#align);
    const label = this.label(id);
    const picture = asset === undefined || 'problem' in asset ? this.picture(asset, alt, true)
      : `#align(${align}, layout(size => image(${str(`/${asset.name}`)}, width: ${widthTypst(placement, asset, 1, 'size.width')}, alt: ${str(alt)})))`;
    const caption = this.caption(figure, asset, align);
    return `#block(width: 100%, breakable: false)[${picture}${caption === '' ? '' : `\n${caption}`}]${label}`;
  }

  leaf(node: LeafDirective, top: boolean): string {
    if (node.name === 'pagebreak') { return top ? '#pagebreak(weak: true)' : ''; }
    if (node.name === 'space') { return `#v(${spaceOf(node)})`; }
    if (node.name === 'toc' && this.#doc !== undefined) {
      // its own title is a line of text, so it isn't in the list
      const title = node.children.length === 0 ? '' : `#strong${content(this.inline(node.children))}\n\n`;
      return `${title}${outlineTypst('', tocDepth(attribute(node, 'depth'), TOC_DEPTH), this.#doc.headings)}`;
    }
    if (node.name === 'bibliography') { return this.sources(node); }
    return '';
  }

  /** The list of sources, each with the label its citations lead to. */
  sources(node: LeafDirective): string {
    const { listed = [], anchored = false } = this.#doc?.references.sources(node) ?? {};
    if (listed.length === 0) { return ''; }
    const title = node.children.length === 0 ? '' : over(`#strong${content(this.inline(node.children))}`, '\n');
    const entries = listed.map(({ id, mark, text }) => {
      const words = `#par(justify: false${mark === undefined ? ', hanging-indent: 1.8em' : ''})${content(this.inline(text))}`;
      const label = anchored ? this.label(id) : '';
      return mark === undefined ? `#block(width: 100%)[${words}]${label}` : `[${escapeText(mark)}], [#block(width: 100%)[${words}]${label}]`;
    });
    return `${title}${listed[0]?.mark === undefined ? entries.join('\n') : `#grid(columns: (auto, 1fr), column-gutter: 0.7em, row-gutter: 0.8em, ${entries.join(', ')})`}`;
  }

  /** The words of a reference or citation, linked to what they name. */
  pieces(pieces: readonly Piece[]): string {
    return joined(pieces.map(({ text, target }) => (target === undefined ? escapeText(text) : `#link(label(${str(target)}))${content(escapeText(text))}`)));
  }

  /** A link: to a place in the document, or an address. */
  link(url: string, children: readonly PhrasingContent[]): string {
    const place = this.#doc?.references.linked(url);
    return `#link(${place === undefined ? str(url) : `label(${str(place)})`})${content(this.inline(children))}`;
  }

  /** An inline directive: a reference, a citation, a styled span, a key or a highlight. */
  span(node: TextDirective): string {
    const pieces = this.#doc?.references.pieces(node);
    if (pieces !== undefined) { return this.pieces(pieces); }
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
      const figure = only.type === 'image' ? this.#figures.get(only) : undefined;
      if (only.type === 'image' && figure !== undefined) { return this.figure(figure, this.#assets.images.get(only.url), only.alt ?? ''); }
      const url = only.type === 'image' ? only.url : this.#defs.get(only.identifier)?.url;
      return this.picture(url === undefined ? undefined : this.#assets.images.get(url), only.alt ?? '', true);
    }
    return this.inline(children);
  }

  /** Whether a paragraph is a picture with a size, side or caption. */
  isFigure(node: RootContent): boolean {
    const image = onlyImage(node);
    return image !== undefined && this.#figures.has(image);
  }

  list(node: List): string {
    const items = node.children.map((item) => {
      const mark = item.checked === true ? '☑ ' : item.checked === false ? '☐ ' : '';
      const body = item.children.map((child) => (child.type === 'paragraph' && !this.isFigure(child) ? this.inline(child.children) : this.block(child))).filter((text) => text !== '').join(node.spread || item.spread ? '\n\n' : '\n');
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
    // in a document with a look a table spans the text, as in every other format
    const widths = this.#doc?.look.styled === true ? contentWidths(gridOf(node)) : undefined;
    const columns = Math.max(...node.children.map((row) => row.children.length), 1);
    const align = (node.align ?? []).concat(Array<AlignType>(columns).fill(null)).slice(0, columns).map((side) => side ?? 'left').join(', ');
    const cells = (cellsOf: Table['children'][number]) => {
      const row = cellsOf.children.map((cell) => content(this.inline(cell.children)));
      while (row.length < columns) { row.push('[]'); }
      return row.join(', ');
    };
    const [head, ...rows] = node.children;
    const header = head === undefined ? '' : `table.header(${cells(head)}),\n  `;
    return `#table(\n  columns: ${widths === undefined ? String(columns) : columnShares(widths)},\n  align: (${align},),\n  fill: (_, y) => if y == 0 { luma(240) },\n  ${header}${rows.map(cells).join(',\n  ')}\n)`;
  }

  /** An equation, with its number at the right when it has one. */
  equation(node: MathBlock): string {
    const id = node.data?.attributes?.id;
    const drawn = this.math(node.value, true);
    if (id === undefined) { return drawn; }
    const number = this.#doc?.references.equation(node);
    return `#block(width: 100%)[${number === undefined ? '' : `#set math.equation(numbering: (..) => ${str(`(${String(number)})`)})\n`}${drawn}]${this.label(id)}`;
  }

  math(tex: string, display: boolean): string {
    const made: TypstMaths = this.#assets.refused?.has(`${display ? 'display' : 'inline'}:${tex}`) === true ? { problem: 'Typst refuses it' } : typstMaths(tex);
    if ('typst' in made) { return display ? `$ ${made.typst} $` : `$${made.typst}$`; }
    this.problems.push(`The maths "${tex.trim().slice(0, 60)}" can't be read: ${made.problem}.`);
    return `#raw(${str(tex)})`;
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
    return caption === '' ? `#align(center, ${image})` : `#block(width: 100%, breakable: false)[#align(center, ${image})${caption}]`;
  }

  /** A picture in a line of text: at its own size when it gives one, else as tall as the line. */
  inlineImage(node: Image): string {
    const asset = this.#assets.images.get(node.url);
    const { width, height } = placementOf(node.data?.attributes?.values ?? {});
    if (asset === undefined || 'problem' in asset || (width === undefined && height === undefined)) { return this.picture(asset, node.alt ?? '', false); }
    return `#box(layout(size => image(${str(`/${asset.name}`)}, width: ${widthTypst({ ...(width === undefined ? {} : { width }), ...(height === undefined ? {} : { height }) }, asset, 1, 'size.width')}, alt: ${str(node.alt ?? '')})))`;
  }

  inline(nodes: readonly PhrasingContent[]): string {
    return joined(nodes.map((node) => this.phrase(node)));
  }

  phrase(node: PhrasingContent): string {
    switch (node.type) {
      case 'text': return escapeText(node.value);
      case 'emphasis': return `#emph${content(this.inline(node.children))}`;
      case 'strong': return `#strong${content(this.inline(node.children))}`;
      case 'delete': return `#strike${content(this.inline(node.children))}`;
      case 'inlineCode': return `#raw(${str(node.value)})`;
      case 'break': return '#linebreak()';
      case 'link': return this.link(node.url, node.children);
      case 'linkReference': {
        const def = this.#defs.get(node.identifier);
        return def === undefined ? this.inline(node.children) : this.link(def.url, node.children);
      }
      case 'image': return this.inlineImage(node);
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

/** A title over what it is about, never on the page before it: the space between them is a paragraph's. */
function over(title: string, body: string): string {
  if (title === '' || body === '') { return title + body; }
  return `#context block(width: 100%, sticky: true, below: par.spacing)[${title}]\n${body}`;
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
  const writer = new Writer(tree, assets, { look, headings, references: new References(tree, front, look, headings) });
  const meta = front.title === undefined ? '' : `#set document(title: ${str(front.title)}${front.author === undefined ? '' : `, author: ${str(front.author)}`})\n`;
  const body = writer.blocks(tree.children, true);
  const flow = writer.flows ? FLOW_TYPST : '';
  if (look.styled) {
    const contents = look.toc === undefined || headings.entries.size === 0 ? '' : `${outlineTypst(look.toc.title, look.toc.depth, headings)}\n${look.titlePage ? '#pagebreak(weak: true)' : '#v(1em)'}`;
    return { source: `${lookPreamble(front, look)}${flow}${meta}\n${[lookTitle(front, look, assets), contents, body].filter((text) => text !== '').join('\n\n')}\n`, problems: writer.problems };
  }
  const title = titleBlock(front);
  return { source: `${preamble(front)}${flow}${meta}\n${title === '' ? '' : `${title}\n\n`}${body}\n`, problems: writer.problems };
}

/** Write a tree's blocks as Typst markup without the preamble or title block (a slide's body, a heading's text). */
export function typstBody(tree: Root, assets: DocAssets): TypstDoc {
  const writer = new Writer(tree, assets);
  return { source: writer.blocks(tree.children), problems: writer.problems };
}
