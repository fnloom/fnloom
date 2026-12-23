/**
 * A document's pictures, diagrams, widgets and tables that carry something of their own (a size, a side, a caption, an
 * id), read once for every exporter: where each stands, its number ("Figure 2", "Table 1", counted in the order of the
 * document) and its caption. A picture without any of it has no entry and is drawn as pictures always were.
 */
import type { Code, Heading, Image, Paragraph, Root, RootContent } from 'mdast';
import type { ContainerDirective } from 'mdast-util-directive';
import { readLength, type DocLook } from '../../shared/doc-look.ts';
import type { Attributes } from './attributes.ts';
import { attribute, classesOf, labelled } from './directives.ts';
import type { Headings } from './headings.ts';
import { plainText, walkTree } from './parse.ts';

/** A width: a part of the text's width, or a length. */
export type Width = { readonly share: number } | { readonly length: string };

/** Where a picture stands and how large it is. */
export interface Placement {
  readonly width?: Width;
  readonly height?: string;
  readonly align?: 'left' | 'center' | 'right';
  readonly float?: 'left' | 'right';
}

/** What an exporter draws a picture, fence or table with. */
export interface Figure {
  readonly placement: Placement;
  readonly id?: string;
  /** Its name in the text: "Figure 2"; none when it has neither caption nor id, or is `{.unnumbered}`. */
  readonly label?: string;
  readonly number?: number;
  readonly caption?: string;
}

/** The nodes that can be one. */
export type FigureNode = Image | Code | ContainerDirective;
export type Figures = ReadonlyMap<FigureNode, Figure>;

/** The most of the text's width a picture beside the text takes when it gives no width. */
export const FLOAT_SHARE = 0.45;

/** A width as it is written (60%, 8cm, 300px; a bare number is pixels), or undefined when it isn't one. */
export function readWidth(value: string | undefined): Width | undefined {
  const text = value?.trim() ?? '';
  const percent = /^(\d+(?:\.\d+)?|\.\d+)\s*%$/.exec(text);
  if (percent !== null) {
    const share = Number(percent[1]) / 100;
    return share > 0 ? { share: Math.min(1, share) } : undefined;
  }
  const length = readHeight(text);
  return length === undefined ? undefined : { length };
}

/** A height: a length (a bare number is pixels). */
export function readHeight(value: string | undefined): string | undefined {
  const text = value?.trim() ?? '';
  const length = readLength(/^[\d.]+$/.test(text) ? `${text}px` : text);
  return length === undefined || Number.parseFloat(length) <= 0 ? undefined : length;
}

/** Where a picture's attributes put it; what can't be read is left out (the check names it). */
export function placementOf(values: Readonly<Record<string, string>>): Placement {
  const width = readWidth(values['width']);
  const height = readHeight(values['height']);
  const align = (['left', 'center', 'right'] as const).find((one) => one === values['align']);
  const float = (['left', 'right'] as const).find((one) => one === values['float']);
  return { ...(width === undefined ? {} : { width }), ...(height === undefined ? {} : { height }), ...(align === undefined ? {} : { align }), ...(float === undefined ? {} : { float }) };
}

/** Whether a picture stands beside the text. */
export function floats(node: Image | Code): boolean {
  return placementOf(node.data?.attributes?.values ?? {}).float !== undefined;
}

/** The picture a paragraph is, when it holds nothing else. */
export function onlyImage(node: RootContent): Image | undefined {
  const only = node.type === 'paragraph' && node.children.length === 1 ? node.children[0] : undefined;
  return only?.type === 'image' ? only : undefined;
}

/** Take the pictures that float out of the paragraphs they are written in: each stands before its paragraph. */
export function separateFloats(nodes: readonly RootContent[]): readonly RootContent[] {
  const floating = (node: RootContent): node is Paragraph => node.type === 'paragraph' && node.children.length > 1 && node.children.some((child) => child.type === 'image' && floats(child));
  if (!nodes.some(floating)) { return nodes; }
  return nodes.flatMap((node): RootContent[] => {
    if (!floating(node)) { return [node]; }
    const pictures = node.children.filter((child): child is Image => child.type === 'image' && floats(child));
    const rest = node.children.filter((child) => child.type !== 'image' || !floats(child)).map((child) => ({ ...child }));
    const [first] = rest;
    if (first?.type === 'text') { first.value = first.value.trimStart(); }
    const text = rest.filter((child) => child.type !== 'text' || child.value !== '');
    return [...pictures.map((image): Paragraph => ({ type: 'paragraph', children: [image] })), ...(text.length === 0 ? [] : [{ ...node, children: text }])];
  });
}

