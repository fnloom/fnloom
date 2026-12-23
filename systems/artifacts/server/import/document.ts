/**
 * An import tree as a document of ours (fnloom Markdown): its page and look in the front matter, its title there too,
 * and its blocks as Markdown with our directives only where layout needs one (`:::center`, `:::landscape`,
 * `:::columns`, `:::table`, `:::box`). Everything a file says in words is escaped, so nothing in it is read as markup
 * it wasn't, and what the format can't say is in the report.
 */
import type { BlockContent, DefinitionContent, PhrasingContent, RootContent } from 'mdast';
import { captionOf, chartNodes, layoutOf, namesTable, tableNodes, type Caption } from './tables.ts';
import { frontMatterOf, textWidthOf } from './front.ts';
import { cleanText, mathLine, phrasing, pictureNodes, type InlineContext } from './inlines.ts';
import { markdownOf, raw } from './markdown.ts';
import { CITE } from './docx-refs.ts';
import { headingWords, idFrom, numberedEquation, refOf, SourceBook, type Target } from './refs.ts';
import { scanName } from './scan-name.ts';
import { clip, ReportBuilder, reportComments } from './report.ts';
import { blockText, inlineText, type Align, type Block, type Comment, type Heading, type Inline, type List, type Note, type PageSetup, type PicturePlace, type Table, type TextBlock } from './tree.ts';
import type { DocumentWriter, TreeOf, WriteOptions, WrittenImport } from './writer.ts';

/** A stretch of the document on pages of its own kind. */
interface Part {
  readonly page: PageSetup | undefined;
  readonly blocks: Block[];
}

/** Where blocks stand: on the page itself, in a landscape stretch of it, or inside something that holds no page break. */
type Level = 'page' | 'landscape' | 'inside';

/** The most columns text is set in. */
const MAX_COLUMNS = 4;
/** A fence in this language runs a widget as whoever looks at the document: a file from outside only shows its words. */
const LIVE_FENCE = 'widget';

export const documentWriter: DocumentWriter = {
  makes: 'document',
  write: (tree, options) => new Writer(tree, options).write(),
};

/** Blocks as Markdown alone, for a place in a document that is there already; its notes keep their own ids as names. */
export function writeBlocks(blocks: readonly Block[], notes: readonly Note[]): string {
  const tree: TreeOf<'document'> = { format: 'pdf', content: { kind: 'document', blocks }, notes, comments: [], pictures: [], look: {}, report: { items: [] } };
  return new Writer(tree, { comments: 'drop', pictureUri: () => undefined }, true).body();
}

/** A paragraph's pictures, when it holds nothing else. */
function picturesOnly(block: Block | undefined): PicturePlace[] | undefined {
  if (block?.kind !== 'paragraph') { return undefined; }
  const rest = block.inlines.filter((one) => !(one.kind === 'text' && one.text.trim() === '') && one.kind !== 'break' && one.kind !== 'comment');
  const pictures = rest.filter((one) => one.kind === 'picture');
  return pictures.length > 0 && pictures.length === rest.length ? pictures : undefined;
}

/** A quote's inlines without the slant and colour its style gives all of them. */
function plainQuote(inlines: readonly Inline[]): readonly Inline[] {
  const words = inlines.filter((one) => one.kind === 'text' && one.text.trim() !== '');
  const [first] = words;
  const color = first?.kind === 'text' ? first.look?.color : undefined;
  const slanted = words.every((one) => one.kind === 'text' && one.look?.italic === true);
  const coloured = words.every((one) => one.kind === 'text' && one.look?.color === color);
  return inlines.map((one) => {
    if (one.kind !== 'text' || one.look === undefined) { return one; }
    const { italic, color: own, ...look } = one.look;
    return { ...one, look: { ...look, ...(slanted || italic === undefined ? {} : { italic }), ...(coloured || own === undefined ? {} : { color: own }) } };
  });
}

