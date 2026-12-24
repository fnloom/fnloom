/**
 * Markdown (mdast) → Word (`docx`): headings as Word's own heading styles, paragraphs with bold, italic, strike, code
 * and links, bulleted and numbered lists (nested), tables, code blocks in a monospace style, quotes, footnotes, and
 * pictures: images as they are, diagrams and widgets as PNGs the caller made (`DocxAssets`), maths as Word's own
 * equations (`omml.ts`; one Word can't hold is a PNG too). References are Word's own REF fields to bookmarks, so they
 * follow when the document is edited in Word, and citations link to the list of sources. Good, not
 * Word-perfect: no tracked changes or comments. A document with a look or page of its own is set in named styles (Normal,
 * Heading 1 to 6, Title, Subtitle, Quote, Code, Caption, Callout…), so it is restyled in Word in one place, with its
 * paper, margins, columns, running header and footer, page numbers and landscape pages as Word's sections, and its
 * contents as Word's own field. One without exports as documents always have. Pictures keep the size they ask for
 * against the text's width, stand beside the text as Word's own floating pictures, and are numbered with Word's own
 * caption fields; columns are Word's sections; boxes are a shaded cell; merged cells are Word's.
 */
import {
  AlignmentType, Bookmark, BorderStyle, Column, ColumnBreak, Document, ExternalHyperlink, FileChild, Footer, FootnoteReferenceRun, Header, HeadingLevel, HorizontalPositionAlign, HorizontalPositionRelativeFrom, ImageRun, InternalHyperlink, LeaderType, LevelFormat, LevelSuffix, LineRuleType, OverlapType,
  Math as OfficeMath, Packer, PageNumber, PageOrientation, PageReference, Paragraph, RelativeHorizontalPosition, Run, SectionType, ShadingType, SimpleField, Tab, Table, TableAnchorType, TableCell, TableLayoutType, TableOfContents, TableRow,
  TableBorders, TabStopType, TextRun, TextWrappingSide, TextWrappingType, VerticalAlignSection, VerticalAlignTable, VerticalPositionRelativeFrom, WidthType, XmlComponent,
  type IBorderOptions, type IParagraphOptions, type IParagraphStyleOptions, type IRunOptions, type ISectionOptions, type ISectionPropertiesOptions, type IStylesOptions, type ITableOptions, type IXmlableObject, type ParagraphChild,
} from 'docx';
import { isTag, isText, type ChildNode } from 'domhandler';
import { parseDocument } from 'htmlparser2';
import type { Definition, FootnoteDefinition, Heading, PhrasingContent, Root, RootContent, Table as MdTable } from 'mdast';
import type { ContainerDirective, LeafDirective, TextDirective } from 'mdast-util-directive';
import type { Math as MathBlock } from 'mdast-util-math';
import { CALLOUT_LOOKS, hexColor, mix, type CalloutKind, type FontKey } from '../../shared/deck-look.ts';
import { RUNNING_SIDES, TOC_DEPTH, points, resolveDocLook, runningParts, type DocLook, type RunningLine } from '../../shared/doc-look.ts';
import { attribute, calloutName, classesOf, labelled } from './directives.ts';
import { captionOf, FLOAT_SHARE, onlyImage, placementOf, separateFloats, type Figure, type Figures, type Placement } from './figures.ts';
import { headingsOf, startsPage, tocDepth, type Headings } from './headings.ts';
import { boxOf, columnsOf, docColors, settingOf, spaceOf, type Columns, type TextSetting } from './layout.ts';
import { ommlOf } from './omml.ts';
import { definitionsOf, isPhrasing, walkTree, type FrontMatter } from './parse.ts';
import { References, type Target } from './references.ts';
import { contentWidths, gridOf, tableOf, type TableSpec } from './tables.ts';
import { LOGO_BOX, SPAN_SIZES } from './typst.ts';
import { wordSources } from './word-sources.ts';

/** A picture for Word: PNG or JPEG bytes and its size in pixels. */
export type DocxPicture = { readonly bytes: Uint8Array; readonly type: 'png' | 'jpg'; readonly width: number; readonly height: number; readonly caption?: string; readonly stamp?: string; /** The alt text it has whatever stands around it (a template's slot). */ readonly alt?: string } | { readonly problem: string };

/** The pictures a document needs: fences by start offset, images by URL, and the maths Word can't hold as an equation by `display:tex` or `inline:tex`. */
export interface DocxAssets {
  readonly fences: ReadonlyMap<number, DocxPicture>;
  readonly images: ReadonlyMap<string, DocxPicture>;
  readonly maths: ReadonlyMap<string, DocxPicture>;
}

/** A picture there is, and a size in pixels. */
type Drawn = Exclude<DocxPicture, { problem: string }>;
interface PictureSize { readonly width: number; readonly height: number }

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
type Block = Paragraph | Table | TableOfContents | NumberedContents;

/** What a cell can hold: anything but a contents list. */
const inCell = (blocks: readonly Block[]) => blocks.filter((part): part is Paragraph | Table => part instanceof Paragraph || part instanceof Table);

/** Blocks on pages that lie the same way, in the same columns. */
interface Stretch {
  readonly landscape: boolean;
  readonly blocks: Block[];
  /** Its own text columns (`:::columns`); the gap in points. */
  readonly columns?: { readonly count: number; readonly gap: number; readonly widths?: readonly number[] };
  /** Whether it goes on where the one before it ended, on the same page. */
  readonly continues?: boolean;
}

/** The document's look, headings and front matter, as every part of the writer reads them. */
interface DocxDoc {
  readonly look: DocLook;
  readonly headings: Headings;
  readonly front: FrontMatter;
  readonly references: References;
}

/** The fonts a styled document names: ones every Word has, since a missing one is replaced by any font (a serif for a sans). */
const WORD_FONTS: Readonly<Record<FontKey, string>> = { sans: 'Calibri', serif: 'Georgia', mono: 'Consolas', rounded: 'Calibri', condensed: 'Arial Narrow', book: 'Cambria' };

/** A colour as Word writes it. */
function hex(color: string): string {
  return color.replace('#', '').toUpperCase();
}

/** A paragraph as tall as it says (in points) and no taller, with nothing in it but what floats from it. */
function spacer(height: number, children: ParagraphChild[] = []): Paragraph {
  return new Paragraph({ spacing: { before: 0, after: 0, line: Math.max(20, Math.min(31680, Math.round(height * TWIPS))), lineRule: LineRuleType.EXACT }, children });
}

/** One mark of a field: where it begins, where what it shows begins, or where it ends. */
class FieldMark extends XmlComponent {
  constructor(type: 'begin' | 'separate' | 'end', dirty = false) {
    super('w:fldChar');
    // Word works out a dirty field when it opens the file
    this.root.push({ _attr: { 'w:fldCharType': type, ...(dirty ? { 'w:dirty': 'true' } : {}) } });
  }
}

