/**
 * A document as plain Markdown that reads well anywhere: directives, attribute braces and page setup become what plain
 * Markdown can say. The title page becomes a heading and a byline, contents a list of links, heading numbers, captions
 * and figure numbers text, merged cells repeat what they hold, a box or columns only their content. What was plain
 * already is copied from the source as it was written, and a document with nothing to change is its source unchanged.
 */
import type { Heading, Image, PhrasingContent, Root, RootContent, Table, TableCell, TableRow } from 'mdast';
import type { ContainerDirective, TextDirective } from 'mdast-util-directive';
import { gfmToMarkdown } from 'mdast-util-gfm';
import { mathToMarkdown } from 'mdast-util-math';
import { toMarkdown } from 'mdast-util-to-markdown';
import { TOC_DEPTH, resolveDocLook, type DocLook } from '../../shared/doc-look.ts';
import { attribute, calloutName, labelled } from './directives.ts';
import { captionLine, figuresOf, onlyImage, separateFloats, type Figure, type Figures } from './figures.ts';
import { headingsOf, tocDepth, type Headings } from './headings.ts';
import { isPhrasing, plainText, walkTree, type ParsedDoc } from './parse.ts';
import { tableOf, type TableSpec } from './tables.ts';

const text = (value: string): PhrasingContent => ({ type: 'text', value });
const paragraph = (...children: PhrasingContent[]): RootContent => ({ type: 'paragraph', children });

/** Nodes as Markdown. */
function write(nodes: RootContent[]): string {
  const tree: Root = { type: 'root', children: nodes };
  return toMarkdown(tree, { extensions: [gfmToMarkdown(), mathToMarkdown()], bullet: '-', rule: '-', emphasis: '*', listItemIndent: 'one' }).trimEnd();
}

/** The link to a heading as GitHub and most viewers name it: lower case, spaces as hyphens, no punctuation. */
function anchor(heading: string): string {
  return heading.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s/g, '-');
}

/** The lowering of one document. */
class Plain {
  readonly #source: string;
  readonly #look: DocLook;
  readonly #headings: Headings;
  readonly #figures: Figures;

  constructor(doc: ParsedDoc) {
    this.#source = doc.source;
    this.#look = resolveDocLook(doc.front);
    this.#headings = headingsOf(doc.tree, this.#look);
    this.#figures = figuresOf(doc.tree, this.#look);
  }