/** Every inline under blocks. */
function* inlinesIn(blocks: readonly Block[]): Generator<Inline> {
  for (const block of blocks) {
    switch (block.kind) {
      case 'heading': case 'paragraph': yield* block.inlines; break;
      case 'list': for (const item of block.items) { yield* inlinesIn(item.blocks); } break;
      case 'table': for (const row of block.rows) { for (const cell of row) { yield* inlinesIn(cell.blocks); } } break;
      case 'callout': case 'box': yield* inlinesIn(block.blocks); break;
      case 'chart': case 'code': case 'math': case 'rule': case 'page-break': case 'section': case 'scan': break;
    }
  }
}

/** The captions, and the tables that may only hold an equation and its number, wherever they stand. */
function* captionsAndEquations(blocks: readonly Block[]): Generator<TextBlock | Table> {
  for (const block of blocks) {
    if (block.kind === 'paragraph' && block.role === 'caption') { yield block; }
    if (block.kind === 'table') { yield block; for (const cell of block.rows.flat()) { yield* captionsAndEquations(cell.blocks); } }
    if (block.kind === 'box' || block.kind === 'callout') { yield* captionsAndEquations(block.blocks); }
    if (block.kind === 'list') { for (const item of block.items) { yield* captionsAndEquations(item.blocks); } }
  }
}

/** Every heading that is a section: those not inside anything. */
const headingsIn = (blocks: readonly Block[]) => blocks.filter((block): block is Heading => block.kind === 'heading');

/** An id from a heading's words. */
function slug(text: string): string {
  const words = text.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  return /^[a-z]/.test(words) ? words : `section${words === '' ? '' : `-${words}`}`;
}

class Writer {
  readonly #tree: TreeOf<'document'>;
  readonly #options: WriteOptions;
  readonly #report: ReportBuilder;
  readonly #context: InlineContext;
  readonly #comments: ReadonlyMap<string, Comment>;
  /** The heading ids links in the file lead to, by the file's own names for them. */
  readonly #targets = new Map<string, string>();
  readonly #ids = new Map<Heading, string>();
  /** What else than headings the text refers to, by the file's names for it, and the ids of the blocks that say it. */
  readonly #referred = new Map<string, Target>();
  readonly #captionIds = new Map<Block, string>();
  readonly #sources: SourceBook;
  #listed = false;
  /** The names of the notes, in the order they are first referred to. */
  readonly #notes = new Map<string, string>();
  /** The width of the text where blocks are being written, in points: a picture's width is a part of it. */
  #width: number;

  /** `ownNames`: notes are named by their ids, not numbered. */
  constructor(tree: TreeOf<'document'>, options: WriteOptions, ownNames = false) {
    this.#tree = tree;
    this.#options = options;
    this.#report = new ReportBuilder(tree.report);
    this.#sources = new SourceBook(tree.sources ?? []);
    this.#comments = new Map(tree.comments.map((comment) => [comment.id, comment]));
    const known = new Set(tree.notes.map((note) => note.id));
    this.#width = textWidthOf(tree.look.page);
    const width = () => this.#width;
    this.#context = {
      report: this.#report, comments: options.comments, accent: tree.look.accent, get textWidth() { return width(); }, pictureUri: options.pictureUri,
      target: (anchor) => this.#targets.get(anchor) ?? this.#referred.get(anchor)?.id,
      gather: (inlines) => this.#sources.gathered(inlines),
      refer: (link, words, before) => {
        if (link.startsWith(CITE)) { return this.#sources.cite(link, words); }
        const target = this.#referred.get(link.slice(1));
        return link.startsWith('#') && target !== undefined ? refOf(target, words, before) : undefined;
      },
      note: (id) => {
        if (!known.has(id)) { return undefined; }
        const name = this.#notes.get(id) ?? (ownNames ? id : String(this.#notes.size + 1));
        this.#notes.set(id, name);
        return name;
      },
    };
  }