/** What a field works out, as Word writes it (with a space at each end: a switch at the very end is refused without one). */
class FieldCode extends XmlComponent {
  constructor(instruction: string) {
    super('w:instrText');
    this.root.push({ _attr: { 'xml:space': 'preserve' } }, ` ${instruction} `);
  }
}

/** A run that holds a mark or a code of a field. */
class FieldRun extends Run {
  constructor(look: IRunOptions, child: XmlComponent) {
    super(look);
    this.root.push(child);
  }
}

/** An element of Word's with others in it. */
class Element extends XmlComponent {
  constructor(name: string, children: readonly (XmlComponent | { readonly _attr: Record<string, string> })[]) {
    super(name);
    this.root.push(...children);
  }
}

/** One line of a contents list: its heading's bookmark, how deep it is, and what it says. */
interface ContentsLine { readonly bookmark: string; readonly depth: number; readonly text: string }

/**
 * Word's own contents list with the headings' numbers in it from the start. `docx` fills one in from the headings
 * without their numbers, which Word adds only when someone updates the whole list.
 */
class NumberedContents extends FileChild {
  constructor(title: string, levels: string, width: number, lines: readonly ContentsLine[]) {
    super('w:sdt');
    const say = (name: string, value: string) => new Element(name, [{ _attr: { 'w:val': value } }]);
    const start = [new FieldRun({}, new FieldMark('begin', true)), new FieldRun({}, new FieldCode(`TOC \\h \\o "${levels}"`)), new FieldRun({}, new FieldMark('separate'))];
    const paragraphs = lines.map(({ bookmark, depth, text }, index) => new Paragraph({
      style: `TOC${String(depth)}`, tabStops: [{ type: TabStopType.RIGHT, position: width, leader: LeaderType.DOT }],
      children: [...(index === 0 ? start : []), new InternalHyperlink({ anchor: bookmark, children: [new TextRun(text), new TextRun({ children: [new Tab()] }), new PageReference(bookmark, { hyperlink: true })] })],
    }));
    this.root.push(
      new Element('w:sdtPr', [say('w:alias', title), new Element('w:docPartObj', [say('w:docPartGallery', 'Table of Contents'), new Element('w:docPartUnique', [])])]),
      new Element('w:sdtContent', [...paragraphs, new Paragraph({ children: [new FieldRun({}, new FieldMark('end'))] })]),
    );
  }
}

/** A field of Word's with what it shows until Word works it out again: `CHARFORMAT` gives that the look of the field's own code. */
function fieldRuns(instruction: string, look: IRunOptions, shown: TextRun): ParagraphChild[] {
  const run = (child: XmlComponent) => new FieldRun(look, child);
  return [run(new FieldMark('begin')), run(new FieldCode(`${instruction} \\* CHARFORMAT`)), run(new FieldMark('separate')), shown, run(new FieldMark('end'))];
}

/** Markup as the objects `docx` writes, with every space in it (its own reader drops a text that is only a space). */
function xmlObjects(nodes: readonly ChildNode[]): Array<IXmlableObject | string> {
  return nodes.flatMap((node): Array<IXmlableObject | string> => {
    if (isText(node)) { return [node.data]; }
    if (!isTag(node)) { return []; }
    return [{ [node.name]: [...(Object.keys(node.attribs).length === 0 ? [] : [{ _attr: node.attribs }]), ...xmlObjects(node.children)] }];
  });
}

/** An equation of Word's from its markup: in a line of text, or a paragraph of its own (`m:oMathPara`). */
class Equation extends OfficeMath {
  readonly #markup: IXmlableObject;
  constructor(omml: string, display: boolean) {
    super({ children: [] });
    const math = `<m:oMath>${omml}</m:oMath>`;
    const [markup] = xmlObjects(parseDocument(display ? `<m:oMathPara>${math}</m:oMathPara>` : math, { xmlMode: true }).children);
    this.#markup = typeof markup === 'object' ? markup : {};
  }
  override prepForXml(): IXmlableObject {
    return this.#markup;
  }
}

