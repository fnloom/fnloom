/**
 * officeparser's tree → ours. officeparser reads every format we import; its node types stay in this file (and in
 * `pdf-structure.ts`, which puts a PDF's pages right first). What it
 * says once per run or paragraph is gathered here into what a document is made of: its flat list paragraphs into nested
 * lists, repeated run colours into the text's own, a shape's paragraphs into one placed block.
 */
import { textContent } from 'domutils';
import { parseDocument } from 'htmlparser2';
import type { BreakMetadata, OfficeAttachment, OfficeContentNode, OfficeIssue, OfficeParserAST, PageSetup as OfficePage, TextFormatting } from 'officeparser';
import { hexColor } from '../../shared/deck-look.ts';
import type { AdaptedTree, AdapterInput, LineFacts, SlideFacts } from './adapter.ts';
import type { TableShape } from './docx-look.ts';
import { squeezed } from './docx-refs.ts';
import { ImportRefused, megabytes } from './limits.ts';
import { EMU, find, fontHints, nearBlack, nearestFont, num, pageSetup, pickedAccent } from './ooxml.ts';
import { lineKey } from './pptx-slides.ts';
import { pdfFilesIn } from './pdf-assets.ts';
import { structurePdf, type PdfChanges, type PdfStructure } from './pdf-structure.ts';
import { clip, type ReportBuilder } from './report.ts';
import type { Align, Block, Comment, Float, Inline, ListItem, LookHints, Note, PageSetup, PicturePlace, PlacedBlock, RunLook, RunningLine, Slide, Table, TableCell } from './tree.ts';

type NodeOf<Type extends OfficeContentNode['type']> = Extract<OfficeContentNode, { type: Type }>;

/** Read a file with officeparser. */
export async function readWithOfficeParser(input: AdapterInput): Promise<AdaptedTree> {
  const { format, limits } = input;
  const { parseOffice } = await import('officeparser');
  let ast: OfficeParserAST;
  const files = format !== 'pdf' || input.cache === undefined ? undefined : pdfFilesIn(input.cache);
  try {
    ast = await parseOffice(input.bytes, {
      fileType: format, extractAttachments: true, includeRawContent: true, includeBreakNodes: true, ignoreSlideMasters: true,
      // never fetch anything, and never start a process: the limits on this one (`process.ts`) hold a PDF that misbehaves
      allowRemoteAssets: false, ocr: false,
      decompressionLimits: { maxUncompressedBytes: limits.unpackedBytes, maxZipEntries: limits.parts, maxXmlElements: limits.elements, maxTableCells: limits.tableCells },
      ...(format === 'pdf' ? { pdfParserConfig: { separateProcess: false, maxImagePixels: limits.picturePixels, ...(input.pages === undefined ? {} : { pageRange: input.pages }) } } : {}),
      ...(files === undefined ? {} : { pdfCMapUrl: files.maps, pdfDecoderUrl: files.decoders }),
    });
  } catch (error) {
    throw refusal(error, limits.unpackedBytes);
  }
  for (const issue of ast.warnings) { reportIssue(issue, input); }
  if (format !== 'pdf') { return new Reader(ast, input).read(); }
  const pdf = structurePdf(ast.content, [...ast.auxiliary?.headers ?? [], ...ast.auxiliary?.footers ?? []], ast.metadata.pages ?? 0, new Set(ast.warnings.flatMap((issue) => issue.code.startsWith('IMAGE_') && issue.page !== undefined ? [issue.page] : [])));
  if (input.pages !== undefined) { input.report.add('dropped', 'page', { count: (ast.metadata.pages ?? 0) - ast.content.filter((node) => node.type === 'page').length, how: 'not asked for' }); }
  reportChanges(pdf.changed, input.report);
  return new Reader({ ...ast, content: pdf.content }, input, pdf).read();
}

/** Said of every PDF: what its reader can't see, so whether this one has any isn't known. */
const PDF_UNSURE = 'Not brought over from any PDF: highlights and underlines, the colour of single words in a paragraph, and where a box of text stood. If this file has them, compare the document with it.';
/** What a PDF's pages showed that came over in another form, and what no PDF says well enough to know. */
function reportChanges({ links, formulas, floats, merged, headings }: PdfChanges, report: ReportBuilder): void {
  const on = (pages: readonly number[]) => ({ count: pages.length, where: pages.map((page) => `page ${String(page)}`) });
  report.add('dropped', 'link', { how: 'led to another place in the file, now plain text', ...on(links) });
  report.add('dropped', 'heading', { count: headings.length, how: 'held only the printed table of contents', where: headings.map((words) => `"${clip(words, 60)}"`) });
  report.add('approximated', 'math', { how: 'kept as plain text, not as a formula', ...on(formulas) });
  report.add('approximated', 'float', { how: 'put on its own, not beside the text', ...on(floats) });
  report.add('approximated', 'table', { how: 'some rows have fewer cells than others, so cells that were merged may stand apart', ...on(merged) });
  report.add('unsure', 'content', { how: PDF_UNSURE });
}

/** An error of officeparser's as a refusal in plain words. */
function refusal(error: unknown, unpackedBytes: number): ImportRefused {
  const issue: unknown = typeof error === 'object' && error !== null ? Reflect.get(error, 'officeIssue') : undefined;
  const code = String(typeof issue === 'object' && issue !== null ? Reflect.get(issue, 'code') : '');
  if (code.startsWith('PASSWORD_') || code === 'DOCUMENT_DECRYPTION_FAILED') { return new ImportRefused('password', 'This file is protected with a password: save a copy without one and import that.'); }
  if (code === 'ZIP_SIZE_LIMIT_EXCEEDED') { return new ImportRefused('too-big', `This file unpacks to more than ${megabytes(unpackedBytes)}, so it was not read.`); }
  if (/LIMIT_EXCEEDED|DEPTH_EXCEEDED/.test(code)) { return new ImportRefused('too-big', 'This file holds too much markup, so it was not read.'); }
  return new ImportRefused('unreadable', 'This file is damaged, or is not the kind of file its name says.');
}

