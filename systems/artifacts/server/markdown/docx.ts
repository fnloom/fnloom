/**
 * Markdown (mdast) → Word (`docx`): headings as Word's own heading styles, paragraphs with bold, italic, strike, code
 * and links, bulleted and numbered lists (nested), tables, code blocks in a monospace style, quotes, footnotes, and
 * pictures: images as they are, diagrams, widgets and maths as PNGs the caller made (`DocxAssets`). Good, not
 * Word-perfect: no tracked changes or comments. A document with a look or page of its own is set in named styles (Normal,
 * Heading 1 to 6, Title, Subtitle, Quote, Code, Caption, Callout…), so it is restyled in Word in one place, with its
 * paper, margins, columns, running header and footer, page numbers and landscape pages as Word's sections, and its
 * contents as Word's own field. One without exports as documents always have.
 */
import {
  AlignmentType, BorderStyle, Document, ExternalHyperlink, Footer, FootnoteReferenceRun, Header, HeadingLevel, ImageRun, LevelFormat, LevelSuffix, LineRuleType, Packer, PageNumber,
  PageOrientation, Paragraph, SectionType, ShadingType, Tab, Table, TableCell, TableOfContents, TableRow, TableBorders, TabStopType, TextRun, VerticalAlignSection, WidthType,
  type IParagraphStyleOptions, type IRunOptions, type ISectionOptions, type IStylesOptions, type ParagraphChild,
} from 'docx';
import type { Definition, FootnoteDefinition, Heading, PhrasingContent, Root, RootContent, Table as MdTable } from 'mdast';
import type { ContainerDirective, TextDirective } from 'mdast-util-directive';
import { CALLOUT_LOOKS, hexColor, mix, type FontKey } from '../../shared/deck-look.ts';
import { RUNNING_SIDES, TOC_DEPTH, points, resolveDocLook, runningParts, type DocLook, type RunningLine } from '../../shared/doc-look.ts';
import { attribute, calloutName, classesOf, labelled } from './directives.ts';
import { headingsOf, isUnnumbered, startsPage, tocDepth, type Headings } from './headings.ts';
import { definitionsOf, isPhrasing, type FrontMatter } from './parse.ts';
import { LOGO_BOX, SPAN_SIZES } from './typst.ts';

/** A picture for Word: PNG or JPEG bytes and its size in pixels. */
export type DocxPicture = { readonly bytes: Uint8Array; readonly type: 'png' | 'jpg'; readonly width: number; readonly height: number; readonly caption?: string } | { readonly problem: string };

/** The pictures a document needs: fences by start offset, images by URL, maths by `display:tex` or `inline:tex`. */
export interface DocxAssets {
  readonly fences: ReadonlyMap<number, DocxPicture>;
  readonly images: ReadonlyMap<string, DocxPicture>;
  readonly maths: ReadonlyMap<string, DocxPicture>;
}

/** The key a maths picture is kept under. */
export function mathKey(tex: string, display: boolean): string {
  return `${display ? 'display' : 'inline'}:${tex.trim()}`;
}

/** The widest a picture is drawn, in pixels at 96 dpi (the text width of an A4 page with 2.5 cm margins). */
const MAX_WIDTH = 600;
const HEADINGS = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3, HeadingLevel.HEADING_4, HeadingLevel.HEADING_5, HeadingLevel.HEADING_6] as const;
const MONO = 'Consolas';
const NUMBERED = 'numbered';

/** How a run looks, as it nests. */
interface Look {
  readonly strong?: boolean;
  readonly em?: boolean;
  readonly struck?: boolean;
  readonly link?: boolean;
  /** Without its #. */
  readonly color?: string;
  readonly smallCaps?: boolean;
  /** In text sizes. */
  readonly scale?: number;
  readonly key?: boolean;
  readonly mark?: boolean;
}

/** What a section holds. */
type Block = Paragraph | Table | TableOfContents;

/** Blocks on pages that lie the same way. */
interface Stretch {
  readonly landscape: boolean;
  readonly blocks: Block[];
}

/** The document's look, headings and front matter, as every part of the writer reads them. */
interface DocxDoc {
  readonly look: DocLook;
  readonly headings: Headings;
  readonly front: FrontMatter;
}

/** The fonts a styled document names: ones every Word has, since a missing one is replaced by any font (a serif for a sans). */
const WORD_FONTS: Readonly<Record<FontKey, string>> = { sans: 'Calibri', serif: 'Georgia', mono: 'Consolas', rounded: 'Calibri', condensed: 'Arial Narrow', book: 'Cambria' };

/** A colour as Word writes it. */
function hex(color: string): string {
  return color.replace('#', '').toUpperCase();
}