  /** Whether a block says something plain Markdown can't. */
  changes(node: RootContent): boolean {
    return [...walkTree(node)].some((one) => {
      if (one.type === 'leafDirective' || one.type === 'textDirective') { return true; }
      // a callout written as a quote is Markdown other tools read
      if (one.type === 'containerDirective') { return calloutName(one) === undefined || this.#source[one.position?.start.offset ?? -1] !== '>'; }
      if (one.type === 'heading') { return one.data?.attributes !== undefined || this.#headings.entries.get(one)?.number !== undefined; }
      return (one.type === 'image' || one.type === 'code') && (one.data?.attributes !== undefined || this.#figures.has(one));
    });
  }

  /** The body: each block as it was written, or lowered. */
  body(nodes: readonly RootContent[]): string[] {
    return nodes.filter((node) => node.type !== 'yaml').map((node) => (this.changes(node) ? write(this.blocks([node])) : this.#source.slice(node.position?.start.offset ?? 0, node.position?.end.offset ?? 0))).filter((part) => part !== '');
  }

  blocks(nodes: readonly RootContent[]): RootContent[] {
    return separateFloats(nodes).flatMap((node) => this.block(node));
  }

  block(node: RootContent): RootContent[] {
    if (isPhrasing(node)) { return [node]; }
    switch (node.type) {
      case 'heading': return [this.heading(node)];
      case 'paragraph': {
        const image = onlyImage(node);
        const figure = image === undefined ? undefined : this.#figures.get(image);
        return image !== undefined && figure !== undefined ? [paragraph(this.image(image)), ...this.caption(figure)] : [{ type: 'paragraph', children: this.inline(node.children) }];
      }
      case 'code': return [node.data?.attributes === undefined ? node : { type: 'code', lang: node.lang ?? null, value: node.value }, ...this.caption(this.#figures.get(node))];
      case 'blockquote': return [{ ...node, children: this.contained(node.children) }];
      case 'list': return [{ ...node, children: node.children.map((item) => ({ ...item, children: this.contained(item.children) })) }];
      case 'footnoteDefinition': return [{ ...node, children: this.contained(node.children) }];
      case 'table': return [{ ...node, children: node.children.map((row) => ({ ...row, children: row.children.map((cell) => ({ ...cell, children: this.inline(cell.children) })) })) }];
      case 'containerDirective': return this.container(node);
      case 'leafDirective': return node.name === 'toc' ? this.contents(plainText(node), tocDepth(attribute(node, 'depth'), TOC_DEPTH)) : [];
      case 'math': case 'thematicBreak': case 'definition': case 'yaml': case 'listItem': case 'tableRow': case 'tableCell': return [node];
    }
  }

  /** What a quote, a list item or a footnote holds: blocks that may stand in one. */
  contained<T extends RootContent>(nodes: readonly T[]): Exclude<RootContent, { type: 'yaml' | 'definition' | 'listItem' | 'tableRow' | 'tableCell' } | PhrasingContent>[] {
    return this.blocks(nodes).filter((node) => isBlock(node));
  }

  heading(node: Heading): Heading {
    const number = this.#headings.entries.get(node)?.number;
    return { type: 'heading', depth: node.depth, children: [...(number === undefined ? [] : [text(`${number} `)]), ...this.inline(node.children)] };
  }

  image(node: Image): Image {
    return { type: 'image', url: node.url, alt: node.alt ?? '' };
  }

  caption(figure: Figure | undefined): RootContent[] {
    const line = captionLine(figure);
    return line === '' ? [] : [paragraph({ type: 'emphasis', children: [text(line)] })];
  }

  container(node: ContainerDirective): RootContent[] {
    const { label, content } = labelled(node);
    const callout = calloutName(node);
    if (callout !== undefined) {
      const inner = this.contained(content);
      const [first, ...rest] = inner;
      // GitHub's marker, written as it is (as text its bracket would be escaped)
      const mark: PhrasingContent[] = [{ type: 'html', value: `[!${callout}]${label.length === 0 ? '' : ' '}` }, ...this.inline(label)];
      const lead = first?.type === 'paragraph' ? [{ ...first, children: [...mark, text('\n'), ...first.children] }, ...rest] : [{ type: 'paragraph' as const, children: mark }, ...inner];
      return [{ type: 'blockquote', children: lead }];
    }
    const spec = node.name === 'table' ? tableOf(node) : undefined;
    if (spec !== undefined) { return [...this.caption(this.#figures.get(node)), this.table(spec), ...this.blocks(spec.rest)]; }
    return [...(label.length === 0 ? [] : [paragraph({ type: 'strong', children: this.inline(label) })]), ...this.blocks(content)];
  }

  /** A table with each merged cell's content in every place it covers. */
  table({ grid }: TableSpec): Table {
    const places: PhrasingContent[][][] = grid.rows.map(() => Array.from({ length: grid.columns }, () => []));
    for (const [y, row] of grid.rows.entries()) {
      for (const cell of row) {
        const held = this.inline(cell.node?.children ?? []);
        for (let down = 0; down < cell.rows; down += 1) { for (let across = 0; across < cell.columns; across += 1) { const line = places[y + down]; if (line !== undefined) { line[cell.column + across] = held; } } }
      }
    }
    // Markdown always has one header row
    const rows = [...(grid.header === 0 ? [Array.from({ length: grid.columns }, (): PhrasingContent[] => [])] : []), ...places];
    return { type: 'table', align: grid.align.map((side) => side ?? null), children: rows.map((row): TableRow => ({ type: 'tableRow', children: row.map((children): TableCell => ({ type: 'tableCell', children })) })) };
  }

  /** The contents as a list of links. */
  contents(title: string, depth: number): RootContent[] {
    const { base, entries } = this.#headings;
    const used = new Map<string, number>();
    const items = [...entries.values()].flatMap((entry) => {
      const words = entry.number === undefined ? entry.text : `${entry.number} ${entry.text}`;
      const id = anchor(words);
      const seen = used.get(id) ?? 0;
      used.set(id, seen + 1);
      return entry.depth < base + depth ? [`${'  '.repeat(entry.depth - base)}- [${words.replace(/[[\]\\]/g, '\\$&')}](#${id}${seen === 0 ? '' : `-${String(seen)}`})`] : [];
    });
    if (items.length === 0) { return []; }
    // written as it is: links whose targets must not be escaped
    return [...(title === '' ? [] : [paragraph({ type: 'strong', children: [text(title)] })]), { type: 'html', value: items.join('\n') }];
  }

  inline(nodes: readonly PhrasingContent[]): PhrasingContent[] {
    return nodes.flatMap((node): PhrasingContent[] => {
      if (node.type === 'textDirective') { return this.span(node); }
      if (node.type === 'image') { return [node.data?.attributes === undefined ? node : this.image(node)]; }
      if (node.type === 'emphasis' || node.type === 'strong' || node.type === 'delete' || node.type === 'link' || node.type === 'linkReference') { return [{ ...node, children: this.inline(node.children) }]; }
      return [node];
    });
  }

  /** An inline directive: a key as code, others their text. */
  span(node: TextDirective): PhrasingContent[] {
    return node.name === 'kbd' ? [{ type: 'inlineCode', value: plainText(node) }] : this.inline(node.children);
  }
}

/** A block that may stand inside another. */
function isBlock(node: RootContent): node is Exclude<RootContent, { type: 'yaml' | 'definition' | 'listItem' | 'tableRow' | 'tableCell' } | PhrasingContent> {
  return ['paragraph', 'heading', 'thematicBreak', 'blockquote', 'list', 'code', 'math', 'table', 'html', 'footnoteDefinition'].includes(node.type);
}

/** A document as plain Markdown. */
export function toPlainMarkdown(doc: ParsedDoc): string {
  const { front, tree } = doc;
  const look = resolveDocLook(front);
  const plain = new Plain(doc);
  if (!look.styled && !tree.children.some((node) => plain.changes(node))) { return doc.source; }
  const head: RootContent[] = [];
  const first = tree.children.find((node) => node.type !== 'yaml');
  // a title the text starts with isn't said twice
  const said = first?.type === 'heading' && first.depth === 1 && plainText(first).trim() === front.title?.trim();
  if (front.title !== undefined && !said) { head.push({ type: 'heading', depth: 1, children: [text(front.title)] }); }
  if (front.subtitle !== undefined) { head.push(paragraph({ type: 'strong', children: [text(front.subtitle)] })); }
  const byline = [front.author, front.date].filter((part) => part !== undefined).join(' · ');
  if (byline !== '') { head.push(paragraph({ type: 'emphasis', children: [text(byline)] })); }
  for (const part of front.abstract?.split(/\n\s*\n/) ?? []) { head.push(paragraph(text(part.trim()))); }
  if (look.toc !== undefined) { head.push(...plain.contents(look.toc.title, look.toc.depth)); }
  return `${[...(head.length === 0 ? [] : [write(head)]), ...plain.body(tree.children)].join('\n\n')}\n`;
}