  /** The blocks and their notes alone. */
  body(): string {
    return markdownOf([...this.#flow(this.#tree.content.blocks, 'page'), ...this.#noteNodes()]);
  }

  write(): WrittenImport {
    const { look } = this.#tree;
    const parts = partsOf(this.#tree.content.blocks, look.page);
    const first = parts[0];
    const title = first === undefined ? undefined : this.#takeTitle(first);
    this.#nameTargets(parts);

    const portrait = parts.some((part) => part.page?.orientation !== 'landscape');
    const base = parts.find((part) => portrait === (part.page?.orientation !== 'landscape'))?.page ?? look.page;
    const columns = this.#columns(parts);
    const nodes = this.#parts(parts, portrait, columns);
    while (nodes[0] !== undefined && (nodes[0].type === 'thematicBreak' || isPageBreak(nodes[0]))) { nodes.shift(); }
    const notes = this.#noteNodes();
    reportComments(this.#report, this.#tree.comments, this.#options.comments);
    this.#report.add('dropped', 'section', { count: new Set(parts.flatMap(({ page }) => (page === undefined ? [] : [page.paper ?? String(Math.round(page.width + page.height))]))).size > 1 ? 1 : 0, how: 'on paper of another size: every page has the first one\'s' });

    const paragraphs = this.#tree.content.blocks.filter((block) => block.kind === 'paragraph');
    const justified = paragraphs.filter((block) => block.align === 'justify').length;
    const logoUri = title?.logo ?? (look.logo === undefined ? undefined : this.#options.pictureUri(look.logo.picture));
    const front = frontMatterOf(this.#tree, {
      title: title?.title, subtitle: title?.subtitle, titlePage: title?.ownPage === true, page: base, landscape: !portrait, columns, ...this.#sources.front(), justify: look.justify === true ? !paragraphs.some((block) => block.align === 'left') : justified * 2 > paragraphs.length, logo: logoUri,
    }, this.#report);
    const body = markdownOf([...nodes, ...notes]);
    return { source: `${front.text}${body}`, ...(title === undefined ? {} : { title: title.title }), report: this.#report.done() };
  }

  /** The title the document opens with (and its subtitle, a logo over it, and the page break that gives it its own page), taken out of the blocks. */
  #takeTitle(part: Part): { title: string; subtitle?: string; logo?: string; ownPage: boolean } | undefined {
    const { blocks } = part;
    const at = blocks.findIndex((block) => block.kind === 'heading' && block.role === 'title');
    const before = blocks.slice(0, Math.max(0, at));
    const heading = blocks[at];
    const pictures = before.flatMap((block) => picturesOnly(block) ?? []);
    // only a logo may stand over it
    if (heading?.kind !== 'heading' || before.length > 1 || pictures.length !== before.length) { return undefined; }
    const title = cleanText(inlineText(heading.inlines)).trim();
    const logo = pictures[0] === undefined ? undefined : this.#options.pictureUri(pictures[0].picture);
    if (title === '' || (pictures.length > 0 && logo === undefined)) { return undefined; }
    blocks.splice(0, at + 1);
    for (const one of heading.inlines) { if (one.kind === 'comment') { blocks.unshift({ kind: 'paragraph', inlines: [one] }); } }
    const [next] = blocks;
    let subtitle: string | undefined;
    if (next?.kind === 'heading' && next.role === 'subtitle') { subtitle = cleanText(inlineText(next.inlines)).trim(); blocks.shift(); }
    const ownPage = blocks[0]?.kind === 'page-break';
    if (ownPage) { blocks.shift(); }
    return { title, ...(subtitle === undefined || subtitle === '' ? {} : { subtitle }), ...(logo === undefined ? {} : { logo }), ownPage };
  }

  /** Give the headings that links in the file lead to an id of their own. */
  #nameTargets(parts: readonly Part[]): void {
    const wanted = new Set<string>();
    for (const one of [...inlinesIn(parts.flatMap((part) => part.blocks)), ...inlinesIn(this.#tree.notes.flatMap((note) => note.blocks))]) {
      if (one.kind === 'text' && one.link?.startsWith('#') === true) { wanted.add(one.link.slice(1)); }
    }
    const used = new Set<string>();
    for (const heading of headingsIn(parts.flatMap((part) => part.blocks))) {
      const anchors = (heading.anchors ?? []).filter((anchor) => wanted.has(anchor));
      if (anchors.length === 0) { continue; }
      const words = slug(inlineText(heading.inlines));
      let id = words;
      for (let count = 2; used.has(id); count += 1) { id = `${words}-${String(count)}`; }
      used.add(id);
      this.#ids.set(heading, id);
      for (const anchor of anchors) { this.#targets.set(anchor, id); this.#referred.set(anchor, { id, kind: 'heading', words: headingWords(heading.inlines), numbered: this.#tree.look.numbered === true && heading.unnumbered !== true }); }
    }
    for (const block of captionsAndEquations(parts.flatMap((part) => part.blocks))) {
      const equation = block.kind === 'table' ? numberedEquation(block) : undefined;
      const anchors = (block.kind === 'table' ? equation?.anchors ?? [] : block.anchors ?? []).filter((anchor) => wanted.has(anchor));
      if (anchors.length === 0) { continue; }
      const kind = block.kind === 'table' ? 'equation' : namesTable(block.inlines) ? 'table' : 'figure';
      const caption = block.kind === 'table' ? undefined : captionOf(block.inlines);
      const words = idFrom(anchors, caption?.text ?? '', kind === 'equation' ? 'eq' : kind === 'table' ? 'tbl' : 'fig');
      let id = words;
      for (let count = 2; used.has(id); count += 1) { id = `${words}-${String(count)}`; }
      used.add(id);
      this.#captionIds.set(block, id);
      for (const anchor of anchors) { this.#referred.set(anchor, { id, kind, words: caption?.text ?? '', numbered: caption?.numbered !== false }); }
    }
  }

  /** How many columns most of the document is set in. */
  #columns(parts: readonly Part[]): number {
    const sizes = new Map<number, number>();
    for (const part of parts) { const count = columnsOf(part); sizes.set(count, (sizes.get(count) ?? 0) + part.blocks.length); }
    return [...sizes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 1;
  }

  /** The parts one after another, each on pages of its own. */
  #parts(parts: readonly Part[], portrait: boolean, columns: number): RootContent[] {
    const out: RootContent[] = [];
    let turned = false;
    for (const [index, part] of parts.entries()) {
      const turn = portrait && part.page?.orientation === 'landscape';
      const own = columnsOf(part);
      this.#width = textWidthOf(part.page, Math.max(own, columns));
      if (own < columns) { this.#report.add('approximated', 'section', { how: `set in ${String(columns)} columns like the rest` }); }
      const nodes = own > columns ? this.#set(part.blocks, own) : this.#flow(part.blocks, turn ? 'landscape' : 'page');
      if (nodes.length === 0) { continue; }
      // a turned page is one of its own, and so is the one after it
      if (index > 0 && !turn && !turned && out.length > 0) { breakBefore(nodes); }
      out.push(...(turn ? [container('landscape', {}, nodes)] : nodes));
      turned = turn;
    }
    return out;
  }

  /** Blocks set in columns; a page break inside parts them, since columns can't hold one. */
  #set(blocks: readonly Block[], count: number): RootContent[] {
    const pages: Block[][] = [[]];
    for (const block of blocks) { if (block.kind === 'page-break') { pages.push([]); } else { pages.at(-1)?.push(block); } }
    return pages.filter((page) => page.length > 0).flatMap((page, index) => [
      ...(index > 0 ? [pageBreak()] : []), container('columns', { count: String(count) }, this.#flow(page, 'inside')),
    ]);
  }

  /** Blocks as nodes, in order: captions go with what they are about, quotes and aligned paragraphs in a row stand together. */
  #flow(blocks: readonly Block[], level: Level): RootContent[] {
    const captions = captionsIn(blocks, this.#captionIds);
    const out: RootContent[] = [];
    let aligned: { align: 'center' | 'right'; nodes: RootContent[] } | undefined;
    let quoted: RootContent[] | undefined;
    let broken = false;
    const end = () => {
      if (aligned !== undefined) { out.push(container(aligned.align, {}, aligned.nodes)); aligned = undefined; }
      if (quoted !== undefined) { out.push({ type: 'blockquote', children: flowOf(quoted) }); quoted = undefined; }
    };
    for (const block of blocks) {
      if (captions.used.has(block)) { continue; }
      // the list of sources is made anew from what is cited
      if (block.kind === 'paragraph' && block.role === 'source' && !this.#sources.empty) { end(); if (!this.#listed) { out.push(leaf('bibliography')); } this.#listed = true; continue; }
      if (block.kind === 'page-break') { end(); if (level !== 'inside') { broken = out.length > 0; } continue; }
      const nodes = this.#block(block, level, captions.of.get(block));
      const notes = this.#remarks(block);
      if (nodes.length === 0 && notes.length === 0) { continue; }
      if (broken) { broken = false; breakBefore(nodes.length > 0 ? nodes : notes); }
      // pictures given a line each say their side themselves
      const align = nodes.length > 1 && picturesOnly(block) !== undefined ? undefined : sideOf(block);
      if (block.kind === 'paragraph' && block.role === 'quote') { if (aligned !== undefined) { end(); } (quoted ??= []).push(...nodes); if (notes.length > 0) { end(); out.push(...notes); } continue; }
      if (align !== undefined && !isPageBreak(nodes[0])) {
        if (aligned?.align !== align) { end(); aligned = { align, nodes: [] }; }
        aligned.nodes.push(...nodes);
      } else { end(); out.push(...nodes); }
      if (notes.length > 0) { end(); out.push(...notes); }
    }
    end();
    return out;
  }

  /** One block. */
  #block(block: Block, level: Level, caption: Caption | undefined): RootContent[] {
    switch (block.kind) {
      case 'heading': return this.#heading(block, level);
      case 'paragraph': return this.#paragraph(block, caption);
      case 'list': return this.#list(block);
      case 'table': return this.#table(block, level, caption);
      case 'chart': return chartNodes(block, this.#context, caption);
      case 'code': return block.text.trim() === '' ? [] : [{ type: 'code', value: block.text.replace(/\s+$/, ''), lang: languageOf(block.language) }];
      case 'math': return block.tex.trim() === '' ? [] : [{ type: 'math', value: mathLine(block.tex, 'text') }];
      case 'callout': return [callout(block.tone, block.title ?? '', this.#flow(block.blocks, 'inside'))];
      case 'box': {
        if (block.float !== undefined) { this.#report.add('approximated', 'text-box', { how: 'in the text, not beside it' }); }
        const nodes = this.#flow(block.blocks, 'inside');
        return nodes.length === 0 ? [] : [container('box', {}, nodes)];
      }
      case 'rule': return [{ type: 'thematicBreak' }];
      case 'scan': return this.#scan(block.page, block.pictures);
      case 'page-break': case 'section': return [];
    }
  }

  /** A scanned page as its picture, named so its words can be read into its place (`scans.ts`). */
  #scan(page: number, pictures: readonly string[]): RootContent[] {
    const uris = pictures.flatMap((picture) => this.#options.pictureUri(picture) ?? []);
    if (uris.length === 0) { this.#report.add('dropped', 'scan', { how: 'its picture could not be read', where: `page ${String(page)}` }); }
    return uris.map((url) => ({ type: 'paragraph', children: [{ type: 'image', url, alt: scanName(page) }] }));
  }

  #heading(block: Heading, level: Level): RootContent[] {
    const pictures = block.inlines.flatMap((one) => one.kind === 'picture' ? [one] : []);
    const nodes: RootContent[] = pictures.map((picture) => ({ type: 'paragraph', children: pictureNodes(picture, this.#context, 'text') }));
    const children = phrasing(block.inlines.filter((one) => one.kind !== 'picture'), this.#context, 'heading');
    if (children.length === 0) { return nodes; }
    if (block.align !== undefined && block.align !== 'justify') { this.#report.add('approximated', 'heading', { how: 'centred or at the right: headings start at the left' }); }
    const id = level === 'inside' ? undefined : this.#ids.get(block);
    const marks = [...(id === undefined ? [] : [`#${id}`]), ...(block.unnumbered === true && this.#tree.look.numbered === true ? ['.unnumbered'] : [])];
    nodes.push({ type: 'heading', depth: depthOf(block.role === 'subtitle' ? 2 : block.level), children: marks.length === 0 ? children : [...children, raw(` {${marks.join(' ')}}`)] });
    return nodes;
  }

  #paragraph(block: TextBlock, caption: Caption | undefined): RootContent[] {
    const pictures = picturesOnly(block);
    if (pictures === undefined) {
      const children = phrasing(block.role === 'quote' ? plainQuote(block.inlines) : block.inlines, this.#context);
      const [only] = children;
      if (children.length === 1 && only?.type === 'inlineMath') { return [{ type: 'math', value: only.value }]; }
      return children.length === 0 ? [] : [{ type: 'paragraph', children }];
    }
    const align = block.align === 'center' || block.align === 'right' ? block.align : undefined;
    // pictures side by side stand in one line, which shows no caption: with one, each has a line of its own
    if (pictures.length > 1 && (caption !== undefined || pictures.some((picture) => picture.caption !== undefined))) {
      return pictures.flatMap((picture, index) => this.#paragraph({ kind: 'paragraph', inlines: [picture], ...(align === undefined ? {} : { align }) }, index === pictures.length - 1 ? caption : undefined));
    }
    const children = pictures.flatMap((picture, index): PhrasingContent[] => {
      const own = picture.caption === undefined ? undefined : captionOf([{ kind: 'text', text: picture.caption }]);
      return [...(index === 0 ? [] : [{ type: 'text' as const, value: ' ' }]), ...pictureNodes(picture, this.#context, 'text', { align: pictures.length === 1 ? align : undefined, caption: caption ?? own })];
    });
    return children.length === 0 ? [] : [{ type: 'paragraph', children }];
  }

  #list(list: List): RootContent[] {
    const items = list.items.map((item) => ({ checked: item.checked, nodes: flowOf(item.blocks.flatMap((block) => [...this.#block(block, 'inside', undefined), ...this.#remarks(block)])) }));
    const spread = items.some((item) => item.nodes.filter((node) => node.type !== 'list').length > 1);
    return items.length === 0 ? [] : [{
      type: 'list', ordered: list.ordered, spread, ...(list.ordered ? { start: list.start ?? 1 } : {}),
      children: items.map((item) => ({ type: 'listItem', spread, ...(item.checked === undefined ? {} : { checked: item.checked }), children: item.nodes })),
    }];
  }

  /** A table, or what it is only there to lay out: a box, or columns side by side. */
  #table(table: Table, level: Level, caption: Caption | undefined): RootContent[] {
    const equation = caption === undefined ? numberedEquation(table) : undefined;
    if (equation !== undefined) {
      const id = this.#captionIds.get(table);
      return [{ type: 'math', value: mathLine(equation.tex, 'text'), ...(id === undefined ? {} : { meta: `{#${id}}` }) }];
    }
    const layout = caption === undefined ? layoutOf(table) : undefined;
    const [row = []] = table.rows;
    if (layout === 'box') {
      const [cell] = row;
      const nodes = this.#flow(cell?.blocks ?? [], 'inside');
      this.#report.add('approximated', 'table', { how: 'of one cell: a box' });
      const [only] = nodes;
      if (nodes.length === 1 && only?.type === 'containerDirective' && only.name === 'box') { return nodes; }
      return nodes.length === 0 ? [] : [container('box', cell?.fill === undefined ? {} : { tone: cell.fill }, nodes)];
    }
    if (layout === 'columns' && level !== 'inside') {
      this.#report.add('approximated', 'table', { how: 'that lays things out side by side: columns' });
      return [container('columns', { count: String(row.length) }, row.flatMap((cell, index) => [...(index === 0 ? [] : [leaf('colbreak')]), ...this.#flow(cell.blocks, 'inside')]))];
    }
    return tableNodes(table, this.#context, caption);
  }

  /** The comments on a block as notes after it, when they are asked for. */
  #remarks(block: Block): RootContent[] {
    if (this.#options.comments !== 'notes') { return []; }
    // a list's and a box's own blocks give theirs
    const inlines = block.kind === 'list' || block.kind === 'callout' || block.kind === 'box' ? [] : [...inlinesIn([block])];
    return inlines.flatMap((one): RootContent[] => {
      const comment = one.kind === 'comment' ? this.#comments.get(one.comment) : undefined;
      if (comment === undefined) { return []; }
      const on = comment.on === undefined ? '' : `On "${clip(comment.on, 120)}": `;
      return [callout('note', `Comment${comment.author === undefined ? '' : ` from ${comment.author}`}`, [{ type: 'paragraph', children: [{ type: 'text', value: `${on}${cleanText(comment.text).trim()}` }] }])];
    });
  }

  /** The notes the text refers to (a note may refer to another). */
  #noteNodes(): RootContent[] {
    const byId = new Map(this.#tree.notes.map((note) => [note.id, note]));
    const out: RootContent[] = [];
    const done = new Set<string>();
    for (let next = [...this.#notes].find(([id]) => !done.has(id)); next !== undefined; next = [...this.#notes].find(([id]) => !done.has(id))) {
      const [id, name] = next;
      done.add(id);
      const note = byId.get(id);
      if (note?.kind === 'endnote') { this.#report.add('approximated', 'footnote', { how: 'an endnote: at the foot of its page' }); }
      const children = flowOf(this.#flow(note?.blocks ?? [], 'inside'));
      out.push({ type: 'footnoteDefinition', identifier: name, label: name, children: children.length === 0 ? [{ type: 'paragraph', children: [{ type: 'text', value: '-' }] }] : children });
    }
    return out;
  }
}

/** A fence's language, when it is only a language. */
function languageOf(language: string | undefined): string | null {
  return language === undefined || !/^[\w+#.-]{1,30}$/.test(language) || language.toLowerCase() === LIVE_FENCE ? null : language;
}

function depthOf(level: number): 1 | 2 | 3 | 4 | 5 | 6 {
  return ([1, 2, 3, 4, 5, 6] as const).find((depth) => depth === level) ?? 6;
}

/** The document cut where its pages change; the first part is on the document's own page. */
function partsOf(blocks: readonly Block[], page: PageSetup | undefined): Part[] {
  const parts: Part[] = [{ page, blocks: [] }];
  for (const block of blocks) {
    if (block.kind === 'section') { parts.push({ page: block.page, blocks: [] }); } else { parts.at(-1)?.blocks.push(block); }
  }
  // a file may open with a section that holds nothing
  const filled = parts.filter((part) => part.blocks.some((block) => block.kind !== 'page-break'));
  while (filled[0]?.blocks[0]?.kind === 'page-break') { filled[0].blocks.shift(); }
  return filled.length === 0 ? parts.slice(0, 1) : filled;
}

function columnsOf(part: Part): number {
  return Math.min(MAX_COLUMNS, Math.max(1, part.page?.columns ?? 1));
}

/** The side a block's text is on, when a container must say so (a picture alone says it itself). */
function sideOf(block: Block): 'center' | 'right' | undefined {
  const align: Align | undefined = block.kind === 'paragraph' && block.role !== 'quote' && picturesOnly(block)?.length !== 1 ? block.align : undefined;
  return align === 'center' || align === 'right' ? align : undefined;
}

/** Which blocks are captions of the ones beside them. */
function captionsIn(blocks: readonly Block[], ids: ReadonlyMap<Block, string>): { of: ReadonlyMap<Block, Caption>; used: ReadonlySet<Block> } {
  const of = new Map<Block, Caption>();
  const used = new Set<Block>();
  const takes = (block: Block | undefined): block is Block => block !== undefined && !of.has(block) && (block.kind === 'table' || block.kind === 'chart' || picturesOnly(block) !== undefined);
  for (const [index, block] of blocks.entries()) {
    if (block.kind !== 'paragraph' || block.role !== 'caption' || picturesOnly(block) !== undefined || blockText([block]).trim() === '') { continue; }
    // a table's caption is usually over it, a picture's under it
    const [before, after] = [blocks[index - 1], blocks[index + 1]];
    const order = namesTable(block.inlines) ? [after, before] : [before, after];
    const about = order.find((one) => takes(one) && (one.kind === 'table') === namesTable(block.inlines)) ?? order.find(takes);
    if (about === undefined) { continue; }
    const id = ids.get(block);
    of.set(about, { ...captionOf(block.inlines), ...(id === undefined ? {} : { id }) });
    used.add(block);
  }
  return { of, used };
}

/** A container directive. */
function container(name: string, attributes: Record<string, string>, children: RootContent[]): RootContent {
  return { type: 'containerDirective', name, attributes, children: flowOf(children) };
}
function leaf(name: string): RootContent {
  return { type: 'leafDirective', name, attributes: {}, children: [] };
}
const pageBreak = () => leaf('pagebreak');
function isPageBreak(node: RootContent | undefined): boolean {
  return node?.type === 'leafDirective' && node.name === 'pagebreak';
}

/** Start a page at the first of these nodes: a heading says so itself, so the break moves with its section. */
function breakBefore(nodes: RootContent[]): void {
  const [first] = nodes;
  if (first?.type !== 'heading') { nodes.unshift(pageBreak()); return; }
  const last = first.children.at(-1);
  const id = last?.type === 'html' ? /^ \{(#[\w-]+)\}$/.exec(last.value)?.[1] : undefined;
  if (id !== undefined) { first.children.pop(); }
  first.children.push(raw(` {${id === undefined ? '' : `${id} `}break=page}`));
}

/** A callout as our documents write them: a quote that names its kind. */
function callout(tone: string, title: string, nodes: RootContent[]): RootContent {
  // the title is read as plain words, so signs that would be markup are left out
  const words = cleanText(title).replace(/[*_`[\]<>\\~$:{}&]/g, '').trim();
  return { type: 'blockquote', children: [{ type: 'paragraph', children: [raw(`[!${tone}]${words === '' ? '' : ` ${words}`}`)] }, ...flowOf(nodes)] };
}

/** Nodes as what a container holds: anything but front matter. */
function flowOf(nodes: readonly RootContent[]): Array<BlockContent | DefinitionContent> {
  return nodes.filter((node): node is BlockContent | DefinitionContent => BLOCKS.has(node.type));
}
const BLOCKS: ReadonlySet<string> = new Set(['blockquote', 'code', 'heading', 'html', 'list', 'table', 'thematicBreak', 'math', 'containerDirective', 'leafDirective', 'paragraph', 'definition', 'footnoteDefinition']);