/** The space after a table, which has none of its own (and Word joins two tables with nothing between them). */
function gap(): Paragraph {
  return new Paragraph({ spacing: { before: 0, after: 0, line: 160, lineRule: LineRuleType.EXACT }, children: [] });
}

const HEADING_NUMBERS = 'headings';
/** Twentieths of a point. */
const TWIPS = 20;
/** Pixels at 96 dpi in a point. */
const PIXELS = 96 / 72;

/** The converter over one tree. */
class DocxWriter {
  readonly #defs: Map<string, Definition>;
  readonly #notes: Map<string, FootnoteDefinition>;
  readonly footnotes: Record<number, { children: Paragraph[] }> = {};
  readonly #noteIds = new Map<string, number>();
  readonly #assets: DocxAssets;
  readonly #doc: DocxDoc;
  /** Whether paragraphs take the named styles. */
  readonly #styled: boolean;
  /** The widest a picture is drawn on the pages being written. */
  #widest = MAX_WIDTH;
  /** Whether a callout was written (its style is then there). */
  callouts = false;
  /** One numbering instance per ordered list, so each restarts at its start. */
  #lists = 0;

  constructor(tree: Root, assets: DocxAssets, doc: DocxDoc) {
    this.#assets = assets;
    this.#doc = doc;
    this.#styled = doc.look.styled;
    const found = definitionsOf(tree);
    this.#defs = found.defs;
    this.#notes = found.notes;
  }

  get listCount(): number { return this.#lists; }

  blocks(nodes: readonly RootContent[], indent = 0): Block[] {
    return nodes.flatMap((node) => this.block(node, indent));
  }

  /**
   * The document's own blocks, in stretches of upright and landscape pages. A page break is a property of the
   * paragraph after it, so no empty paragraph is left behind; `broken` starts the first block on a new page.
   */
  stretches(nodes: readonly RootContent[], broken = false): Stretch[] {
    const out: Stretch[] = [{ landscape: false, blocks: [] }];
    let pending = broken;
    const flow = (list: readonly RootContent[]): void => {
      for (const node of list) {
        if (node.type === 'leafDirective' && node.name === 'pagebreak') { pending = true; continue; }
        if (node.type === 'containerDirective' && node.name === 'landscape') {
          out.push({ landscape: true, blocks: [] });
          this.#fit(true);
          pending = false;
          flow(labelled(node).content);
          out.push({ landscape: false, blocks: [] });
          this.#fit(false);
          pending = false;
          continue;
        }
        const breaks = pending || (node.type === 'heading' && startsPage(node, this.#doc.look));
        const made = breaks && node.type === 'heading' ? [this.heading(node, true)] : breaks && node.type === 'paragraph' ? [this.paragraph(node.children, 0, true)] : this.block(node, 0);
        if (made.length === 0) { continue; }
        // a table or a figure can't start a page by itself: a line of no height before it does
        if (breaks && node.type !== 'heading' && node.type !== 'paragraph') { out.at(-1)?.blocks.push(new Paragraph({ pageBreakBefore: true, spacing: { before: 0, after: 0, line: 20, lineRule: LineRuleType.EXACT }, children: [] })); }
        out.at(-1)?.blocks.push(...made);
        pending = false;
      }
    };
    this.#fit(false);
    flow(nodes);
    return out.filter((stretch, index) => stretch.blocks.length > 0 || (index === 0 && out.length === 1));
  }

  /** Pictures at most as wide as the text on these pages. */
  #fit(landscape: boolean): void {
    const { look } = this.#doc;
    if (!this.#styled) { this.#widest = landscape ? LANDSCAPE_WIDTH : MAX_WIDTH; return; }
    this.#widest = Math.floor((textWidth(look, landscape) * PIXELS) / look.columns);
  }

  block(node: RootContent, indent: number): Block[] {
    if (isPhrasing(node)) { return node.type === 'html' ? [] : [new Paragraph({ children: this.phrase(node, {}) })]; }
    switch (node.type) {
      case 'heading': return [this.heading(node, false)];
      case 'paragraph': return [this.paragraph(node.children, indent)];
      case 'thematicBreak': return [new Paragraph({ border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: 'BBBBBB', space: 1 } }, children: [] })];
      case 'blockquote': return node.children.flatMap((child) => (child.type === 'paragraph' ? [this.quoted(child.children)] : this.block(child, indent)));
      case 'list': return this.list(node, indent);
      case 'code': return this.code(node.lang ?? undefined, node.value, node.position?.start.offset ?? -1);
      case 'math': return [this.mathParagraph(node.value)];
      case 'table': return this.#styled ? [this.table(node), gap()] : [this.table(node)];
      case 'containerDirective': return this.container(node, indent);
      case 'leafDirective': return node.name === 'toc' ? this.contents(node.children, tocDepth(attribute(node, 'depth'), TOC_DEPTH)) : [];
      case 'yaml': case 'definition': case 'footnoteDefinition': case 'listItem': case 'tableRow': case 'tableCell': return [];
    }
  }

  heading(node: Heading, breaks: boolean): Paragraph {
    return new Paragraph({
      heading: HEADINGS[Math.min(node.depth, 6) - 1] ?? HeadingLevel.HEADING_6, ...(breaks ? { pageBreakBefore: true } : {}),
      ...(this.#doc.look.numbered && isUnnumbered(node) ? { numbering: false } : {}), children: this.inline(node.children, {}),
    });
  }

  /** A callout: paragraphs in the Callout style in its kind's colours, or a shaded cell around anything else. */
  container(node: ContainerDirective, indent: number): Block[] {
    const { label, content } = labelled(node);
    const callout = calloutName(node);
    if (callout === undefined) { return this.blocks(node.children, indent); }
    this.callouts = true;
    const { color, label: word } = CALLOUT_LOOKS[callout];
    const bar = { left: { style: BorderStyle.SINGLE, size: 24, color: hex(color), space: 8 } };
    const shading = { type: ShadingType.CLEAR, fill: hex(mix('#ffffff', color, 0.08)), color: 'auto' };
    const title: ParagraphChild[] = label.length === 0 ? [this.run(word, { strong: true, color: hex(color) })] : this.inline(label, { strong: true, color: hex(color) });
    if (content.every((child) => child.type === 'paragraph')) {
      return [title, ...content.map((child) => this.inline(child.children, {}))].map((children, index, all) => new Paragraph({
        style: 'Callout', border: bar, shading, keepNext: index < all.length - 1, children, spacing: { before: index === 0 ? 100 : 0, after: index === all.length - 1 ? 200 : 0 },
      }));
    }
    const none = { style: BorderStyle.NONE, size: 0, color: 'auto' };
    const inner = this.blocks(content).filter((part): part is Paragraph | Table => !(part instanceof TableOfContents));
    const cell = new TableCell({
      borders: { top: none, right: none, bottom: none, left: { style: BorderStyle.SINGLE, size: 24, color: hex(color) } }, shading, margins: { top: 100, bottom: 100, left: 180, right: 140 },
      children: [new Paragraph({ children: title }), ...inner, ...(inner.at(-1) instanceof Table ? [new Paragraph({ children: [] })] : [])],
    });
    return [new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, borders: TableBorders.NONE, rows: [new TableRow({ children: [cell] })] }), gap()];
  }