/** A warning of officeparser's that means something was left out, in the report. */
function reportIssue(issue: OfficeIssue, { report }: AdapterInput): void {
  const code: string = issue.code;
  const where = issue.page === undefined ? undefined : `page ${issue.page}`;
  if (/^IMAGE_|^ATTACHMENT_/.test(code)) { report.add('dropped', 'picture', { how: 'could not be read', where }); }
  if (/LIMIT_EXCEEDED$/.test(code)) { report.add('dropped', 'content', { how: 'the file is very large, so its end was left out', where }); }
  if (code === 'PDF_ASSET_UNAVAILABLE') { report.add('dropped', 'content', { how: 'its fonts or pictures need a file of the PDF reader that is not here', where }); }
  if (code === 'PDF_TEXT_ENCODING_SUSPECT' || code === 'PDF_FONT_UNMAPPED') { report.add('approximated', 'page', { how: 'a font there doesn\'t say which letters it shows, so some words may read wrong', where }); }
  if (code === 'PAGE_LOAD_FAILED') { report.add('dropped', 'page', { how: 'could not be read', where }); }
  if (code === 'ALT_CHUNK_NOT_READ' || code === 'CONTENT_PART_NOT_READ') { report.add('dropped', 'content', { how: 'a file embedded in it could not be read', where }); }
}

/** Reads one tree. */
class Reader {
  readonly #ast: OfficeParserAST;
  readonly #input: AdapterInput;
  /** How often each merge field was met. */
  readonly #met = new Map<string, number>();
  readonly #files: ReadonlyMap<string, OfficeAttachment>;
  readonly #notes = new Map<string, Note>();
  readonly #comments = new Map<string, Comment>();
  /** The colour most of the text has: the text's own, not a run's. */
  readonly #textColour: string | undefined;
  /** Whether the text itself is in a mono font, so mono says nothing about a run. */
  readonly #monoText: boolean;
  /** The shape the file itself gives each table; none when its tables don't line up with the tree's. */
  readonly #shapes: ReadonlyMap<OfficeContentNode, TableShape>;
  /** Each equation as the file's own markup says it; none when they don't line up with the tree's. */
  readonly #maths: ReadonlyMap<OfficeContentNode, string>;
  /** What a PDF's pages say, worked out from where its lines stand. */
  readonly #pdf: PdfStructure | undefined;
  #where: string | undefined;
  #toc = false;
  /** A deck's small print and whether it numbers its slides, as its slides show them. */
  #footer: string | undefined;
  #numbered = false;

  constructor(ast: OfficeParserAST, input: AdapterInput, pdf?: PdfStructure) {
    this.#ast = ast;
    this.#pdf = pdf;
    this.#toc = pdf?.toc === true;
    this.#input = input;
    this.#files = new Map(ast.attachments.map((file) => [file.name, file]));
    const runs = survey(ast.content);
    this.#textColour = runs.colour;
    this.#monoText = runs.font !== undefined && nearestFont(runs.font) === 'mono';
    const shapes = input.facts.tables ?? [];
    this.#shapes = new Map(shapes.length === runs.tables.length ? runs.tables.flatMap((table, i) => { const shape = shapes[i]; return shape === undefined ? [] : [[table, shape]]; }) : []);
    const equations = (input.facts.equations ?? []).filter((tex) => tex !== '');
    const digits = (tex: string | undefined) => tex?.replace(/\D/g, '');
    this.#maths = new Map(equations.length === runs.maths.length ? runs.maths.flatMap((node, i) => { const tex = equations[i]; return tex === undefined || digits(tex) !== digits(node.text) ? [] : [[node, tex]]; }) : []);
  }

