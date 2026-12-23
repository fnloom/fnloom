/**
 * What a document's text refers to, worked out once so every format says the same words: everything with an id and what
 * a `:ref` to it reads ("Figure 2", "Section 3.1", a heading's or callout's own words), the numbers of equations, the
 * places `[words](#id)` leads to, and the citations with the list of their sources (`citations.ts`).
 */
import type { Nodes, Root } from 'mdast';
import type { ContainerDirective, TextDirective } from 'mdast-util-directive';
import type { Math as MathBlock } from 'mdast-util-math';
import { CALLOUT_LOOKS } from '../../shared/deck-look.ts';
import type { DocLook, FrontMatter } from '../../shared/doc-look.ts';
import { Citations, readCitation, type ListedSource, type Piece } from './citations.ts';
import { attribute, calloutName, classesOf, labelled } from './directives.ts';
import { figuresOf, type Figure, type FigureNode, type Figures } from './figures.ts';
import type { Headings } from './headings.ts';
import { plainText, walkTree } from './parse.ts';

export type LabelKind = 'figure' | 'table' | 'section' | 'equation' | 'callout';

/** Something in the document with an id, which the text can refer to. */
export interface Label {
  readonly id: string;
  readonly kind: LabelKind;
  /** What a reference to it says: "Figure 2", "Equation 1", "Section 2.1", or a heading's or callout's words. */
  readonly text: string;
  /** Its caption, or a numbered heading's words. */
  readonly caption?: string;
}

/** A label with what a format needs to make a field of its own. */
export interface Target extends Label {
  /** Its number alone (2, 2.1), when it has one. */
  readonly number?: string;
}

/** A citation or reference written in a caption, which is plain text. */
const IN_TEXT = /:(ref|cite)\[([^\][]*)\](\{\.text\})?/g;