  /** The contents as Word's own field, filled in with the headings; Word adds the page numbers when it opens the file. */
  contents(title: readonly PhrasingContent[] | string, depth: number): Block[] {
    const { base, entries } = this.#doc.headings;
    if (entries.size === 0) { return []; }
    const words = typeof title === 'string' ? (title === '' ? [] : [new TextRun(title)]) : this.inline(title, {});
    const heading = words.length === 0 ? [] : [new Paragraph({ ...(this.#styled ? { style: 'TOCHeading' } : {}), children: words })];
    return [...heading, new TableOfContents(typeof title === 'string' && title !== '' ? title : 'Contents', { hyperlink: true, headingStyleRange: `${String(base)}-${String(Math.min(6, base + depth - 1))}` })];
  }

  /** A quoted paragraph: indented, with a bar on its left. */
  quoted(children: readonly PhrasingContent[]): Paragraph {
    if (this.#styled) { return new Paragraph({ style: 'Quote', children: this.inline(children, {}) }); }
    return new Paragraph({ indent: { left: 480 }, border: { left: { style: BorderStyle.SINGLE, size: 12, color: 'CCCCCC', space: 8 } }, children: this.inline(children, { em: true }) });
  }

  paragraph(children: readonly PhrasingContent[], indent: number, breaks = false): Paragraph {
    return new Paragraph({ ...(breaks ? { pageBreakBefore: true } : {}), ...(this.#styled && children.length === 1 && children[0]?.type === 'image' ? { alignment: AlignmentType.CENTER } : {}), ...(indent > 0 ? { indent: { left: indent * 360 } } : {}), children: this.inline(children, {}) });
  }

  list(node: Extract<RootContent, { type: 'list' }>, level: number): Paragraph[] {
    const ordered = node.ordered === true;
    const instance = ordered ? ++this.#lists : 0;
    return node.children.flatMap((item) => item.children.flatMap((child, index): Paragraph[] => {
      if (child.type === 'list') { return this.list(child, level + 1); }
      if (child.type !== 'paragraph') { return this.block(child, level + 1).filter((part): part is Paragraph => part instanceof Paragraph); }
      const box = index === 0 && item.checked !== null && item.checked !== undefined ? [new TextRun(item.checked ? '☑ ' : '☐ ')] : [];
      const runs = [...box, ...this.inline(child.children, {})];
      if (index > 0) { return [new Paragraph({ indent: { left: (level + 1) * 360 }, children: runs })]; }
      return [ordered
        ? new Paragraph({ numbering: { reference: NUMBERED, level: Math.min(level, 8), instance }, children: runs })
        : new Paragraph({ bullet: { level: Math.min(level, 8) }, children: runs })];
    }));
  }

  code(lang: string | undefined, value: string, offset: number): Paragraph[] {
    if (lang === 'mermaid' || lang === 'widget') {
      return this.figure(this.#assets.fences.get(offset), lang === 'mermaid' ? 'Diagram' : 'Widget');
    }
    const lines = value.split('\n');
    if (this.#styled) { return [new Paragraph({ style: 'Code', children: lines.map((line, index) => new TextRun({ text: line, ...(index > 0 ? { break: 1 } : {}) })) })]; }
    return [new Paragraph({
      shading: { type: ShadingType.CLEAR, fill: 'F3F4F6', color: 'auto' },
      children: lines.flatMap((line, index) => [new TextRun({ text: line, font: MONO, size: 19, ...(index > 0 ? { break: 1 } : {}) })]),
    })];
  }

  figure(picture: DocxPicture | undefined, what: string): Paragraph[] {
    if (picture === undefined || 'problem' in picture) {
      return [new Paragraph({ children: [this.run(picture === undefined ? `${what}: not drawn` : picture.problem, { em: true }, { color: '666666' })] })];
    }
    const out = [new Paragraph({ alignment: AlignmentType.CENTER, children: [this.imageRun(picture)] })];
    if (picture.caption !== undefined && this.#styled) { out.push(new Paragraph({ style: 'Caption', children: [new TextRun(picture.caption)] })); } else if (picture.caption !== undefined) { out.push(new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: picture.caption, size: 18, color: '666666' })] })); }
    return out;
  }

  imageRun(picture: Exclude<DocxPicture, { problem: string }>, height?: number): ImageRun {
    // shown at the size it was drawn for (pixels at 2×), never wider than the text, or at a line's height for inline maths
    let width = picture.width / 2;
    let tall = picture.height / 2;
    if (height !== undefined) { width = (picture.width / picture.height) * height; tall = height; }
    if (width > this.#widest) { tall = (tall * this.#widest) / width; width = this.#widest; }
    return new ImageRun({ type: picture.type, data: picture.bytes, transformation: { width: Math.round(width), height: Math.round(tall) } });
  }

  mathParagraph(tex: string): Paragraph {
    const picture = this.#assets.maths.get(mathKey(tex, true));
    if (picture === undefined || 'problem' in picture) { return new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: tex, font: MONO })] }); }
    return new Paragraph({ alignment: AlignmentType.CENTER, children: [this.imageRun(picture)] });
  }

  table(node: MdTable): Table {
    const columns = Math.max(...node.children.map((row) => row.children.length), 1);
    const align = node.align ?? [];
    const rows = node.children.map((row, rowIndex) => new TableRow({
      tableHeader: rowIndex === 0,
      children: Array.from({ length: columns }, (_unused, index) => {
        const cell = row.children[index];
        const side = align[index];
        return new TableCell({
          ...(rowIndex === 0 ? { shading: { type: ShadingType.CLEAR, fill: 'F3F4F6', color: 'auto' } } : {}),
          ...(this.#styled ? { margins: { top: 60, bottom: 60, left: 100, right: 100 } } : {}),
          children: [new Paragraph({
            ...(this.#styled ? { style: 'TableText' } : {}),
            ...(side === 'center' ? { alignment: AlignmentType.CENTER } : side === 'right' ? { alignment: AlignmentType.RIGHT } : {}),
            children: cell === undefined ? [] : this.inline(cell.children, rowIndex === 0 ? { strong: true } : {}),
          })],
        });
      }),
    }));
    return new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows });
  }

  inline(nodes: readonly PhrasingContent[], look: Look): ParagraphChild[] {
    return nodes.flatMap((node) => this.phrase(node, look));
  }

  run(text: string, look: Look, extra: IRunOptions = {}): TextRun {
    const style: IRunOptions = { ...(look.strong === true ? { bold: true } : {}), ...(look.em === true ? { italics: true } : {}), ...(look.struck === true ? { strike: true } : {}),
      ...(look.color === undefined ? {} : { color: look.color }), ...(look.smallCaps === true ? { smallCaps: true } : {}), ...(look.mark === true ? { highlight: 'yellow' as const } : {}),
      ...(look.scale === undefined ? {} : { size: Math.round((this.#styled ? this.#doc.look.size : 11) * 2 * look.scale) }),
      ...(look.key === true ? { font: MONO, border: { style: BorderStyle.SINGLE, size: 4, color: 'AAAAAA', space: 1 } } : {}),
    };
    return new TextRun({ text, ...style, ...extra });
  }

  phrase(node: PhrasingContent, look: Look): ParagraphChild[] {
    switch (node.type) {
      case 'text': return [this.run(node.value, look, look.link === true ? { style: 'Hyperlink' } : {})];
      case 'emphasis': return this.inline(node.children, { ...look, em: true });
      case 'strong': return this.inline(node.children, { ...look, strong: true });
      case 'delete': return this.inline(node.children, { ...look, struck: true });
      case 'inlineCode': return [this.#styled ? this.run(node.value, look, { style: 'InlineCode' }) : this.run(node.value, look, { font: MONO, shading: { type: ShadingType.CLEAR, fill: 'F3F4F6', color: 'auto' } })];
      case 'break': return [new TextRun({ text: '', break: 1 })];
      case 'link': return [new ExternalHyperlink({ link: node.url, children: this.linkRuns(node.children, { ...look, link: true }) })];
      case 'linkReference': {
        const def = this.#defs.get(node.identifier);
        return def === undefined ? this.inline(node.children, look) : [new ExternalHyperlink({ link: def.url, children: this.linkRuns(node.children, { ...look, link: true }) })];
      }
      case 'image': return this.inlineImage(node.url, node.alt ?? '');
      case 'imageReference': return this.inlineImage(this.#defs.get(node.identifier)?.url, node.alt ?? '');
      case 'inlineMath': {
        const picture = this.#assets.maths.get(mathKey(node.value, false));
        return picture === undefined || 'problem' in picture ? [this.run(node.value, look, { font: MONO })] : [this.imageRun(picture, 16)];
      }
      case 'footnoteReference': {
        const note = this.#notes.get(node.identifier);
        if (note === undefined) { return []; }
        let id = this.#noteIds.get(node.identifier);
        if (id === undefined) {
          id = this.#noteIds.size + 1;
          this.#noteIds.set(node.identifier, id);
          this.footnotes[id] = { children: note.children.flatMap((child) => (child.type === 'paragraph' ? [this.paragraph(child.children, 0)] : [])) };
        }
        return [new FootnoteReferenceRun(id)];
      }
      case 'textDirective': return this.inline(node.children, this.spanned(node, look));
      case 'html': return [];
    }
  }

  /** How an inline directive's text looks: a styled span, a key, a highlight; others show their text. */
  spanned(node: TextDirective, look: Look): Look {
    if (node.name === 'kbd') { return { ...look, key: true }; }
    if (node.name === 'mark') { return { ...look, mark: true }; }
    if (node.name !== 'span') { return look; }
    const wanted = attribute(node, 'color');
    const color = wanted === 'accent' ? this.#doc.look.accent : hexColor(wanted);
    const scale = SPAN_SIZES[attribute(node, 'size') ?? ''];
    return { ...look, ...(color === undefined ? {} : { color: hex(color) }), ...(classesOf(node).includes('smallcaps') ? { smallCaps: true } : {}), ...(scale === undefined ? {} : { scale }) };
  }

  linkRuns(nodes: readonly PhrasingContent[], look: Look): TextRun[] {
    // a hyperlink holds runs only, underlined in the link colour
    return nodes.flatMap((node) => this.phrase(node, look)).filter((child): child is TextRun => child instanceof TextRun);
  }

  inlineImage(url: string | undefined, alt: string): ParagraphChild[] {
    const picture = url === undefined ? undefined : this.#assets.images.get(url);
    if (picture === undefined || 'problem' in picture) { return [this.run(`[${alt || 'picture'}]`, { em: true }, { color: '666666' })]; }
    return [this.imageRun(picture)];
  }
}

/** The text's width in points on a document's upright or landscape pages. */
function textWidth(look: DocLook, landscape: boolean): number {
  const { width, height } = look.page;
  return (landscape && !look.landscape ? height : width) - 2 * points(look.margins.x, look.size);
}

/** The widest picture on a landscape page of a document without a page setup, in pixels (A4 with 2.5 cm margins). */
const LANDSCAPE_WIDTH = 930;

/** The Callout style, for paragraphs that carry their kind's colours themselves. */
const CALLOUT_STYLE: IParagraphStyleOptions = {
  id: 'Callout', name: 'Callout', basedOn: 'Normal', quickFormat: true,
  paragraph: { indent: { left: 200, right: 120 }, spacing: { before: 0, after: 0, line: 300 } },
};

/** The named styles of a document with a look of its own. */
function namedStyles(look: DocLook, headings: Headings): IStylesOptions {
  const size = Math.round(look.size * 2);
  const font = WORD_FONTS[look.fontKey];
  const heading = WORD_FONTS[look.headingKey];
  const color = look.headingColor === undefined ? {} : { color: hex(look.headingColor) };
  const accent = hex(look.accent);
  // Word counts lines in the font's own height, about 1.2 of its size
  const line = look.lineHeight === undefined ? 264 : Math.round((look.lineHeight / 1.2) * 240);
  const after = Math.round((look.paragraphSpace === undefined ? look.size * 0.7 : points(look.paragraphSpace, look.size)) * TWIPS);
  const headingStyle = (level: number) => ({
    name: `heading ${String(level)}`, basedOn: 'Normal', next: 'Normal', quickFormat: true,
    run: { font: heading, size: Math.round(size * (look.scale[level - 1] ?? 1)), bold: true, ...color },
    paragraph: {
      keepNext: true, keepLines: true, outlineLevel: level - 1, alignment: AlignmentType.LEFT, spacing: { before: Math.round(look.size * (level === 1 ? 1.6 : 1.3) * TWIPS), after: Math.round(look.size * 0.5 * TWIPS) },
      ...(look.headingRule && level === 1 ? { border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: accent, space: 4 } } } : {}),
      ...(look.numbered && level >= headings.base ? { numbering: { reference: HEADING_NUMBERS, level: level - headings.base } } : {}),
    },
  });
  const titleAlign = look.titleAlign === 'center' ? AlignmentType.CENTER : AlignmentType.LEFT;
  const own = (id: string, name: string, rest: Omit<IParagraphStyleOptions, 'id' | 'name'>): IParagraphStyleOptions => ({ id, name, basedOn: 'Normal', quickFormat: true, ...rest });
  return {
    default: {
      document: { run: { font, size, language: { value: look.lang } } },
      heading1: headingStyle(1), heading2: headingStyle(2), heading3: headingStyle(3), heading4: headingStyle(4), heading5: headingStyle(5), heading6: headingStyle(6),
      title: { name: 'Title', basedOn: 'Normal', next: 'Subtitle', quickFormat: true, run: { font: heading, size: Math.round(look.titleSize * (look.titlePage ? 1.35 : 1)) * 2, bold: true, ...color }, paragraph: { alignment: titleAlign, spacing: { before: 0, after: 120, line: 240 } } },
      listParagraph: { name: 'List Paragraph', basedOn: 'Normal', quickFormat: true, paragraph: { spacing: { after: 60 } } },
    },
    paragraphStyles: [
      { id: 'Normal', name: 'Normal', quickFormat: true, run: { font, size }, paragraph: { alignment: look.justify ? AlignmentType.JUSTIFIED : AlignmentType.LEFT, spacing: { after, line } } },
      own('Subtitle', 'Subtitle', { next: 'Normal', run: { font: heading, size: Math.round(look.titleSize * 0.65) * 2, color: '505050' }, paragraph: { alignment: titleAlign, spacing: { after: 120 } } }),
      own('Byline', 'Byline', { run: { color: '666666' }, paragraph: { alignment: titleAlign, spacing: { after: 200 }, ...(look.titleRule ? { border: { bottom: { style: BorderStyle.SINGLE, size: 8, color: accent, space: 8 } } } : {}) } }),
      own('Abstract', 'Abstract', { paragraph: look.titleAlign === 'center' ? { indent: { left: 560, right: 560 } } : {} }),
      own('Quote', 'Quote', { run: { italics: true, color: '444444' }, paragraph: { indent: { left: 480 }, border: { left: { style: BorderStyle.SINGLE, size: 12, color: 'CCCCCC', space: 8 } } } }),
      own('Code', 'Code', { run: { font: MONO, size: Math.round(size * 0.86) }, paragraph: { alignment: AlignmentType.LEFT, shading: { type: ShadingType.CLEAR, fill: 'F3F4F6', color: 'auto' }, spacing: { line: 240, after } } }),
      own('Caption', 'caption', { run: { size: Math.round(size * 0.85), color: '666666' }, paragraph: { alignment: AlignmentType.CENTER } }),
      own('TableText', 'Table Text', { paragraph: { alignment: AlignmentType.LEFT, spacing: { after: 0, line: 250 } } }),
      own('Header', 'header', { run: { size: Math.round(size * 0.85), color: '666666' }, paragraph: { alignment: AlignmentType.LEFT, spacing: { after: 0, line: 240 } } }),
      own('Footer', 'footer', { run: { size: Math.round(size * 0.85), color: '666666' }, paragraph: { alignment: AlignmentType.LEFT, spacing: { after: 0, line: 240 } } }),
      own('TOCHeading', 'TOC Heading', { run: { font: heading, size: Math.round(size * 1.3), bold: true, ...color }, paragraph: { alignment: AlignmentType.LEFT, spacing: { before: 200, after: 120 } } }),
      ...Array.from({ length: 6 }, (_unused, index): IParagraphStyleOptions => ({ id: `TOC${String(index + 1)}`, name: `toc ${String(index + 1)}`, basedOn: 'Normal', next: 'Normal', paragraph: { alignment: AlignmentType.LEFT, indent: { left: 240 * Math.max(0, index + 1 - headings.base) }, spacing: { after: 60 } } })),
      { ...CALLOUT_STYLE },
    ],
    characterStyles: [
      { id: 'Hyperlink', name: 'Hyperlink', run: { color: accent, underline: {} } },
      { id: 'InlineCode', name: 'Inline Code', quickFormat: true, run: { font: MONO, shading: { type: ShadingType.CLEAR, fill: 'F3F4F6', color: 'auto' } } },
    ],
  };
}

/** The title, subtitle, byline, logo and abstract, in their styles. */
function lookTitle(front: FrontMatter, look: DocLook, assets: DocxAssets): Paragraph[] {
  const logo = front.logo === undefined ? undefined : assets.images.get(front.logo);
  const out: Paragraph[] = [];
  if (logo !== undefined && !('problem' in logo)) {
    const width = logo.width / 2;
    const height = logo.height / 2;
    const scale = Math.min(1, (LOGO_BOX.width * PIXELS) / width, (LOGO_BOX.height * PIXELS) / height);
    out.push(new Paragraph({ alignment: look.titleAlign === 'center' ? AlignmentType.CENTER : AlignmentType.LEFT, children: [new ImageRun({ type: logo.type, data: logo.bytes, transformation: { width: Math.round(width * scale), height: Math.round(height * scale) } })] }));
  }
  if (front.title !== undefined) { out.push(new Paragraph({ heading: HeadingLevel.TITLE, children: [new TextRun(front.title)] })); }
  if (front.subtitle !== undefined) { out.push(new Paragraph({ style: 'Subtitle', children: [new TextRun(front.subtitle)] })); }
  const byline = [front.author, front.date].filter((part) => part !== undefined).join(' · ');
  if (byline !== '' || (out.length > 0 && look.titleRule)) { out.push(new Paragraph({ style: 'Byline', children: [new TextRun(byline)] })); }
  for (const text of front.abstract?.split(/\n\s*\n/) ?? []) { out.push(new Paragraph({ style: 'Abstract', children: [new TextRun(text.trim().replace(/\s*\n\s*/g, ' '))] })); }
  return out;
}

/** A running line as one paragraph: left, then tabs to the middle and the right edge. */
function runningParagraph(line: RunningLine, style: 'Header' | 'Footer', front: FrontMatter, width: number): Paragraph {
  const runs = RUNNING_SIDES.flatMap((side, index): TextRun[] => [
    ...(index === 0 ? [] : [new TextRun({ children: [new Tab()] })]),
    ...runningParts(line[side] ?? '', front).map((part) => ('text' in part ? new TextRun(part.text) : new TextRun({ children: [part.field === 'page' ? PageNumber.CURRENT : PageNumber.TOTAL_PAGES] }))),
  ]);
  return new Paragraph({ style, tabStops: [{ type: TabStopType.CENTER, position: Math.round((width * TWIPS) / 2) }, { type: TabStopType.RIGHT, position: Math.round(width * TWIPS) }], children: runs });
}

/** The sections of a document with a page of its own: a title page, a title across the columns, the body, its landscape pages. */
function lookSections(title: Paragraph[], stretches: readonly Stretch[], front: FrontMatter, look: DocLook): ISectionOptions[] {
  const page = (landscape: boolean) => {
    const edge = Math.round(Math.min(points(look.margins.y, look.size) / 2, 36) * TWIPS);
    const [short, long] = look.landscape ? [look.page.height, look.page.width] : [look.page.width, look.page.height];
    const [x, y] = [Math.round(points(look.margins.x, look.size) * TWIPS), Math.round(points(look.margins.y, look.size) * TWIPS)];
    return {
      size: { width: Math.round(short * TWIPS), height: Math.round(long * TWIPS), orientation: landscape || look.landscape ? PageOrientation.LANDSCAPE : PageOrientation.PORTRAIT },
      margin: { top: y, bottom: y, left: x, right: x, header: edge, footer: edge },
    };
  };
  const running = (landscape: boolean, first: boolean) => {
    const width = textWidth(look, landscape);
    const header = look.header === undefined ? undefined : new Header({ children: [runningParagraph(look.header, 'Header', front, width)] });
    const footer = look.footer === undefined ? undefined : new Footer({ children: [runningParagraph(look.footer, 'Footer', front, width)] });
    return {
      ...(header === undefined ? {} : { headers: { default: header, ...(first ? { first: new Header({ children: [new Paragraph({ style: 'Header', children: [] })] }) } : {}) } }),
      ...(footer === undefined ? {} : { footers: { default: footer, ...(first ? { first: footer } : {}) } }),
    };
  };
  const sections: ISectionOptions[] = [];
  const bare = { headers: { default: new Header({ children: [new Paragraph({ children: [] })] }) }, footers: { default: new Footer({ children: [new Paragraph({ children: [] })] }) } };
  // the first page goes without the header; a title page is a section of its own, which has neither
  const first = look.header !== undefined && !look.firstHeader;
  let start = title;
  if (look.titlePage && title.length > 0) {
    sections.push({ properties: { page: page(false), verticalAlign: VerticalAlignSection.CENTER }, ...(look.firstHeader ? running(false, false) : bare), children: title });
    start = [];
  } else if (look.columns > 1 && title.length > 0) {
    sections.push({ properties: { page: page(false), titlePage: first }, ...running(false, first), children: title });
    start = [];
  }
  for (const stretch of stretches) {
    const opens = sections.length === 0 && first;
    sections.push({
      properties: {
        page: page(stretch.landscape), ...(opens ? { titlePage: true } : {}), ...(look.columns > 1 ? { column: { count: look.columns, space: 480 } } : {}),
        ...(sections.length === 1 && !look.titlePage && look.columns > 1 && title.length > 0 && !stretch.landscape ? { type: SectionType.CONTINUOUS } : {}),
      },
      ...running(stretch.landscape, opens), children: [...start, ...stretch.blocks],
    });
    start = [];
  }
  return sections;
}

/** A landscape stretch's page in a document without a page setup of its own. */
const LANDSCAPE_PAGE = { page: { size: { orientation: PageOrientation.LANDSCAPE } } };

/** Write a parsed document as a Word file. */
export async function toDocx(tree: Root, front: FrontMatter, title: string, assets: DocxAssets): Promise<Uint8Array> {
  const look = resolveDocLook(front);
  const headings = headingsOf(tree, look);
  const writer = new DocxWriter(tree, assets, { look, headings, front });
  const titleBlock: Paragraph[] = look.styled ? lookTitle(front, look, assets) : front.title === undefined ? [] : [
    new Paragraph({ heading: HeadingLevel.TITLE, children: [new TextRun(front.title)] }),
    ...([front.author, front.date].some((part) => part !== undefined)
      ? [new Paragraph({ children: [new TextRun({ text: [front.author, front.date].filter((part) => part !== undefined).join(' · '), color: '666666' })] })]
      : []),
  ];
  const contents = look.toc === undefined ? [] : writer.contents(look.toc.title, look.toc.depth);
  const stretches = writer.stretches(tree.children, look.titlePage && contents.length > 0);
  const [opening, ...later] = stretches;
  // the contents go before the body, on upright pages
  const all = contents.length === 0 ? stretches : opening?.landscape === false ? [{ landscape: false, blocks: [...contents, ...opening.blocks] }, ...later] : [{ landscape: false, blocks: contents }, ...stretches];
  const [only = { landscape: false, blocks: [] }, ...others] = all;
  const sections: ISectionOptions[] = look.styled ? lookSections(titleBlock, all, front, look)
    : only.landscape && titleBlock.length > 0 ? [{ children: titleBlock }, ...all.map((stretch) => ({ ...(stretch.landscape ? { properties: LANDSCAPE_PAGE } : {}), children: stretch.blocks }))]
      : [only, ...others].map((stretch, index) => ({ ...(stretch.landscape ? { properties: LANDSCAPE_PAGE } : {}), children: [...(index === 0 ? titleBlock : []), ...stretch.blocks] }));
  const doc = new Document({
    title,
    ...(front.author === undefined ? {} : { creator: front.author }),
    styles: look.styled ? namedStyles(look, headings) : { default: { document: { run: { font: front.theme === 'modern' ? 'Inter' : 'Cambria', size: 22 } } }, ...(writer.callouts ? { paragraphStyles: [CALLOUT_STYLE] } : {}) },
    numbering: {
      config: [{
        reference: NUMBERED,
        levels: Array.from({ length: 9 }, (_unused, level) => ({
          level, format: level % 2 === 0 ? LevelFormat.DECIMAL : LevelFormat.LOWER_LETTER, text: `%${String(level + 1)}.`, alignment: AlignmentType.START,
          style: { paragraph: { indent: { left: 360 * (level + 1), hanging: 260 } } },
        })),
      }, ...(look.numbered ? [{
        reference: HEADING_NUMBERS,
        levels: Array.from({ length: 6 }, (_unused, level) => ({
          level, format: LevelFormat.DECIMAL, text: Array.from({ length: level + 1 }, (_none, index) => `%${String(index + 1)}`).join('.'), alignment: AlignmentType.START, suffix: LevelSuffix.SPACE,
        })),
      }] : [])],
    },
    footnotes: writer.footnotes,
    sections,
  });
  return new Uint8Array(await Packer.toBuffer(doc));
}