  read(): AdaptedTree {
    const { metadata, type, content } = this.#ast;
    const deck = type === 'pptx' || type === 'odp';
    const read = deck ? { kind: 'deck' as const, slides: this.#slides(content) } : { kind: 'document' as const, blocks: this.#blocks(content) };
    if (read.kind === 'document') { this.#count(read.blocks); }
    for (const note of this.#notes.values()) { this.#input.report.add('kept', 'footnote'); this.#count(note.blocks); }
    return {
      ...(metadata.title === undefined || metadata.title === '' ? {} : { title: metadata.title }), ...(metadata.author === undefined || metadata.author === '' ? {} : { author: metadata.author }),
      ...(metadata.language === undefined ? {} : { language: metadata.language }),
      content: read, notes: [...this.#notes.values()], comments: [...this.#comments.values()], look: this.#look(deck),
      ...(type !== 'pdf' || metadata.pages === undefined ? {} : { pages: metadata.pages }), ...(this.#pdf === undefined || this.#ast.metadata.nativeProperties?.['tagged'] === true ? {} : { guessed: true as const }),
    };
  }

  /** The look the tree itself says: the page, the running lines (a look reader's own win over these). */
  #look(deck: boolean): LookHints {
    const setup = this.#ast.metadata.pageSetup;
    if (deck) {
      return {
        ...(setup?.width === undefined || setup.height === undefined ? {} : { slide: { width: setup.width, height: setup.height } }), ...drawnLook(this.#ast.content),
        ...(this.#footer === undefined ? {} : { footer: { left: this.#footer } }), ...(this.#numbered ? { slideNumbers: true } : {}),
      };
    }
    const page = setup === undefined ? undefined : pageOf(this.#pdf?.margins === undefined ? setup : { ...setup, margin: this.#pdf.margins });
    if (this.#pdf !== undefined) { return this.#pdfLook(this.#pdf, page); }
    const header = this.#running(this.#ast.auxiliary?.headers);
    const footer = this.#running(this.#ast.auxiliary?.footers);
    return {
      ...(page === undefined ? {} : { page }), ...(header === undefined ? {} : { header }), ...(footer === undefined ? {} : { footer }),
      ...(setup?.differentFirstPage === true ? { differentFirstPage: true } : {}), ...(this.#toc ? { toc: true } : {}),
      ...(this.#textColour === undefined || nearBlack(this.#textColour) ? {} : { text: this.#textColour }),
    };
  }

  /** A PDF's look: its page and running lines, and the size, fonts and heading colour its words have. */
  #pdfLook(pdf: PdfStructure, page: PageSetup | undefined): LookHints {
    const name = (font: string | undefined) => font?.replace(/^[A-Z]{6}\+/, '').replace(/[-,](?:Bold|Italic|Light|Regular|Medium|Semibold|MT|PS).*$/i, '');
    const accent = pickedAccent(pdf.headingColour);
    return {
      ...(page === undefined ? {} : { page }), ...(pdf.header === undefined ? {} : { header: pdf.header }), ...(pdf.footer === undefined ? {} : { footer: pdf.footer }),
      ...(pdf.bareFirstPage ? { differentFirstPage: true } : {}), ...(pdf.toc ? { toc: true } : {}), ...(accent === undefined ? {} : { accent }),
      ...fontHints(name(pdf.font), name(pdf.headingFont)), ...(pdf.size === undefined ? {} : { size: pdf.size }),
    };
  }

  /** A page: its blocks, or a scan. */
  #page(node: NodeOf<'page'>): Block[] {
    const page = node.metadata?.pageNumber ?? 0;
    this.#where = `page ${page}`;
    if (this.#pdf?.scanned.includes(page) !== true) { return this.#blocks(node.children ?? []); }
    const pictures = [...imagesIn(node)].flatMap((image) => this.#picture(image)?.picture ?? []);
    return [{ kind: 'scan', page, pictures: [...new Set(pictures)] }];
  }

  /** The first header (or footer) most pages show, as one line. */
  #running(nodes: readonly OfficeContentNode[] | undefined): RunningLine | undefined {
    for (const node of nodes ?? []) {
      if ((node.type !== 'header' && node.type !== 'footer') || node.metadata?.hidden === true || (node.metadata?.type ?? 'default') !== 'default') { continue; }
      const line: { left?: string; center?: string; right?: string } = {};
      for (const one of node.children ?? []) {
        const said = clip(fieldsOf(one), 300);
        const align = one.type === 'paragraph' ? one.metadata?.alignment : undefined;
        const side = align === 'center' || align === 'right' ? align : 'left';
        if (said !== '') { line[side] = line[side] === undefined ? said : `${line[side]} · ${said}`; }
      }
      if (Object.keys(line).length > 0) { return line; }
    }
    return undefined;
  }

  #slides(nodes: readonly OfficeContentNode[]): Slide[] {
    const size = this.#ast.metadata.pageSetup;
    const { slides } = this.#input.facts;
    return nodes.flatMap((node): Slide[] => {
      if (node.type !== 'slide') { return []; }
      const number = node.metadata?.slideNumber ?? 0;
      this.#where = `slide ${number}`;
      this.#remarks(node, undefined);
      const notes = (node.notes ?? []).flatMap((note) => this.#blocks(note.children ?? [])).filter((block) => !isPageNumber(block));
      const facts = slides?.[number - 1];
      const lines = new Map([...facts?.lines ?? []].map(([key, all]) => [key, [...all]]));
      const [places, tables] = [[...facts?.pictures ?? []], [...facts?.tables ?? []]];
      const blocks = byShape(node.children ?? []).flatMap((nodes): PlacedBlock[] => {
        const said = nodes.map((one) => one.type === 'table' ? undefined : lines.get(lineKey(textOf(one)))?.shift());
        const place = said.find((one) => one?.place !== undefined)?.place;
        if (place === 'footer') { this.#footer ??= clip(nodes.map(textOf).join(' '), 300); }
        if (place === 'number') { this.#numbered = true; }
        if (place === 'footer' || place === 'number' || place === 'date') { return []; }
        const shape = nodes.map((one, index) => marked(one, said[index]));
        const bounds = shape[0]?.bounds ?? (shape.length === 1 && shape[0] !== undefined && has(shape[0], 'image') ? places.shift() : undefined);
        const box = bounds === undefined || size?.width === undefined || size.height === undefined ? undefined
          : { x: bounds.x / size.width, y: bounds.y / size.height, width: bounds.width / size.width, height: bounds.height / size.height };
        const placed = this.#blocks(shape).map((block) => block.kind === 'table' ? styledTable(block, tables.shift()) : block);
        this.#count(placed);
        const type = typeOf(shape);
        return placed.flatMap((block) => { if (isPageNumber(block)) { this.#numbered = true; return []; } return [{ block, ...(box === undefined ? {} : { box }), ...(place === undefined ? {} : { place }), ...type }]; });
      });
      this.#input.report.add('kept', 'slide');
      if (notes.length > 0) { this.#input.report.add('kept', 'speaker-notes'); }
      const background = hexColor(node.metadata?.background);
      return [{ number, ...(node.metadata?.hidden === true ? { hidden: true } : {}), ...(background === undefined ? {} : { background }), ...(facts?.kind === undefined ? {} : { kind: facts.kind }), blocks, notes }];
    });
  }

  /** Block nodes as blocks. */
  #blocks(nodes: readonly OfficeContentNode[]): Block[] {
    const blocks: Block[] = [];
    let list: Array<NodeOf<'list'>> = [];
    const endList = () => { if (list.length > 0) { blocks.push(...this.#lists(list)); list = []; } };
    for (const node of nodes) {
      // numbered by nothing: a paragraph or heading taken out of its style's numbers
      const unlisted = node.type === 'list' && node.metadata?.listId === '0' && this.#input.format === 'docx' ? this.#unlisted(node) : undefined;
      if (unlisted !== undefined) { endList(); blocks.push(...unlisted); continue; }
      if (node.type === 'list') { list.push(node); continue; }
      endList();
      for (const block of this.#block(node)) {
        const last = blocks.at(-1);
        // a program's lines each a paragraph are one listing
        if (block.kind === 'code' && last?.kind === 'code' && block.language === undefined && last.language === undefined && node.type === 'paragraph') { blocks[blocks.length - 1] = { kind: 'code', text: `${last.text}\n${block.text}` }; continue; }
        blocks.push(block);
      }
    }
    endList();
    return blocks;
  }

  /** What Word says is in list 0, which is none. */
  #unlisted(node: NodeOf<'list'>): Block[] {
    const { metadata } = node;
    const level = /^heading([1-6])$/.exec(this.#style(metadata?.style))?.[1];
    return this.#inParagraph(node.children ?? [], (inlines) => level === undefined
      ? [{ kind: 'paragraph', inlines, ...alignment(metadata?.alignment) }]
      : [{ kind: 'heading', level: Number(level), inlines: inlines.map((one) => one.kind === 'text' ? plainRun(one) : one), ...alignment(metadata?.alignment), ...anchors(metadata?.anchorIds), unnumbered: true }], node);
  }

  /** One block node (a list is gathered with the ones after it before it gets here). */
  #block(node: OfficeContentNode): Block[] {
    switch (node.type) {
      case 'heading': return this.#heading(node);
      case 'paragraph': return this.#paragraph(node);
      case 'table': return this.#table(node);
      case 'break': return this.#break(node.metadata);
      case 'chart': return this.#chart(node);
      case 'code': return node.metadata?.math === undefined ? [{ kind: 'code', text: node.text ?? '', ...(node.metadata?.language === undefined ? {} : { language: node.metadata.language }) }] : [{ kind: 'math', tex: this.#maths.get(node) ?? node.text ?? '' }];
      case 'admonition': return [{ kind: 'callout', tone: node.metadata?.admonitionType ?? 'note', ...(node.metadata?.title === undefined ? {} : { title: node.metadata.title }), blocks: this.#blocks(node.children ?? []) }];
      case 'drawing': return this.#drawing(node);
      case 'page': return this.#page(node);
      case 'text': case 'image': return this.#inParagraph([node], (inlines) => [{ kind: 'paragraph', inlines }]);
      case 'embed': return node.metadata?.url === undefined ? [] : [{ kind: 'paragraph', inlines: [{ kind: 'text', text: node.metadata.label ?? node.metadata.url, link: node.metadata.url }] }];
      // a definition's term in bold, then what it means; a disclosure as it reads when open
      case 'definitionTerm': case 'summary': return this.#blocks(inlineChildren(node)).map((block) => block.kind === 'paragraph' ? { ...block, inlines: block.inlines.map((one) => one.kind === 'text' ? { ...one, look: { ...one.look, bold: true as const } } : one) } : block);
      case 'definitionList': case 'definitionDescription': case 'disclosure': case 'slide': case 'sheet': return this.#blocks(inlineChildren(node));
      // a list, row or cell out of its place, and what is read elsewhere
      case 'list': return this.#lists([node]);
      case 'row': case 'cell': return this.#blocks(node.children ?? []);
      case 'note': case 'comment': case 'header': case 'footer': case 'slideMaster': return [];
    }
  }

  #heading(node: NodeOf<'heading'>): Block[] {
    const { metadata } = node;
    const style = this.#style(metadata?.style);
    return this.#inParagraph(node.children ?? [node], (inlines) => {
      const words = clip(textOf(node), 60);
      if (words !== '' && !this.#inSlide()) { this.#where = `under "${words}"`; }
      return [{
        kind: 'heading', level: Math.min(6, Math.max(1, metadata?.level ?? 1)), ...(style === 'title' || style === 'subtitle' ? { role: style } : {}),
        // a heading's own boldness and colour are its style's
        inlines: inlines.map((one) => one.kind === 'text' ? plainRun(one) : one), ...alignment(metadata?.alignment), ...anchors(metadata?.anchorIds),
      }];
    }, node);
  }

  #inSlide(): boolean {
    return this.#ast.type === 'pptx' || this.#ast.type === 'odp';
  }

  /** A paragraph's named style, in one spelling. */
  #style(name: string | undefined): string {
    return (this.#input.facts.styles?.get(name ?? '') ?? name ?? '').toLowerCase().replace(/_20_|\s/g, '');
  }

  #paragraph(node: NodeOf<'paragraph'>): Block[] {
    const { metadata } = node;
    const style = this.#style(metadata?.style);
    // the lines of a table of contents: we make our own
    if (/^(toc|contents)(\d|heading)/.test(style)) { this.#toc = true; return []; }
    return this.#inParagraph(node.children ?? [], (inlines) => {
      if (style === 'title' || style === 'subtitle') { return [{ kind: 'heading', level: style === 'title' ? 1 : 2, role: style, inlines: inlines.map((one) => one.kind === 'text' ? plainRun(one) : one), ...alignment(metadata?.alignment) }]; }
      if (inlines.length > 0 && inlines.every((one) => one.kind === 'break' || (one.kind === 'text' && (one.look?.code === true || one.text.trim() === '')))) {
        return [{ kind: 'code', text: inlines.map((one) => one.kind === 'text' ? one.text : '\n').join('') }];
      }
      const role = style.includes('quote') || metadata?.quoteId !== undefined ? 'quote' as const : style === 'caption' ? 'caption' as const : style === 'bibliography' ? 'source' as const : undefined;
      return [{ kind: 'paragraph', inlines, ...alignment(metadata?.alignment), ...(role === undefined ? {} : { role }), ...anchors(metadata?.anchorIds) }];
    }, node);
  }

  /** A paragraph's children: what can stand in a line goes through `make`, and what can't (a chart, a box, a page break) splits it. */
  #inParagraph(children: readonly OfficeContentNode[], make: (inlines: Inline[]) => Block[], node?: OfficeContentNode): Block[] {
    const blocks: Block[] = [];
    let inlines: Inline[] = [];
    const end = () => {
      const line = this.#led(trimmed(inlines));
      if (line.length > 0) { blocks.push(...make(line)); }
      inlines = [];
    };
    for (const child of children) {
      const inline = this.#inline(child);
      if (inline !== undefined) { inlines.push(...inline); continue; }
      end();
      blocks.push(...this.#block(child));
    }
    if (node !== undefined) { inlines.push(...this.#remarks(node, textOf(node))); }
    end();
    return blocks;
  }

  /** A line with the words its fields show leading where those do. */
  #led(line: Inline[]): Inline[] {
    const { fields } = this.#input.facts;
    if (fields === undefined || fields.size === 0) { return line; }
    const links = fields.get(squeezed(line.map((one) => (one.kind === 'text' ? one.text : '')).join('')));
    if (links === undefined) { return line; }
    let at = 0;
    return line.flatMap((one): Inline[] => {
      if (one.kind !== 'text') { return [one]; }
      // cut where a field starts or ends, counting what isn't space
      const pieces: Array<{ text: string; link: string | undefined }> = [];
      for (const char of one.text) {
        const blank = squeezed(char) === '';
        const last = pieces.at(-1);
        const link = links.find(({ from, to }) => (blank ? at > from : at >= from) && at < to)?.link;
        if (last !== undefined && (last.link === link)) { last.text += char; } else { pieces.push({ text: char, link }); }
        if (!blank) { at += char.length; }
      }
      return pieces.map(({ text, link }) => ({ ...one, text, ...(link === undefined ? {} : { link }) }));
    });
  }

  /** A node as inlines, or undefined when it is a block. */
  #inline(node: OfficeContentNode): Inline[] | undefined {
    if (node.type === 'text') { return node.metadata?.placeholder === true ? [] : [...this.#text(node), ...this.#remarks(node, node.text)]; }
    if (node.type === 'image') { const picture = this.#picture(node); return [...(picture === undefined ? [] : [picture]), ...this.#remarks(node, undefined)]; }
    if (node.type === 'code') { return node.metadata?.math === undefined ? [{ kind: 'text', text: node.text ?? '', look: { code: true } }] : [{ kind: 'math', tex: this.#maths.get(node) ?? node.text ?? '' }]; }
    if (node.type === 'break') {
      const kind = node.metadata?.breakType ?? 'textWrapping';
      return kind === 'textWrapping' || kind === 'carriageReturn' ? [{ kind: 'break' }] : kind === 'lastRenderedPage' || kind === 'column' ? [] : undefined;
    }
    return undefined;
  }

  /** A run of text: its look, its link, and the fields in it. */
  #text(node: NodeOf<'text'>): Inline[] {
    const { metadata } = node;
    if (metadata?.field !== undefined) { return [{ kind: 'field', field: metadata.field }]; }
    const text = node.text ?? '';
    if (text === '') { return []; }
    const link = metadata?.link === undefined || metadata.link === '' ? undefined : metadata.link;
    const look = this.#runLook(node.formatting, link !== undefined);
    const run = (value: string): Inline => ({ kind: 'text', text: value, ...(Object.keys(look).length === 0 ? {} : { look }), ...(link === undefined ? {} : { link }) });
    const { mergeFields } = this.#input.facts;
    if (mergeFields === undefined || mergeFields.size === 0) { return [run(text)]; }
    // a merge field reads as «Name»; so may a quotation, so only the names the file has
    return text.split(/(«[^«»]+»)/).filter((piece) => piece !== '').map((piece) => {
      const name = /^«\s*(.+?)\s*»$/.exec(piece)?.[1];
      const formats = name === undefined ? undefined : mergeFields.get(name);
      if (name === undefined || formats === undefined) { return run(piece); }
      const at = this.#met.get(name) ?? 0;
      this.#met.set(name, at + 1);
      const format = formats[at] ?? formats[0];
      return { kind: 'field', field: 'merge', name, ...(format === undefined ? {} : { format }), ...(Object.keys(look).length === 0 ? {} : { look }) };
    });
  }

  #runLook(format: TextFormatting | undefined, linked: boolean): RunLook {
    if (format === undefined) { return {}; }
    const colour = hexColor(format.color);
    const behind = hexColor(format.backgroundColor);
    return {
      ...(format.bold === true ? { bold: true } : {}), ...(format.italic === true ? { italic: true } : {}), ...(format.underline === true && !linked ? { underline: true } : {}),
      ...(format.strikethrough === true ? { strike: true } : {}), ...(format.subscript === true ? { sub: true } : {}), ...(format.superscript === true ? { sup: true } : {}),
      ...(format.font !== undefined && !this.#monoText && nearestFont(format.font) === 'mono' ? { code: true } : {}),
      ...(colour === undefined || linked || nearBlack(colour) || colour === this.#textColour ? {} : { color: colour }), ...(behind === undefined || behind === '#ffffff' ? {} : { highlight: behind }),
    };
  }

  /** The notes and comments on a node, kept, as the inlines that point at them. */
  #remarks(node: OfficeContentNode, on: string | undefined): Inline[] {
    const inlines: Inline[] = [];
    for (const note of node.type === 'slide' ? [] : node.notes ?? []) {
      if (note.type !== 'note') { continue; }
      const kind = note.metadata?.noteType ?? 'footnote';
      const id = `${kind}-${note.metadata?.noteId ?? String(this.#notes.size + 1)}`;
      if (!this.#notes.has(id)) { this.#notes.set(id, { id, kind, blocks: this.#blocks(note.children ?? []) }); }
      inlines.push({ kind: 'note', note: id });
    }
    for (const comment of node.comments ?? []) {
      if (comment.type !== 'comment' || comment.metadata?.sourceSyntax === 'html') { continue; }
      const { metadata } = comment;
      const id = metadata?.commentId ?? String(this.#comments.size + 1);
      if (this.#comments.has(id)) { continue; }
      const words = (this.#input.facts.commented?.get(id) ?? on ?? '').trim();
      this.#comments.set(id, {
        id, text: textOf(comment), ...(metadata?.author === undefined || metadata.author === '' ? {} : { author: metadata.author }), ...(metadata?.date === undefined ? {} : { at: metadata.date }),
        ...(words === '' ? {} : { on: words }), ...(this.#where === undefined ? {} : { where: this.#where }),
      });
      inlines.push({ kind: 'comment', comment: id });
    }
    return inlines;
  }

  #picture(node: NodeOf<'image'>): PicturePlace | undefined {
    const { metadata } = node;
    const file = metadata === undefined ? undefined : this.#files.get(metadata.attachmentName);
    if (file === undefined || file.data === '') {
      this.#input.report.add('dropped', 'picture', { how: metadata?.url === undefined ? 'could not be read' : 'linked from the web, not in the file', where: this.#where });
      return undefined;
    }
    const picture = this.#input.pictures.add(Buffer.from(file.data, 'base64'), this.#where);
    if (picture === undefined) { return undefined; }
    const drawn = drawingOf(node.rawContent);
    const width = drawn.width ?? node.bounds?.width ?? points(metadata?.width);
    const height = drawn.height ?? node.bounds?.height;
    const float = drawn.float ?? (metadata?.align === 'left' || metadata?.align === 'right' ? metadata.align : undefined);
    const alt = metadata?.altText ?? file.altText;
    return {
      kind: 'picture', picture, ...(alt === undefined || alt === '' ? {} : { alt }), ...(metadata?.caption === undefined ? {} : { caption: metadata.caption }), ...(metadata?.link === undefined ? {} : { link: metadata.link }),
      ...(width === undefined ? {} : { width }), ...(height === undefined ? {} : { height }), ...(float === undefined ? {} : { float }),
    };
  }

  #break(metadata: BreakMetadata | undefined): Block[] {
    if (metadata?.breakType === 'thematic') { return [{ kind: 'rule' }]; }
    if (metadata?.breakType !== 'page') { return []; }
    const page = metadata.section === undefined || metadata.pageSetup === undefined ? undefined : pageOf(metadata.pageSetup);
    return [page === undefined ? { kind: 'page-break' } : { kind: 'section', page }];
  }

  #chart(node: NodeOf<'chart'>): Block[] {
    const data = node.metadata === undefined ? undefined : this.#files.get(node.metadata.attachmentName)?.chartData;
    if (data === undefined || data.dataSets.length === 0) { this.#input.report.add('dropped', 'chart', { how: 'its numbers are not in the file', where: this.#where }); return []; }
    const type = data.dataSets[0]?.chartType;
    const part = this.#input.facts.charts?.get(node.metadata?.attachmentName ?? '');
    if (!this.#inSlide()) { this.#input.report.add('approximated', 'chart', { how: 'kept as its numbers', where: this.#where }); }
    if (part?.type !== undefined && part.how !== undefined) { this.#input.report.add('approximated', 'chart', { how: part.how, where: this.#where }); }
    const title = part?.title ?? data.title;
    const draw = part?.type === undefined ? {} : { draw: { type: part.type, ...part.style } };
    const [first] = part?.series ?? [];
    // the part's own series are in the order ours draws them
    if (part !== undefined && first !== undefined && part.series.every((set) => set.values.length > 0)) {
      return [{ kind: 'chart', ...(type === undefined ? {} : { type }), ...(title === undefined ? {} : { title }), ...draw, labels: first.labels, series: part.series.map((set) => ({ ...(set.name === undefined ? {} : { name: set.name }), values: set.values })) }];
    }
    return [{
      kind: 'chart', ...(type === undefined ? {} : { type }), ...(title === undefined ? {} : { title }), ...draw, labels: data.labels,
      series: data.dataSets.map((set) => ({ ...(set.name === undefined ? {} : { name: set.name }), values: valuesOf(set, data.labels.length) })),
    }];
  }

  /** A box of text beside the text; a shape of a slide with no blocks of its own is only decoration. */
  #drawing(node: NodeOf<'drawing'>): Block[] {
    const blocks = this.#blocks(node.children ?? []);
    if (blocks.length === 0) { return []; }
    this.#input.report.add('kept', 'text-box', { where: this.#where });
    const place = node.metadata?.float;
    const float: Float | undefined = place?.wrap !== 'beside' ? undefined : place.align === 'right' || (place.align === undefined && (place.x ?? 0) > 200) ? 'right' : 'left';
    return [{ kind: 'box', blocks, ...(float === undefined ? {} : { float }), ...(place === undefined ? {} : { width: place.width }) }];
  }

  /** List paragraphs in a row as lists, nested by their levels. */
  #lists(nodes: ReadonlyArray<NodeOf<'list'>>): Block[] {
    const lists: Block[] = [];
    let i = 0;
    while (i < nodes.length) {
      const first = nodes[i];
      const { indentation = 0, listType, listId, itemIndex = 0 } = first?.metadata ?? {};
      const items: Array<ListItem & { blocks: Block[] }> = [];
      while (i < nodes.length) {
        const node = nodes[i];
        const metadata = node?.metadata;
        const level = metadata?.indentation ?? 0;
        if (node === undefined || level < indentation) { break; }
        if (level > indentation) {
          const from = i;
          while (i < nodes.length && (nodes[i]?.metadata?.indentation ?? 0) > indentation) { i += 1; }
          const inner = this.#lists(nodes.slice(from, i));
          items.at(-1)?.blocks.push(...inner);
          continue;
        }
        if (items.length > 0 && (metadata?.listType !== listType || metadata?.listId !== listId)) { break; }
        items.push({ blocks: this.#item(node), ...(metadata?.isTask === true ? { checked: metadata.checked === true } : {}) });
        i += 1;
      }
      const ordered = listType === 'ordered';
      lists.push({ kind: 'list', ordered, ...(ordered && itemIndex > 0 ? { start: itemIndex + 1 } : {}), items });
    }
    return lists;
  }

  /** A list item's own blocks: a line of runs, or paragraphs. */
  #item(node: NodeOf<'list'>): Block[] {
    const lines = (node.children ?? []).some((child) => child.type === 'paragraph' || child.type === 'list');
    if (lines) { return this.#blocks(node.children ?? []); }
    return this.#inParagraph(node.children ?? [], (inlines) => [{ kind: 'paragraph', inlines }], node);
  }

  #table(node: NodeOf<'table'>): Block[] {
    const shape = this.#shapes.get(node);
    const rows = (node.children ?? []).filter((row): row is NodeOf<'row'> => row.type === 'row');
    const cells = rows.map((row) => (row.children ?? []).filter((cell): cell is NodeOf<'cell'> => cell.type === 'cell'));
    const read = cells.map((row) => row.map((cell) => this.#cell(cell)));
    const columns = Math.max(0, ...read.map((row) => row.reduce((sum, cell) => sum + (cell.colSpan ?? 1), 0)), ...cells.flat().map((cell) => (cell.metadata?.col ?? 0) + (cell.metadata?.colSpan ?? 1)));
    if (columns === 0) { return []; }
    const plain = cells.findIndex((row) => row.some((cell) => cell.metadata?.style !== 'header'));
    const fits = shape?.rows === rows.length && shape.columns === columns;
    const header = Math.max(plain < 0 ? rows.length : plain, fits ? shape.header : 0);
    return [{
      kind: 'table', header, columns, ...(fits && shape.widths !== undefined ? { widths: shape.widths } : {}), rows: read,
      ...(node.metadata?.align === undefined ? {} : { align: node.metadata.align }),
    }];
  }

  #cell(node: NodeOf<'cell'>): TableCell {
    const { metadata } = node;
    const blocks = this.#blocks(inlineChildren(node));
    const aligns = new Set(blocks.map((block) => block.kind === 'paragraph' || block.kind === 'heading' ? block.align : undefined));
    const [shared] = aligns.size === 1 ? aligns : [];
    const align = shared ?? metadata?.align;
    const fill = hexColor(metadata?.backgroundColor);
    return {
      // said once for the cell, not again on each paragraph
      blocks: shared === undefined ? blocks : blocks.map((block) => { if (block.kind !== 'paragraph') { return block; } const { align: _said, ...rest } = block; return rest; }),
      ...(metadata?.colSpan === undefined || metadata.colSpan < 2 ? {} : { colSpan: metadata.colSpan }), ...(metadata?.rowSpan === undefined || metadata.rowSpan < 2 ? {} : { rowSpan: metadata.rowSpan }),
      ...(align === undefined || align === 'left' ? {} : { align }), ...(fill === undefined || fill === '#ffffff' ? {} : { fill }),
    };
  }

  /** Count what blocks hold as kept. */
  #count(blocks: readonly Block[]): void {
    const { report } = this.#input;
    const inlines = (line: readonly Inline[]) => {
      for (const one of line) {
        if (one.kind === 'picture') { report.add('kept', 'picture'); if (one.float !== undefined) { report.add('kept', 'float'); } }
        if (one.kind === 'math') { report.add('kept', 'math'); }
        if (one.kind === 'field' && one.field === 'merge') { report.add('kept', 'merge-field'); }
      }
    };
    for (const block of blocks) {
      switch (block.kind) {
        case 'heading': report.add('kept', 'heading'); inlines(block.inlines); break;
        case 'paragraph': inlines(block.inlines); break;
        case 'list': report.add('kept', 'list'); for (const item of block.items) { this.#count(item.blocks.filter((one) => one.kind !== 'list')); } break;
        case 'table': report.add('kept', 'table'); for (const cell of block.rows.flat()) { this.#count(cell.blocks); } break;
        case 'math': report.add('kept', 'math'); break;
        case 'section': report.add('kept', 'section'); break;
        case 'box': case 'callout': this.#count(block.blocks); break;
        case 'chart': case 'code': case 'rule': case 'page-break': case 'scan': break;
      }
    }
  }
}

/** The colour and font most of the text has, and the tables in the order they start. */
function survey(content: readonly OfficeContentNode[]): { colour: string | undefined; font: string | undefined; tables: OfficeContentNode[]; maths: OfficeContentNode[] } {
  const colours = new Map<string | undefined, number>();
  const fonts = new Map<string | undefined, number>();
  const tables: OfficeContentNode[] = [];
  const maths: OfficeContentNode[] = [];
  const stack = content.toReversed();
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (node.type === 'table') { tables.push(node); }
    if (node.type === 'code' && node.metadata?.math !== undefined) { maths.push(node); }
    if (node.type === 'text') {
      const size = node.text?.length ?? 0;
      const colour = hexColor(node.formatting?.color);
      colours.set(colour, (colours.get(colour) ?? 0) + size);
      fonts.set(node.formatting?.font, (fonts.get(node.formatting?.font) ?? 0) + size);
    }
    for (const child of node.children?.toReversed() ?? []) { stack.push(child); }
  }
  const most = (counts: Map<string | undefined, number>) => [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  return { colour: most(colours), font: most(fonts), tables, maths };
}

/** A node's children, or the node's own text as one when it has none. */
function inlineChildren(node: OfficeContentNode): OfficeContentNode[] {
  if (node.children !== undefined && node.children.length > 0) { return node.children; }
  return node.text === undefined || node.text === '' ? [] : [{ type: 'text', text: node.text, ...(node.formatting === undefined ? {} : { formatting: node.formatting }) }];
}

/** A slide's table with what its markup says of its look. */
function styledTable(table: Table, facts: NonNullable<SlideFacts['tables']>[number] | undefined): Table {
  if (facts === undefined) { return table; }
  return {
    ...table, ...(facts.look === undefined ? {} : { look: facts.look }),
    // the parser leaves out the cells a merge covers, which the markup keeps: rows with any are left as they are
    rows: table.rows.map((row, y) => { const aligns = facts.aligns[y]; return aligns?.length !== row.length ? row : row.map((cell, x) => { const align = aligns[x]; return align === undefined || align === 'left' || cell.align !== undefined ? cell : { ...cell, align }; }); }),
  };
}

/** A slide's nodes by the shape they are in: the paragraphs of one shape share its box. */
function byShape(nodes: readonly OfficeContentNode[]): OfficeContentNode[][] {
  const shapes: OfficeContentNode[][] = [];
  let last: string | undefined;
  for (const node of nodes) {
    const key = node.bounds === undefined ? undefined : [node.bounds.x, node.bounds.y, node.bounds.width, node.bounds.height].join(' ');
    if (key !== undefined && key === last) { shapes.at(-1)?.push(node); } else { shapes.push([node]); }
    last = key;
  }
  return shapes;
}

/** A slide's paragraph as the item of a list its markup makes it, or as the plain one. */
function marked(node: OfficeContentNode, line: LineFacts | undefined): OfficeContentNode {
  if (line?.level === undefined || (node.type !== 'paragraph' && node.type !== 'list')) { return node; }
  const { list, level, start } = line;
  const shared = { ...(node.text === undefined ? {} : { text: node.text }), ...(node.children === undefined ? {} : { children: node.children }), ...(node.bounds === undefined ? {} : { bounds: node.bounds }), ...(node.comments === undefined ? {} : { comments: node.comments }) };
  if (list === undefined) { return node.type === 'list' ? { ...shared, type: 'paragraph' } : node; }
  return { ...shared, type: 'list', metadata: { listType: list === 'number' ? 'ordered' : 'unordered', indentation: level, alignment: 'left', listId: 'slide', itemIndex: (start ?? 1) - 1 } };
}

/** A paragraph that only shows the slide's number. */
function isPageNumber(block: Block): boolean {
  return block.kind === 'paragraph' && block.inlines.length > 0 && block.inlines.every((one) => one.kind === 'field' && one.field !== 'merge');
}

/** The runs of text under nodes. */
function* runsIn(nodes: readonly OfficeContentNode[]): Generator<{ text: string; format: TextFormatting }> {
  for (const node of nodes) {
    if (node.type === 'text' && node.formatting !== undefined && (node.text ?? '').trim() !== '') { yield { text: node.text ?? '', format: node.formatting }; }
    yield* runsIn(node.children ?? []);
  }
}

/** Adds up how often each value is there and gives the most frequent. */
function most(values: Iterable<readonly [string | undefined, number]>): string | undefined {
  const counts = new Map<string, number>();
  for (const [value, weight] of values) { if (value !== undefined) { counts.set(value, (counts.get(value) ?? 0) + weight); } }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
}

/** The size of a shape's largest words and the colour of most of them. */
function typeOf(shape: readonly OfficeContentNode[]): { size?: number; color?: string } {
  const runs = [...runsIn(shape)];
  const size = Math.max(0, ...runs.map((run) => points(run.format.size) ?? 0));
  const color = most(runs.map((run) => [hexColor(run.format.color), run.text.length]));
  return { ...(size > 0 ? { size } : {}), ...(color === undefined ? {} : { color }) };
}

/** A deck's look as its slides are drawn, for a file that says it nowhere else. */
function drawnLook(content: readonly OfficeContentNode[]): LookHints {
  const all = content.flatMap((slide) => slide.children ?? []);
  const fontOf = (nodes: readonly OfficeContentNode[]) => most([...runsIn(nodes)].map((run) => [run.format.font, run.text.length]));
  const titles = all.filter((node) => node.type === 'heading');
  const background = most(content.map((slide) => [slide.type === 'slide' ? hexColor(slide.metadata?.background) : undefined, 1]));
  const accent = pickedAccent(most(all.map((node) => [node.type === 'drawing' ? pickedAccent(hexColor(node.metadata?.fill)) : undefined, 1])));
  return { ...fontHints(fontOf(all.filter((node) => node.type !== 'heading')), fontOf(titles)), ...(background === undefined ? {} : { background: { kind: 'solid', color: background } }), ...(accent === undefined ? {} : { accent }) };
}

/** Whether a node is of a type, or holds one. */
function has(node: OfficeContentNode, type: OfficeContentNode['type']): boolean {
  return node.type === type || (node.children ?? []).some((child) => has(child, type));
}

/** A node's text, trimmed. */
function textOf(node: OfficeContentNode): string {
  return (node.text ?? (node.children ?? []).map(textOf).join(' ')).trim();
}

/** The pictures under a node, in order. */
function* imagesIn(node: OfficeContentNode): Generator<NodeOf<'image'>> {
  if (node.type === 'image') { yield node; }
  for (const child of node.children ?? []) { yield* imagesIn(child); }
}

/** A header's words, its page fields as `{page}` and `{pages}`. */
function fieldsOf(node: OfficeContentNode): string {
  if (node.type === 'text') { return node.metadata?.field === undefined ? node.text ?? '' : `{${node.metadata.field}}`; }
  return (node.children ?? []).map(fieldsOf).join('');
}

/** Inlines without the empty and blank text at their ends (nothing left: an empty paragraph). */
function trimmed(inlines: readonly Inline[]): Inline[] {
  const blank = (one: Inline | undefined) => one !== undefined && (one.kind === 'break' || (one.kind === 'text' && one.text.trim() === ''));
  let from = 0;
  let to = inlines.length;
  while (from < to && blank(inlines[from])) { from += 1; }
  while (to > from && blank(inlines[to - 1])) { to -= 1; }
  return inlines.slice(from, to);
}

/** A run without the boldness and colour its heading gives it. */
function plainRun(run: Extract<Inline, { kind: 'text' }>): Inline {
  const { look, ...rest } = run;
  const { bold: _bold, color: _color, ...kept } = look ?? {};
  return Object.keys(kept).length === 0 ? rest : { ...rest, look: kept };
}

function alignment(align: Align | undefined): { align?: Align } {
  return align === undefined || align === 'left' ? {} : { align };
}

function anchors(ids: readonly string[] | undefined): { anchors?: readonly string[] } {
  return ids === undefined || ids.length === 0 ? {} : { anchors: ids };
}

/** A page setup of officeparser's as ours (its lengths are points too). */
function pageOf(setup: OfficePage): PageSetup | undefined {
  if (setup.width === undefined || setup.height === undefined) { return undefined; }
  return pageSetup(setup.width, setup.height, { ...(setup.margin === undefined ? {} : { margins: setup.margin }), columns: setup.columns?.count });
}

/** A series' values with a blank for each point the chart left out. */
function valuesOf(set: { values: string[]; valueIndexes?: number[] }, points: number): string[] {
  if (set.valueIndexes === undefined) { return set.values; }
  const values = Array.from({ length: Math.max(points, set.values.length) }, () => '');
  set.values.forEach((value, i) => { const at = set.valueIndexes?.[i] ?? i; if (at < values.length) { values[at] = value; } });
  return values;
}

/** A CSS length in points (a percentage says nothing about points). */
function points(length: string | undefined): number | undefined {
  const [, value = '', unit = 'px'] = /^\s*([\d.]+)\s*(px|pt|in|cm|mm)?\s*$/.exec(length ?? '') ?? [];
  const per = { px: 0.75, pt: 1, in: 72, cm: 72 / 2.54, mm: 72 / 25.4 }[unit];
  return value === '' || per === undefined ? undefined : Number(value) * per;
}

/** The size and float in a Word drawing's own markup (`wp:inline`, `wp:anchor`), or an OpenDocument frame's size. */
function drawingOf(raw: string | undefined): { width?: number; height?: number; float?: Float } {
  if (raw === undefined || raw.length > 200_000) { return {}; }
  const doc = parseDocument(raw, { xmlMode: true });
  const frame = find(doc, 'draw:frame');
  if (frame !== undefined) {
    const width = points(frame.attribs['svg:width']);
    const height = points(frame.attribs['svg:height']);
    return { ...(width === undefined ? {} : { width }), ...(height === undefined ? {} : { height }) };
  }
  const extent = find(doc, 'wp:extent');
  const [width, height] = [num(extent, 'cx'), num(extent, 'cy')];
  const size = width === undefined || height === undefined ? {} : { width: width / EMU, height: height / EMU };
  const beside = find(doc, 'wp:anchor') !== undefined && ['wp:wrapSquare', 'wp:wrapTight', 'wp:wrapThrough'].some((name) => find(doc, name) !== undefined);
  if (!beside) { return size; }
  const across = find(doc, 'wp:positionH');
  const said = (name: string) => { const element = find(across, name); return element === undefined ? undefined : textContent(element).trim(); };
  const side = said('wp:align');
  // a picture placed by its distance is on the side it is nearer: half a usual page is about 230 points
  const far = Number(said('wp:posOffset') ?? 0) / EMU > 230;
  return { ...size, float: side === 'right' || side === 'outside' || (side === undefined && far) ? 'right' : 'left' };
}