/** Whether a document uses anything beyond plain Markdown: then a picture's title is its caption. */
function isRich(tree: Root, look: DocLook): boolean {
  return look.styled || [...walkTree(tree)].some((node) => node.type === 'containerDirective' || node.type === 'leafDirective' || node.type === 'textDirective'
    || ((node.type === 'image' || node.type === 'heading' || node.type === 'code') && node.data?.attributes !== undefined));
}

/** The captioned, sized and named pictures, fences and tables of a tree, numbered. */
export function figuresOf(tree: Root, look: DocLook): Figures {
  const out = new Map<FigureNode, Figure>();
  const rich = isRich(tree, look);
  const counts = { Figure: 0, Table: 0 };
  const add = (node: FigureNode, word: 'Figure' | 'Table', attributes: Attributes | undefined, caption: string | undefined): void => {
    const own = caption?.trim() === '' ? undefined : caption?.trim();
    const id = attributes?.id;
    const numbered = (own !== undefined || id !== undefined) && attributes?.classes.includes('unnumbered') !== true;
    if (numbered) { counts[word] += 1; }
    const number = counts[word];
    out.set(node, { placement: placementOf(attributes?.values ?? {}), ...(id === undefined ? {} : { id }), ...(numbered ? { number, label: `${word} ${String(number)}` } : {}), ...(own === undefined ? {} : { caption: own }) });
  };
  const image = (node: Image): void => {
    const attributes = node.data?.attributes;
    const title = node.title ?? undefined;
    if (attributes !== undefined || (rich && title !== undefined && title !== '')) { add(node, 'Figure', attributes, title ?? attributes?.values['caption']); }
  };
  for (const node of walkTree(tree)) {
    if (node.type === 'paragraph') {
      const only = onlyImage(node);
      if (only !== undefined) { image(only); } else { for (const child of node.children) { if (child.type === 'image' && floats(child)) { image(child); } } }
    } else if (node.type === 'code' && node.data?.attributes !== undefined) {
      add(node, 'Figure', node.data.attributes, node.data.attributes.values['caption']);
    } else if (node.type === 'containerDirective' && node.name === 'table') {
      const id = attribute(node, 'id');
      const { label } = labelled(node);
      add(node, 'Table', { classes: classesOf(node), values: {}, ...(id === undefined ? {} : { id }) }, attribute(node, 'caption') ?? plainText({ type: 'paragraph', children: label }));
    }
  }
  return out;
}

/** A figure's caption line: its label and its words (a widget's own: its name and when its data was read). */
export function captionOf(figure: Figure | undefined, drawn?: { readonly caption?: string | undefined; readonly stamp?: string | undefined }): { readonly label?: string; readonly text?: string } {
  const text = figure?.caption === undefined ? drawn?.caption : `${figure.caption}${drawn?.stamp === undefined ? '' : ` · ${drawn.stamp}`}`;
  return { ...(figure?.label === undefined ? {} : { label: figure.label }), ...(text === undefined ? {} : { text }) };
}

/** A caption as one line of text. */
export function captionLine(figure: Figure | undefined, drawn?: { readonly caption?: string | undefined; readonly stamp?: string | undefined }): string {
  const { label, text } = captionOf(figure, drawn);
  return [label, text].filter((part) => part !== undefined).join(': ');
}

/** Something in the document with an id, which the text can refer to. */
export interface Label {
  readonly id: string;
  readonly kind: 'figure' | 'table' | 'section';
  /** What a reference to it says: "Figure 2", "Table 1", or a heading's number and words. */
  readonly text: string;
  readonly caption?: string;
}

/** Everything with an id of its own, in order. */
export function labelsOf(tree: Root, look: DocLook, headings: Headings): Label[] {
  const figures = figuresOf(tree, look);
  const out: Label[] = [];
  const heading = (node: Heading): void => {
    const id = node.data?.attributes?.id;
    const entry = headings.entries.get(node);
    if (id !== undefined && entry !== undefined) { out.push({ id, kind: 'section', text: [entry.number, entry.text].filter((part) => part !== undefined).join(' ') }); }
  };
  for (const node of walkTree(tree)) {
    if (node.type === 'heading') { heading(node); continue; }
    if (node.type !== 'image' && node.type !== 'code' && node.type !== 'containerDirective') { continue; }
    const figure = figures.get(node);
    if (figure?.id === undefined) { continue; }
    out.push({ id: figure.id, kind: node.type === 'containerDirective' ? 'table' : 'figure', text: figure.label ?? figure.caption ?? figure.id, ...(figure.caption === undefined ? {} : { caption: figure.caption }) });
  }
  return out;
}