/** An id as Word names bookmarks: letters, digits and underscores, at most 40. */
export function bookmarkName(id: string): string {
  return id.replace(/\W/g, '_').replace(/^(?=[\d_])/, 'b').slice(0, 40);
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
/** Drawing units (EMU) in a point. */
const EMU = 12700;
/** The space between a floating picture and its text, in points. */
const FLOAT_GAP = 13;
/** The space inside a box, in twentieths of a point. */
const BOX_PAD = 200;
const ALIGN = { left: AlignmentType.LEFT, center: AlignmentType.CENTER, right: AlignmentType.RIGHT, justify: AlignmentType.JUSTIFIED } as const;

/** The alt text of a picture: its own (a template's slot), else the one written with it. */
function named({ alt: own }: Drawn, written = ''): { altText?: { title: string; description: string; name: string } } {
  const alt = own ?? written;
  return alt === '' ? {} : { altText: { title: alt, description: alt, name: alt } };
}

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
  /** Whether a callout or a caption was written (its style is then there). */
  callouts = false;
  captions = false;
  /** Whether a list of sources was. */
  sources = false;
  /** Each id's bookmark, and the ids whose bookmark is written. */
  readonly #names = new Map<string, string>();
  readonly #marked = new Set<string>();
  readonly #figures: Figures;
  /** Whether the document has a contents list with numbers in it, whose lines lead to the headings. */
  readonly #numberedContents: boolean;
  /** How runs look in the container being written: its text's colour. */
  #run: Look = {};
  /** How paragraphs are set in the container being written. */
  #set: Pick<IParagraphOptions, 'alignment' | 'spacing'> = {};
  /** One numbering instance per ordered list, so each restarts at its start. */
  #lists = 0;

  constructor(tree: Root, assets: DocxAssets, doc: DocxDoc) {
    this.#assets = assets;
    this.#doc = doc;
    this.#styled = doc.look.styled;
    this.#figures = doc.references.figures;
    this.#numberedContents = doc.look.numbered && (doc.look.toc !== undefined || [...walkTree(tree)].some((node) => node.type === 'leafDirective' && node.name === 'toc'));
    const found = definitionsOf(tree);
    this.#defs = found.defs;
    this.#notes = found.notes;
  }

  get listCount(): number { return this.#lists; }

  blocks(nodes: readonly RootContent[], indent = 0): Block[] {
    let before: RootContent | undefined;
    return separateFloats(nodes).flatMap((node) => {
      const made = [...this.#between(before, node), ...this.block(node, indent)];
      before = node;
      return made;
    });
  }

  /** What parts two callouts in a row, which Word would draw as one: a line of no height. */
  #between(before: RootContent | undefined, node: RootContent): Paragraph[] {
    const isCallout = (one: RootContent | undefined) => one?.type === 'containerDirective' && calloutName(one) !== undefined;
    return isCallout(before) && isCallout(node) ? [spacer(1)] : [];
  }

  /**
   * The document's own blocks, in stretches of upright and landscape pages and of text in columns. A page break is a property of the
   * paragraph after it, so no empty paragraph is left behind; `broken` starts the first block on a new page.
   */
  stretches(nodes: readonly RootContent[], broken = false): Stretch[] {
    const out: Stretch[] = [{ landscape: false, blocks: [] }];
    let pending = broken;
    let before: RootContent | undefined;
    const flow = (list: readonly RootContent[], landscape: boolean): void => {
      for (const node of separateFloats(list)) {
        if (node.type === 'leafDirective' && node.name === 'pagebreak') { pending = true; continue; }
        if (node.type === 'containerDirective' && node.name === 'landscape' && !landscape) {
          out.push({ landscape: true, blocks: [] });
          this.#fit(true);
          pending = false;
          flow(labelled(node).content, true);
          out.push({ landscape: false, blocks: [] });
          this.#fit(false);
          pending = false;
          continue;
        }
        if (node.type === 'containerDirective' && node.name === 'columns') {
          const columns = columnsOf(node);
          const space = points(columns.gap, this.#size());
          out.push({ landscape, continues: !pending, columns: { count: columns.count, gap: space, ...(columns.widths === undefined ? {} : { widths: columns.widths }) }, blocks: this.inColumns(columns, space) });
          out.push({ landscape, continues: true, blocks: [] });
          pending = false;
          continue;
        }
        const breaks = pending || (node.type === 'heading' && startsPage(node, this.#doc.look));
        const plain = node.type === 'paragraph' && !this.isFigure(node);
        const made = breaks && node.type === 'heading' ? [this.heading(node, true)] : breaks && node.type === 'paragraph' && plain ? [this.paragraph(node.children, 0, true)] : this.block(node, 0);
        if (made.length === 0) { continue; }
        // a table or a figure can't start a page by itself: a line of no height before it does
        if (breaks && node.type !== 'heading' && !plain) { out.at(-1)?.blocks.push(new Paragraph({ pageBreakBefore: true, spacing: { before: 0, after: 0, line: 20, lineRule: LineRuleType.EXACT }, children: [] })); }
        out.at(-1)?.blocks.push(...(breaks ? [] : this.#between(before, node)), ...made);
        before = node;
        pending = false;
      }
    };
    this.#fit(false);
    flow(nodes, false);
    const kept = out.filter((stretch, index) => stretch.blocks.length > 0 || (index === 0 && out.length === 1));
    // Word evens columns out only when a section comes after them
    const last = kept.at(-1);
    return last?.columns === undefined ? kept : [...kept, { landscape: last.landscape, continues: true, blocks: [gap()] }];
  }

  /** What columns hold, one after another with Word's column breaks between them. */
  inColumns({ count, pieces, widths }: Columns, space: number): Block[] {
    const room = this.#widest - space * PIXELS * (count - 1);
    return pieces.flatMap((piece, index): Block[] => [
      ...(index === 0 ? [] : [new Paragraph({ spacing: { before: 0, after: 0, line: 20, lineRule: LineRuleType.EXACT }, children: [new ColumnBreak()] })]),
      ...this.within(room * (widths?.[index % count] ?? 1 / count), () => this.blocks(piece)),
    ]);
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
      case 'paragraph': return this.figureOf(node) ?? [this.paragraph(node.children, indent)];
      case 'thematicBreak': return [new Paragraph({ border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: 'BBBBBB', space: 1 } }, children: [] })];
      case 'blockquote': return node.children.flatMap((child) => (child.type === 'paragraph' ? [this.quoted(child.children)] : this.block(child, indent)));
      case 'list': return this.list(node, indent);
      case 'code': return this.figureOf(node) ?? this.code(node.lang ?? undefined, node.value, node.position?.start.offset ?? -1);
      case 'math': return this.equation(node, indent);
      case 'table': return this.#styled ? [this.table(node), gap()] : [this.table(node)];
      case 'containerDirective': return this.container(node, indent);
      case 'leafDirective': return node.name === 'space' ? [spacer(points(spaceOf(node), this.#size()))] : node.name === 'toc' ? this.contents(node.children, tocDepth(attribute(node, 'depth'), TOC_DEPTH)) : node.name === 'bibliography' ? this.sourceList(node) : [];
      case 'yaml': case 'definition': case 'footnoteDefinition': case 'listItem': case 'tableRow': case 'tableCell': return [];
    }
  }

  /** The bookmark an id has in Word, where no two may share a name. */
  bookmark(id: string): string {
    const known = this.#names.get(id);
    if (known !== undefined) { return known; }
    const taken = new Set(this.#names.values());
    const wanted = bookmarkName(id);
    let name = wanted;
    for (let count = 2; taken.has(name); count += 1) { name = `${wanted.slice(0, 40 - String(count).length)}${String(count)}`; }
    this.#names.set(id, name);
    return name;
  }

  /** What an id stands on, in its bookmark (once for each id). */
  marked(id: string | undefined, children: ParagraphChild[]): ParagraphChild[] {
    if (id === undefined || children.length === 0 || this.#marked.has(id)) { return children; }
    this.#marked.add(id);
    return [new Bookmark({ id: this.bookmark(id), children })];
  }

  heading(node: Heading, breaks: boolean): Paragraph {
    const { id } = this.#doc.headings.entries.get(node) ?? {};
    const named = node.data?.attributes?.id !== undefined || this.#doc.references.isTarget(id, node) ? id : undefined;
    return new Paragraph({
      heading: HEADINGS[Math.min(node.depth, 6) - 1] ?? HeadingLevel.HEADING_6, ...(breaks ? { pageBreakBefore: true } : {}),
      ...this.#numbering(node), ...(this.#set.alignment === undefined ? {} : { alignment: this.#set.alignment }),
      // the paragraph's own mark colours its number
      ...(this.#run.color === undefined ? {} : { run: { color: this.#run.color } }), children: this.#listed(node, this.marked(named, this.inline(node.children, this.#run))),
    });
  }

  /** A heading in the bookmark a numbered contents list leads to. */
  #listed(node: Heading, children: ParagraphChild[]): ParagraphChild[] {
    const place = this.#numberedContents ? [...this.#doc.headings.entries.keys()].indexOf(node) + 1 : 0;
    return place === 0 || children.length === 0 ? children : [new Bookmark({ id: `_Toc${String(place)}`, children })];
  }

  /** How deep a heading's number is, where its style doesn't already say it (a level left out above it); none for one left out of the numbers. */
  #numbering(node: Heading): Pick<IParagraphOptions, 'numbering'> {
    const { look, headings } = this.#doc;
    if (!look.numbered) { return {}; }
    const level = headings.entries.get(node)?.level;
    if (level === undefined) { return { numbering: false }; }
    return level === node.depth - headings.base ? {} : { numbering: { reference: HEADING_NUMBERS, level } };
  }

  /** The text's size, in points. */
  #size(): number {
    return this.#styled ? this.#doc.look.size : 11;
  }

  /** Text with its own alignment and spacing. */
  setting({ align, lineHeight, space }: TextSetting, write: () => Block[]): Block[] {
    const before = this.#set;
    const spacing = { ...before.spacing, ...(lineHeight === undefined ? {} : { line: Math.round((lineHeight / 1.2) * 240) }), ...(space === undefined ? {} : { after: Math.round(points(space, this.#size()) * TWIPS) }) };
    this.#set = { ...before, ...(align === undefined ? {} : { alignment: ALIGN[align] }), ...(Object.keys(spacing).length === 0 ? {} : { spacing }) };
    const blocks = write();
    this.#set = before;
    return blocks;
  }

  /** Blocks in one cell of their own: a fill, a bar, or nothing drawn (columns inside something else). */
  cell(blocks: readonly Block[], look: { readonly fill?: string; readonly bar?: string; readonly pad: number; readonly width?: number; readonly middle?: boolean }): TableCell {
    const none = { style: BorderStyle.NONE, size: 0, color: 'auto' };
    const inner = inCell(blocks);
    return new TableCell({
      borders: { top: none, right: none, bottom: none, left: look.bar === undefined ? none : { style: BorderStyle.SINGLE, size: 24, color: look.bar } },
      ...(look.fill === undefined ? {} : { shading: { type: ShadingType.CLEAR, fill: look.fill, color: 'auto' } }),
      margins: { top: look.pad === 0 ? 0 : 100, bottom: look.pad === 0 ? 0 : 100, left: look.pad, right: look.pad },
      ...(look.width === undefined ? {} : { width: { size: Math.round(look.width * 100), type: WidthType.PERCENTAGE } }),
      ...(look.middle === true ? { verticalAlign: VerticalAlignTable.CENTER } : {}),
      // a cell ends with a paragraph
      children: [...inner, ...(inner.length === 0 || inner.at(-1) instanceof Table ? [new Paragraph({ children: [] })] : [])],
    });
  }

  /** Write with pictures at most `width` pixels wide. */
  within<T>(width: number, write: () => T): T {
    const before = this.#widest;
    this.#widest = Math.max(20, Math.floor(width));
    const made = write();
    this.#widest = before;
    return made;
  }

  /** A filled panel: one shaded cell. */
  box(node: ContainerDirective): Block[] {
    const { label, content } = labelled(node);
    const { fill, text } = boxOf(node, this.#doc.look);
    const before = this.#run;
    // on a dark fill every run says its colour, headings and links too
    this.#run = text === undefined ? {} : { color: hex(text) };
    const blocks = this.within(this.#widest - 2 * (BOX_PAD / TWIPS) * PIXELS, () => this.setting(settingOf(node), () => [
      ...(label.length === 0 ? [] : [new Paragraph({ ...this.#set, children: this.inline(label, { ...this.#run, strong: true }) })]), ...this.blocks(content),
    ]));
    this.#run = before;
    return [new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, borders: TableBorders.NONE, rows: [new TableRow({ children: [this.cell(blocks, { fill: hex(fill), pad: BOX_PAD })] })] }), gap()];
  }

  /** Columns inside something else, where Word can't start a section: cells side by side, or the text on its own when it doesn't break. */
  columnCells(node: ContainerDirective): Block[] {
    const { count, pieces, widths } = columnsOf(node);
    if (pieces.length < 2) { return this.blocks(pieces[0] ?? []); }
    const share = (index: number) => widths?.[index] ?? 1 / count;
    const rows = Array.from({ length: Math.ceil(pieces.length / count) }, (_unused, y) => new TableRow({
      children: Array.from({ length: count }, (_none, x) => this.within(this.#widest * share(x) - 12, () => this.cell(this.blocks(pieces[y * count + x] ?? []), { pad: 100, width: share(x) }))),
    }));
    return [new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, layout: TableLayoutType.FIXED, borders: TableBorders.NONE, rows }), gap()];
  }

  /** A container: a table, a box, columns, set text, or a callout (paragraphs in the Callout style in its kind's colours, or a shaded cell around anything else). */
  container(node: ContainerDirective, indent: number): Block[] {
    const { label, content } = labelled(node);
    const callout = calloutName(node);
    if (callout === undefined) {
      switch (node.name) {
        case 'table': return this.tableBlock(node, indent);
        case 'box': return this.box(node);
        case 'columns': return this.columnCells(node);
        case 'block': case 'center': case 'right': case 'left': case 'justify': return this.setting(settingOf(node), () => this.blocks(node.children, indent));
        default: return this.blocks(node.children, indent);
      }
    }
    const run = this.#run;
    this.#run = {};
    const made = this.callout(callout, label, content, attribute(node, 'id'));
    this.#run = run;
    return made;
  }

  callout(callout: CalloutKind, label: readonly PhrasingContent[], content: readonly RootContent[], id: string | undefined): Block[] {
    this.callouts = true;
    const { color, label: word } = CALLOUT_LOOKS[callout];
    const bar = { left: { style: BorderStyle.SINGLE, size: 24, color: hex(color), space: 8 } };
    const shading = { type: ShadingType.CLEAR, fill: hex(mix('#ffffff', color, 0.08)), color: 'auto' };
    const title = this.marked(id, label.length === 0 ? [this.run(word, { strong: true, color: hex(color) })] : this.inline(label, { strong: true, color: hex(color) }));
    if (content.every((child) => child.type === 'paragraph')) {
      return [title, ...content.map((child) => this.inline(child.children, {}))].map((children, index, all) => new Paragraph({
        style: 'Callout', border: bar, shading, keepNext: index < all.length - 1, children, spacing: { before: index === 0 ? 100 : 0, after: index === all.length - 1 ? 200 : 0 },
      }));
    }
    const none = { style: BorderStyle.NONE, size: 0, color: 'auto' };
    const inner = inCell(this.blocks(content));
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
    const name = typeof title === 'string' && title !== '' ? title : 'Contents';
    const last = Math.min(6, base + depth - 1);
    const levels = `${String(base)}-${String(last)}`;
    const { look } = this.#doc;
    const lines = [...entries.values()].flatMap((one, index) => (one.depth > last || one.text === '' ? [] : [{ bookmark: `_Toc${String(index + 1)}`, depth: one.depth, text: one.number === undefined ? one.text : `${one.number} ${one.text}` }]));
    if (look.numbered && lines.length > 0) { return [...heading, new NumberedContents(name, levels, Math.round((textWidth(look, false) * TWIPS) / look.columns), lines)]; }
    return [...heading, new TableOfContents(name, { hyperlink: true, headingStyleRange: levels })];
  }

  /** A quoted paragraph: indented, with a bar on its left. */
  quoted(children: readonly PhrasingContent[]): Paragraph {
    if (this.#styled) { return new Paragraph({ style: 'Quote', children: this.inline(children, this.#run) }); }
    return new Paragraph({ indent: { left: 480 }, border: { left: { style: BorderStyle.SINGLE, size: 12, color: 'CCCCCC', space: 8 } }, children: this.inline(children, { ...this.#run, em: true }) });
  }

  paragraph(children: readonly PhrasingContent[], indent: number, breaks = false): Paragraph {
    return new Paragraph({ ...(breaks ? { pageBreakBefore: true } : {}), ...(this.#styled && children.length === 1 && children[0]?.type === 'image' ? { alignment: AlignmentType.CENTER } : {}), ...(indent > 0 ? { indent: { left: indent * 360 } } : {}), ...this.#set, children: this.inline(children, this.#run) });
  }

  list(node: Extract<RootContent, { type: 'list' }>, level: number): Paragraph[] {
    const ordered = node.ordered === true;
    const instance = ordered ? ++this.#lists : 0;
    return node.children.flatMap((item) => item.children.flatMap((child, index): Paragraph[] => {
      if (child.type === 'list') { return this.list(child, level + 1); }
      if (child.type !== 'paragraph' || this.isFigure(child)) { return this.block(child, level + 1).filter((part): part is Paragraph => part instanceof Paragraph); }
      const box = index === 0 && item.checked !== null && item.checked !== undefined ? [new TextRun(item.checked ? '☑ ' : '☐ ')] : [];
      const runs = [...box, ...this.inline(child.children, this.#run)];
      if (index > 0) { return [new Paragraph({ indent: { left: (level + 1) * 360 }, ...this.#set, children: runs })]; }
      return [ordered
        ? new Paragraph({ numbering: { reference: NUMBERED, level: Math.min(level, 8), instance }, ...this.#set, children: runs })
        : new Paragraph({ bullet: { level: Math.min(level, 8) }, ...this.#set, children: runs })];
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

  /** Whether a paragraph is a picture with a size, side or caption. */
  isFigure(node: RootContent): boolean {
    const image = onlyImage(node);
    return image !== undefined && this.#figures.has(image);
  }

  /** A picture, diagram or widget at its size, on its side, with its caption; undefined when it has none of that. */
  figureOf(node: RootContent): Block[] | undefined {
    const own = onlyImage(node) ?? (node.type === 'code' ? node : undefined);
    const figure = own === undefined ? undefined : this.#figures.get(own);
    if (own === undefined || figure === undefined) { return undefined; }
    const what = own.type === 'image' ? own.alt ?? '' : own.lang === 'mermaid' ? 'Diagram' : 'Widget';
    const picture = own.type === 'image' ? this.#assets.images.get(own.url) : this.#assets.fences.get(own.position?.start.offset ?? -1);
    const { placement } = figure;
    const side = placement.align ?? (this.#set.alignment === AlignmentType.RIGHT ? 'right' : this.#set.alignment === AlignmentType.LEFT ? 'left' : 'center');
    if (picture === undefined || 'problem' in picture) { return [...this.figure(picture, what || 'Picture'), ...this.caption(figure, undefined, side)]; }
    const size = this.sized(picture, placement, placement.float === undefined ? 1 : FLOAT_SHARE);
    const caption = this.caption(figure, picture, placement.float === undefined ? side : 'center');
    // without a caption, the picture is what a link leads to
    const drawn = () => (caption.length === 0 ? this.marked(figure.id, [this.pictureRun(picture, size, what)]) : [this.pictureRun(picture, size, what)]);
    if (placement.float === undefined) {
      return [new Paragraph({ alignment: ALIGN[side], ...(caption.length === 0 ? {} : { keepNext: true }), children: drawn() }), ...caption];
    }
    return caption.length === 0 ? [this.floatingPicture(picture, size, what, placement.float)] : [this.floatingFigure(this.pictureRun(picture, size, what), size.width, caption, placement.float)];
  }

  /** Word's own floating picture, from a line of no height before the text it stands beside. */
  floatingPicture(picture: Drawn, size: PictureSize, alt: string, side: 'left' | 'right'): Paragraph {
    const near = Math.round(FLOAT_GAP * EMU);
    const left = side === 'left';
    return spacer(1, [new ImageRun({
      type: picture.type, data: picture.bytes, transformation: size, altText: { title: alt, description: alt, name: alt || 'Picture' },
      floating: {
        horizontalPosition: { relative: HorizontalPositionRelativeFrom.COLUMN, align: left ? HorizontalPositionAlign.LEFT : HorizontalPositionAlign.RIGHT },
        verticalPosition: { relative: VerticalPositionRelativeFrom.PARAGRAPH, offset: 0 },
        wrap: { type: TextWrappingType.SQUARE, side: TextWrappingSide.BOTH_SIDES }, margins: { top: 0, bottom: Math.round(near / 2), left: left ? 0 : near, right: left ? near : 0 },
      },
    })]);
  }

  /** A floating picture with a caption: a table of one cell, which text runs beside too. */
  floatingFigure(run: ImageRun, pixels: number, caption: readonly Paragraph[], side: 'left' | 'right'): Table {
    const near = Math.round(FLOAT_GAP * TWIPS);
    const width = Math.round((pixels / PIXELS) * TWIPS);
    const left = side === 'left';
    return new Table({
      width: { size: width, type: WidthType.DXA }, columnWidths: [width], layout: TableLayoutType.FIXED, borders: TableBorders.NONE,
      float: {
        horizontalAnchor: TableAnchorType.TEXT, verticalAnchor: TableAnchorType.TEXT, relativeHorizontalPosition: left ? RelativeHorizontalPosition.LEFT : RelativeHorizontalPosition.RIGHT, absoluteVerticalPosition: 1,
        leftFromText: left ? 0 : near, rightFromText: left ? near : 0, topFromText: 0, bottomFromText: Math.round(near / 2), overlap: OverlapType.NEVER,
      },
      rows: [new TableRow({ children: [this.cell([new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 0, after: 60 }, keepNext: true, children: [run] }), ...caption], { pad: 0 })] })],
    });
  }

  /** A picture's size in pixels: what it asks for against the text's width, keeping its shape, else its own size up to `most` of the width. */
  sized(picture: Drawn, { width, height }: Placement, most: number): PictureSize {
    const shape = picture.width / Math.max(1, picture.height);
    const wanted = [
      ...(width === undefined ? [] : ['share' in width ? this.#widest * width.share : points(width.length, this.#size()) * PIXELS]),
      ...(height === undefined ? [] : [points(height, this.#size()) * PIXELS * shape]),
    ];
    const wide = Math.max(1, Math.min(...(wanted.length === 0 ? [picture.width / 2, this.#widest * most] : wanted), this.#widest));
    return { width: Math.round(wide), height: Math.max(1, Math.round(wide / shape)) };
  }

  pictureRun(picture: Drawn, size: PictureSize, alt: string): ImageRun {
    return new ImageRun({ type: picture.type, data: picture.bytes, transformation: size, altText: { title: alt, description: alt, name: alt || 'Picture' } });
  }

  /** A caption in Word's caption style, its number Word's own field (so Word renumbers it, and lists of figures find it). */
  caption(figure: Figure | undefined, picture: { readonly caption?: string; readonly stamp?: string } | undefined, side: 'left' | 'center' | 'right', keepNext = false): Paragraph[] {
    const { label, text } = captionOf(figure, picture);
    if (label === undefined && text === undefined) { return []; }
    this.captions = true;
    const [word = '', number = ''] = label?.split(' ') ?? [];
    const named = label === undefined ? [] : [this.run(`${word} `, this.#run), new SimpleField(`SEQ ${word} \\* ARABIC`, number)];
    return [new Paragraph({
      style: 'Caption', alignment: ALIGN[side], ...(keepNext ? { keepNext: true } : {}),
      children: [...this.marked(figure?.id, named), ...(text === undefined ? [] : label === undefined ? this.marked(figure?.id, [this.run(text, this.#run)]) : [this.run(`: ${text}`, this.#run)])],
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

  imageRun(picture: Exclude<DocxPicture, { problem: string }>, height?: number, alt = ''): ImageRun {
    // shown at the size it was drawn for (pixels at 2×), never wider than the text, or at a line's height for inline maths
    let width = picture.width / 2;
    let tall = picture.height / 2;
    if (height !== undefined) { width = (picture.width / picture.height) * height; tall = height; }
    if (width > this.#widest) { tall = (tall * this.#widest) / width; width = this.#widest; }
    return new ImageRun({ type: picture.type, data: picture.bytes, transformation: { width: Math.round(width), height: Math.round(tall) }, ...named(picture, alt) });
  }

  /** Maths as Word's own equation, else the picture made of it, else its LaTeX. */
  math(tex: string, display: boolean, look: Look): ParagraphChild {
    const picture = this.#assets.maths.get(mathKey(tex, display));
    if (picture !== undefined && !('problem' in picture)) { return display ? this.imageRun(picture) : this.imageRun(picture, 16); }
    const made = ommlOf(tex, display, look.color);
    return 'problem' in made ? this.run(tex, look, { font: MONO }) : new Equation(made.omml, display);
  }

  /** An equation in a paragraph of its own; with a number, between an empty cell and the number, which Word counts. */
  equation(node: MathBlock, indent: number): Block[] {
    const id = node.data?.attributes?.id;
    const number = this.#doc.references.equation(node);
    if (number === undefined) { return [new Paragraph({ alignment: AlignmentType.CENTER, children: this.marked(id, [this.math(node.value, true, this.#run)]) })]; }
    const count = [this.run('(', this.#run), ...this.marked(id, [new SimpleField('SEQ Equation \\* ARABIC', String(number))]), this.run(')', this.#run)];
    // a list holds paragraphs only
    if (indent > 0) { return [new Paragraph({ indent: { left: indent * 360 }, children: [this.math(node.value, false, this.#run), this.run('  ', this.#run), ...count] })]; }
    const side = 0.09;
    const cells = [
      { width: side, children: [] }, { width: 1 - 2 * side, children: [new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 60, after: 60 }, children: [this.math(node.value, true, this.#run)] })] },
      { width: side, children: [new Paragraph({ alignment: AlignmentType.RIGHT, spacing: { before: 60, after: 60 }, children: count })] },
    ];
    return [new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, borders: TableBorders.NONE, ...this.#columnWidths(cells.map((cell) => cell.width)), rows: [new TableRow({ cantSplit: true, children: cells.map(({ width, children }) => this.cell(children, { pad: 0, width, middle: true })) })] }), gap()];
  }

  /** The list of sources, each in the bookmark its citations lead to. */
  sourceList(node: LeafDirective): Block[] {
    const { listed, anchored } = this.#doc.references.sources(node);
    if (listed.length === 0) { return []; }
    this.sources = true;
    const title = node.children.length === 0 ? [] : [new Paragraph({ keepNext: true, children: this.inline(node.children, { ...this.#run, strong: true }) })];
    return [...title, ...listed.map(({ id, mark, text }) => {
      const words = [...(mark === undefined ? [] : [this.run(mark, this.#run), new TextRun({ children: [new Tab()] })]), ...this.inline(text, this.#run)];
      return new Paragraph({ style: 'Bibliography', children: anchored ? this.marked(id, words) : words });
    })];
  }

  /** A reference as Word's own field, which says what its bookmark holds: a caption's label, a heading's number or words, an equation's number, a callout's title. */
  reference({ id, kind, text, number }: Target, look: Look): ParagraphChild[] {
    const link = { ...look, color: look.color ?? hex(this.#doc.look.accent) };
    // what has neither a number nor a caption has no words of its own to repeat
    if (text === id && number === undefined && kind !== 'section' && kind !== 'callout') { return [new InternalHyperlink({ anchor: this.bookmark(id), children: [this.run(text, link)] })]; }
    const own = number !== undefined && (kind === 'section' || kind === 'equation') ? number : text;
    const lead = text.slice(0, text.length - own.length);
    return [...(lead === '' ? [] : [this.run(lead, link)]), ...fieldRuns(`REF ${this.bookmark(id)}${kind === 'section' && number !== undefined ? ' \\r' : ''} \\h`, this.runLook(link), this.run(own, link))];
  }

  /** An inline directive: a reference, a citation, or text with a look. */
  directive(node: TextDirective, look: Look): ParagraphChild[] {
    const { references } = this.#doc;
    const pieces = references.pieces(node);
    if (pieces === undefined) { return this.inline(node.children, this.spanned(node, look)); }
    // a link holds only runs
    if (look.link === true) { return pieces.map((piece) => this.run(piece.text, look, { style: 'Hyperlink' })); }
    const target = references.target(node);
    if (target !== undefined) { return this.reference(target, look); }
    return pieces.map((piece) => (piece.target === undefined ? this.run(piece.text, look) : new InternalHyperlink({ anchor: this.bookmark(piece.target), children: [this.run(piece.text, { ...look, color: look.color ?? hex(this.#doc.look.accent) })] })));
  }

  /** A link: to a place in the document, or an address. */
  link(url: string, children: readonly PhrasingContent[], look: Look): ParagraphChild {
    const place = this.#doc.references.linked(url);
    const runs = this.linkRuns(children, { ...look, link: true });
    return place === undefined ? new ExternalHyperlink({ link: url, children: runs }) : new InternalHyperlink({ anchor: this.bookmark(place), children: runs });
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
          ...(rowIndex === 0 ? { shading: { type: ShadingType.CLEAR, fill: 'F3F4F6', color: 'auto' } } : this.#run.color === undefined ? {} : { shading: { type: ShadingType.CLEAR, fill: 'FFFFFF', color: 'auto' } }),
          ...(this.#styled ? { margins: { top: 60, bottom: 60, left: 100, right: 100 } } : {}),
          children: [new Paragraph({
            ...(this.#styled ? { style: 'TableText' } : {}),
            ...(side === 'center' ? { alignment: AlignmentType.CENTER } : side === 'right' ? { alignment: AlignmentType.RIGHT } : {}),
            children: cell === undefined ? [] : this.inline(cell.children, rowIndex === 0 ? { strong: true } : {}),
          })],
        });
      }),
    }));
    return new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows, ...(this.#styled ? this.#columnWidths(contentWidths(gridOf(node))) : {}) });
  }

  /** Table columns by their parts of the width. */
  #columnWidths(widths: readonly number[]): Pick<ITableOptions, 'columnWidths' | 'layout'> {
    const total = (this.#widest / PIXELS) * TWIPS;
    return { columnWidths: widths.map((width) => Math.round(width * total)), layout: TableLayoutType.FIXED };
  }

  /** A `:::table`: its caption, its look, column widths, header rows and merged cells. */
  tableBlock(node: ContainerDirective, indent: number): Block[] {
    const spec = tableOf(node);
    if (spec === undefined) { return this.blocks(node.children, indent); }
    const side = this.#set.alignment === AlignmentType.CENTER ? 'center' : this.#set.alignment === AlignmentType.RIGHT ? 'right' : 'left';
    return [...this.caption(this.#figures.get(node), undefined, side, true), this.gridTable(spec), gap(), ...this.blocks(spec.rest, indent)];
  }

  gridTable({ grid, look, widths }: TableSpec): Table {
    const colors = docColors(this.#doc.look);
    const line = (size: number, color: string): IBorderOptions => ({ style: BorderStyle.SINGLE, size, color: hex(color) });
    const none: IBorderOptions = { style: BorderStyle.NONE, size: 0, color: 'auto' };
    // these looks draw only the lines under their rows
    const open = look === 'striped' || look === 'minimal';
    const all = look === 'grid' ? line(8, colors.rule) : line(4, look === undefined ? '#bebebe' : colors.rule);
    const under = (y: number): IBorderOptions => {
      if (y === grid.header - 1) { return look === 'minimal' ? line(10, colors.text) : line(8, colors.rule); }
      return look === 'minimal' ? line(4, colors.rule) : none;
    };
    // text in a dark box's table stays readable: cells without a fill of their own are white
    const plain = this.#run.color === undefined ? undefined : 'FFFFFF';
    const fillOf = (y: number): string | undefined => {
      if (y < grid.header) { return look === 'minimal' ? plain : hex(look === 'accent-header' ? colors.accent : colors.code); }
      return look === 'striped' && (y - grid.header) % 2 === 1 ? hex(colors.stripe) : plain;
    };
    const rows = grid.rows.map((row, y) => new TableRow({
      tableHeader: y < grid.header, cantSplit: true,
      children: row.map((cell) => {
        const header = y < grid.header;
        const side = grid.align[cell.column];
        const fill = fillOf(y);
        return new TableCell({
          ...(fill === undefined ? {} : { shading: { type: ShadingType.CLEAR, fill, color: 'auto' } }), margins: { top: 60, bottom: 60, left: 100, right: 100 },
          ...(cell.columns > 1 ? { columnSpan: cell.columns } : {}), ...(cell.rows > 1 ? { rowSpan: cell.rows, verticalAlign: VerticalAlignTable.CENTER } : {}),
          ...(open ? { borders: { top: none, left: none, right: none, bottom: under(y + cell.rows - 1) } } : {}),
          children: [new Paragraph({
            ...(this.#styled ? { style: 'TableText' } : {}), ...(side === undefined || side === 'left' ? {} : { alignment: ALIGN[side] }), ...(header ? { keepNext: true } : {}),
            children: cell.node === undefined ? [] : this.inline(cell.node.children, header ? { strong: true, ...(look === 'accent-header' ? { color: hex(colors.onAccent) } : {}) } : {}),
          })],
        });
      }),
    }));
    return new Table({
      width: { size: 100, type: WidthType.PERCENTAGE }, rows,
      borders: open ? TableBorders.NONE : { top: all, bottom: all, left: all, right: all, insideHorizontal: all, insideVertical: all },
      ...this.#columnWidths(widths),
    });
  }

  inline(nodes: readonly PhrasingContent[], look: Look): ParagraphChild[] {
    return nodes.flatMap((node) => this.phrase(node, look));
  }

  run(text: string, look: Look, extra: IRunOptions = {}): TextRun {
    return new TextRun({ text, ...this.runLook(look), ...extra });
  }

  /** How a run of text looks. */
  runLook(look: Look): IRunOptions {
    return { ...(look.strong === true ? { bold: true } : {}), ...(look.em === true ? { italics: true } : {}), ...(look.struck === true ? { strike: true } : {}),
      ...(look.color === undefined ? {} : { color: look.color }), ...(look.smallCaps === true ? { smallCaps: true } : {}), ...(look.mark === true ? { highlight: 'yellow' as const } : {}),
      ...(look.scale === undefined ? {} : { size: Math.round((this.#styled ? this.#doc.look.size : 11) * 2 * look.scale) }),
      ...(look.key === true ? { font: MONO, border: { style: BorderStyle.SINGLE, size: 4, color: 'AAAAAA', space: 1 } } : {}),
    };
  }

  phrase(node: PhrasingContent, look: Look): ParagraphChild[] {
    switch (node.type) {
      case 'text': return [this.run(node.value, look, look.link === true ? { style: 'Hyperlink' } : {})];
      case 'emphasis': return this.inline(node.children, { ...look, em: true });
      case 'strong': return this.inline(node.children, { ...look, strong: true });
      case 'delete': return this.inline(node.children, { ...look, struck: true });
      case 'inlineCode': return [this.#styled ? this.run(node.value, look, { style: 'InlineCode', ...(this.#run.color === undefined ? {} : { color: '1F2328' }) }) : this.run(node.value, look, { font: MONO, shading: { type: ShadingType.CLEAR, fill: 'F3F4F6', color: 'auto' }, ...(this.#run.color === undefined ? {} : { color: '1F2328' }) })];
      case 'break': return [new TextRun({ text: '', break: 1 })];
      case 'link': return [this.link(node.url, node.children, look)];
      case 'linkReference': {
        const def = this.#defs.get(node.identifier);
        return def === undefined ? this.inline(node.children, look) : [this.link(def.url, node.children, look)];
      }
      case 'image': return this.inlineImage(node.url, node.alt ?? '', placementOf(node.data?.attributes?.values ?? {}));
      case 'imageReference': return this.inlineImage(this.#defs.get(node.identifier)?.url, node.alt ?? '');
      case 'inlineMath': return [this.math(node.value, false, look)];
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
      case 'textDirective': return this.directive(node, look);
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

  inlineImage(url: string | undefined, alt: string, placement: Placement = {}): ParagraphChild[] {
    const picture = url === undefined ? undefined : this.#assets.images.get(url);
    if (picture === undefined || 'problem' in picture) { return [this.run(`[${alt || 'picture'}]`, { em: true }, { color: '666666' })]; }
    if (placement.width !== undefined || placement.height !== undefined) { return [this.pictureRun(picture, this.sized(picture, placement, 1), alt)]; }
    return [this.imageRun(picture, undefined, alt)];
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

/** The caption style of a document without a look of its own. */
const CAPTION_STYLE: IParagraphStyleOptions = { id: 'Caption', name: 'caption', basedOn: 'Normal', quickFormat: true, run: { size: 19, color: '666666' }, paragraph: { alignment: AlignmentType.CENTER, spacing: { after: 160 } } };

/** The style of a list of sources: each hangs from its first line, as Word's own has it. */
const SOURCES_STYLE: IParagraphStyleOptions = { id: 'Bibliography', name: 'Bibliography', basedOn: 'Normal', quickFormat: true, paragraph: { alignment: AlignmentType.LEFT, indent: { left: 480, hanging: 480 }, spacing: { after: 120 } } };

/** A stretch's text columns, as Word's section has them (`width` is the text's, in points). */
function sectionColumns(columns: Stretch['columns'], width: number): Pick<ISectionPropertiesOptions, 'column'> {
  if (columns === undefined) { return {}; }
  const space = Math.round(columns.gap * TWIPS);
  const { count, widths } = columns;
  const room = width * TWIPS - space * (count - 1);
  return { column: { count, space, ...(widths === undefined ? {} : { equalWidth: false, children: widths.map((part, index) => new Column({ width: Math.round(part * room), ...(index < count - 1 ? { space } : {}) })) }) } };
}

/** Whether a stretch goes on under the one before it, on the same page. */
function goesOn(stretch: Stretch, before: Stretch | undefined): boolean {
  return stretch.continues === true && before !== undefined && before.landscape === stretch.landscape;
}

/** The named styles of a document with a look of its own. */
function namedStyles(look: DocLook, headings: Headings, sources: boolean): IStylesOptions {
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
      { ...CALLOUT_STYLE }, ...(sources ? [SOURCES_STYLE] : []),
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
    out.push(new Paragraph({ alignment: look.titleAlign === 'center' ? AlignmentType.CENTER : AlignmentType.LEFT, children: [new ImageRun({ type: logo.type, data: logo.bytes, transformation: { width: Math.round(width * scale), height: Math.round(height * scale) }, ...named(logo) })] }));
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
  // a title over text in columns stands in a section of its own
  const titled = start.length > 0 && stretches[0]?.columns !== undefined;
  if (titled) {
    sections.push({ properties: { page: page(false), titlePage: first }, ...running(false, first), children: start });
    start = [];
  }
  for (const [index, stretch] of stretches.entries()) {
    const opens = sections.length === 0 && first;
    const under = goesOn(stretch, titled && index === 0 ? { landscape: false, blocks: [] } : stretches[index - 1]);
    sections.push({
      properties: {
        page: page(stretch.landscape), ...(opens ? { titlePage: true } : {}), ...(stretch.columns !== undefined ? sectionColumns(stretch.columns, textWidth(look, stretch.landscape)) : look.columns > 1 ? { column: { count: look.columns, space: 480 } } : {}),
        ...(sections.length === 1 && !look.titlePage && look.columns > 1 && title.length > 0 && !stretch.landscape ? { type: SectionType.CONTINUOUS } : {}), ...(under ? { type: SectionType.CONTINUOUS } : {}),
      },
      ...running(stretch.landscape, opens), children: [...start, ...stretch.blocks],
    });
    start = [];
  }
  return sections;
}

/** A landscape stretch's page in a document without a page setup of its own. */
const LANDSCAPE_PAGE = { page: { size: { orientation: PageOrientation.LANDSCAPE } } };

/** A stretch's section in a document without a page setup of its own: nothing for upright text, as it always was. */
function plainSection(stretch: Stretch, before: Stretch | undefined, title: Paragraph[] = []): ISectionOptions {
  // the widths of A4 with 2.5 cm margins, which such a document has
  const own = { ...(stretch.landscape ? LANDSCAPE_PAGE : {}), ...sectionColumns(stretch.columns, stretch.landscape ? 700 : 451), ...(goesOn(stretch, before) ? { type: SectionType.CONTINUOUS } : {}) };
  return { ...(Object.keys(own).length === 0 ? {} : { properties: own }), children: [...title, ...stretch.blocks] };
}

/** Write a parsed document as a Word file. */
export async function toDocx(tree: Root, front: FrontMatter, title: string, assets: DocxAssets): Promise<Uint8Array> {
  const look = resolveDocLook(front);
  const headings = headingsOf(tree, look);
  const references = new References(tree, front, look, headings);
  const writer = new DocxWriter(tree, assets, { look, headings, front, references });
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
  const all = contents.length === 0 ? stretches : opening?.landscape === false && opening.columns === undefined ? [{ landscape: false, blocks: [...contents, ...opening.blocks] }, ...later] : [{ landscape: false, blocks: contents }, ...stretches];
  const [first] = all;
  const upright: Stretch = { landscape: false, blocks: [] };
  const apart = titleBlock.length > 0 && first !== undefined && (first.landscape || first.columns !== undefined);
  const sections: ISectionOptions[] = look.styled ? lookSections(titleBlock, all, front, look)
    : apart ? [{ children: titleBlock }, ...all.map((stretch, index) => plainSection(stretch, index === 0 ? upright : all[index - 1]))]
      : (all.length === 0 ? [upright] : all).map((stretch, index) => plainSection(stretch, all[index - 1], index === 0 ? titleBlock : []));
  // only a document that cites keeps its sources in the file too
  const bibliography = writer.sources || references.cited.length > 0 ? wordSources(front.references ?? [], front.citations) : undefined;
  const doc = new Document({
    title, ...(bibliography === undefined ? {} : { bibliography }),
    ...(front.author === undefined ? {} : { creator: front.author }),
    styles: look.styled ? namedStyles(look, headings, writer.sources) : { default: { document: { run: { font: front.theme === 'modern' ? 'Inter' : 'Cambria', size: 22 } } }, ...(writer.callouts || writer.captions || writer.sources ? { paragraphStyles: [...(writer.callouts ? [CALLOUT_STYLE] : []), ...(writer.captions ? [CAPTION_STYLE] : []), ...(writer.sources ? [SOURCES_STYLE] : [])] } : {}) },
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