/** An id as `:ref` names it. */
export function refId(node: TextDirective): string {
  return bareId(plainText(node));
}
function bareId(text: string): string {
  return text.trim().replace(/^#/, '');
}

/** The id a link inside the document leads to. */
function linkId(url: string): string | undefined {
  if (!url.startsWith('#') || url.length < 2) { return undefined; }
  try { return decodeURIComponent(url.slice(1)); } catch { return url.slice(1); }
}

/** A document's references, equation numbers and citations. */
export class References {
  /** The document's figures and tables, with the citations and references in their captions as words. */
  readonly figures: Figures;
  /** Everything with an id of its own, in order, by id (the first, when an id is used twice). */
  readonly labels: ReadonlyMap<string, Target>;
  readonly citations: Citations;
  /** The keys the text cites, in order. */
  readonly cited: readonly string[];
  /** What each id stands on. */
  readonly #places = new Map<string, Nodes>();
  /** The ids something leads to. */
  readonly #used = new Set<string>();
  readonly #equations = new Map<MathBlock, number>();
  readonly #sourceList: Nodes | undefined;

  constructor(tree: Root, front: FrontMatter, look: DocLook, headings: Headings) {
    const nodes = [...walkTree(tree)];
    const figures = figuresOf(tree, look);
    this.labels = this.#label(nodes, figures, headings);
    // a link may lead to a heading by the words it has, as on GitHub
    for (const [node, { id }] of headings.entries) { if (!this.#places.has(id)) { this.#places.set(id, node); } }
    this.#sourceList = nodes.find((node) => node.type === 'leafDirective' && node.name === 'bibliography');

    const cited: string[] = [];
    const sources = front.references ?? [];
    const known = new Set(sources.map((source) => source.key));
    const cites = (written: string) => { cited.push(...readCitation(written, (key) => known.has(key)).map((one) => one.key)); };
    for (const node of nodes) {
      if (node.type === 'textDirective' && node.name === 'cite') { cites(plainText(node)); }
      if (node.type === 'textDirective' && node.name === 'ref' && this.labels.has(refId(node))) { this.#used.add(refId(node)); }
      if (node.type === 'link' || node.type === 'definition') { const id = linkId(node.url); if (id !== undefined && this.#places.has(id)) { this.#used.add(id); } }
      const caption = node.type === 'image' || node.type === 'code' || node.type === 'containerDirective' ? figures.get(node)?.caption : undefined;
      for (const match of caption?.matchAll(IN_TEXT) ?? []) { if (match[1] === 'cite') { cites(match[2] ?? ''); } }
    }
    this.cited = cited;
    this.citations = new Citations(sources, front.citations ?? 'author-date', cited, this.#sourceList !== undefined, (key) => {
      let id = `source-${key.replace(/[^\p{L}\p{N}_.-]/gu, '-')}`;
      while (this.#places.has(id)) { id = `${id}-`; }
      return id;
    });
    this.figures = new Map([...figures].map(([node, figure]): [FigureNode, Figure] => [node, figure.caption?.includes('[') === true ? { ...figure, caption: this.#inText(figure.caption) } : figure]));
  }

  /** Name everything with an id, and count the equations. */
  #label(nodes: readonly Nodes[], figures: Figures, headings: Headings): Map<string, Target> {
    const labels = new Map<string, Target>();
    const add = (node: Nodes, label: Target): void => { if (!labels.has(label.id)) { labels.set(label.id, label); this.#places.set(label.id, node); } };
    for (const node of nodes) {
      if (node.type === 'heading') {
        const id = node.data?.attributes?.id;
        const entry = headings.entries.get(node);
        if (id !== undefined && entry !== undefined) { add(node, { id, kind: 'section', ...(entry.number === undefined ? { text: entry.text } : { text: `Section ${entry.number}`, number: entry.number, caption: entry.text }) }); }
      } else if (node.type === 'math') {
        const { id, classes = [] } = node.data?.attributes ?? {};
        if (id === undefined) { continue; }
        if (classes.includes('unnumbered')) { add(node, { id, kind: 'equation', text: id }); continue; }
        const number = this.#equations.size + 1;
        this.#equations.set(node, number);
        add(node, { id, kind: 'equation', text: `Equation ${String(number)}`, number: String(number) });
      } else if (node.type === 'containerDirective' && calloutName(node) !== undefined) {
        const id = attribute(node, 'id');
        if (id !== undefined) { add(node, { id, kind: 'callout', text: calloutTitle(node) }); }
      } else if (node.type === 'image' || node.type === 'code' || node.type === 'containerDirective') {
        const figure = figures.get(node);
        if (figure?.id === undefined) { continue; }
        add(node, {
          id: figure.id, kind: node.type === 'containerDirective' ? 'table' : 'figure', text: figure.label ?? figure.caption ?? figure.id,
          ...(figure.caption === undefined ? {} : { caption: figure.caption }), ...(figure.number === undefined ? {} : { number: String(figure.number) }),
        });
      }
    }
    return labels;
  }

  /** A caption with what it cites and refers to as words. */
  #inText(caption: string): string {
    return caption.replace(IN_TEXT, (_all, name: string, inside: string, form: string | undefined) => (name === 'ref' ? this.labels.get(bareId(inside))?.text ?? inside : this.citations.pieces(inside, form !== undefined).map((piece) => piece.text).join('')));
  }

  /** Whether something leads to a node by this id: then a format marks the place. */
  isTarget(id: string | undefined, node: Nodes): id is string {
    return id !== undefined && this.#used.has(id) && this.#places.get(id) === node;
  }

  /** The place a link inside the document leads to, when there is one. */
  linked(url: string): string | undefined {
    const id = linkId(url);
    return id !== undefined && this.#places.has(id) ? id : undefined;
  }

  /** What an id stands on. */
  placeOf(id: string | undefined): Nodes | undefined {
    return id === undefined ? undefined : this.#places.get(id);
  }

  /** What a `:ref` names, when there is such a thing. */
  target(node: TextDirective): Target | undefined {
    return node.name === 'ref' ? this.labels.get(refId(node)) : undefined;
  }

  /** An equation's number: only one with an id has one. */
  equation(node: MathBlock): number | undefined {
    return this.#equations.get(node);
  }

  /** The words of a `:ref` or `:cite` and where they lead, or undefined for another directive. */
  pieces(node: TextDirective): Piece[] | undefined {
    if (node.name === 'cite') { return this.citations.pieces(plainText(node), classesOf(node).includes('text')); }
    if (node.name !== 'ref') { return undefined; }
    const target = this.target(node);
    return [target === undefined ? { text: plainText(node) } : { text: target.text, target: target.id }];
  }

  /** The sources a `::bibliography` lists, and whether it is the list citations lead to (the first). */
  sources(node: Nodes): { readonly listed: readonly ListedSource[]; readonly anchored: boolean } {
    return { listed: this.citations.listed, anchored: node === this.#sourceList };
  }
}

/** A callout's title, or its kind's word. */
export function calloutTitle(node: ContainerDirective): string {
  const title = plainText({ type: 'paragraph', children: labelled(node).label }).trim();
  const kind = calloutName(node);
  return title === '' && kind !== undefined ? CALLOUT_LOOKS[kind].label : title;
}

/** Everything with an id of its own, in order. */
export function labelsOf(tree: Root, front: FrontMatter, look: DocLook, headings: Headings): Label[] {
  return [...new References(tree, front, look, headings).labels.values()].map(({ id, kind, text, caption }) => ({ id, kind, text, ...(caption === undefined ? {} : { caption }) }));
}
