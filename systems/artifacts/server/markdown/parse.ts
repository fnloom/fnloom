/**
 * A document's Markdown as one mdast tree (CommonMark + GFM + `$` maths + YAML front matter, and in documents our
 * directives and attribute braces: `directives.ts`, `attributes.ts`), its front matter (`front.ts`), and its sections: each heading with its structural key (the heading path joined with ` > `, numbered when repeated, the
 * same keys as the hub's sectioners; a heading's trailing `{#id}` is not part of it), its level and where it starts and
 * ends in the source. Every document op and converter reads this one parse; a deck's slides read the same Markdown
 * without the directives (`parseSlide`).
 */
import type { Definition, FootnoteDefinition, Heading, Nodes, PhrasingContent, Root, RootContent } from 'mdast';
import { directiveFromMarkdown } from 'mdast-util-directive';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { frontmatterFromMarkdown } from 'mdast-util-frontmatter';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { mathFromMarkdown } from 'mdast-util-math';
import { frontmatter } from 'micromark-extension-frontmatter';
import { gfm } from 'micromark-extension-gfm';
import { math } from 'micromark-extension-math';
import { sectionKeys } from '@fnloom/sdk';
import { finishTree, knownDirectives } from './directives.ts';
import type { FrontMatter } from '../../shared/doc-look.ts';
import { readFront, type FrontProblem } from './front.ts';
import { normaliseSpellings, type Spelled, type SyntaxNote } from './spellings.ts';

export type { FrontMatter };

/** The key of the text before the first heading. */
export const ROOT_SECTION = '(root)';

/** One section: a heading and what follows it up to the next heading. */
export interface DocSection {
  readonly key: string;
  readonly level: number;
  readonly heading: string;
  /** Its own id, when its heading names one (`## Results {#results}`). */
  readonly id?: string;
  /** Where the heading starts in the source. */
  readonly start: number;
  /** Where the heading line ends. */
  readonly headingEnd: number;
  /** Where its own text ends (the next heading of any level). */
  readonly ownEnd: number;
  /** Where it ends with its sub-sections (the next heading of its level or higher). */
  readonly end: number;
}

/** A parsed document. */
export interface ParsedDoc {
  readonly source: string;
  readonly tree: Root;
  readonly front: FrontMatter;
  /** Problems reading the front matter. */
  readonly frontProblems: readonly FrontProblem[];
  /** What the check says of how directives are written: other tools' spellings read as ours, containers never closed. */
  readonly notes: readonly SyntaxNote[];
  /** Where the body starts (after the front matter). */
  readonly bodyStart: number;
  readonly sections: readonly DocSection[];
}

/** Parse Markdown into mdast without directives: what a slide holds. */
function plainTree(source: string): Root {
  return fromMarkdown(source, {
    extensions: [gfm(), math(), frontmatter(['yaml'])],
    mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown(), frontmatterFromMarkdown(['yaml'])],
  });
}

/** The node types whose text is never read as Markdown. */
const VERBATIM: ReadonlySet<string> = new Set(['code', 'inlineCode', 'math', 'inlineMath', 'html', 'yaml']);

/** A source with other tools' spellings of our directives read as ours (never inside code, maths or HTML). */
export function readSpellings(source: string): Spelled {
  return normaliseSpellings(source, (text) => [...walkTree(plainTree(text))].filter((node) => VERBATIM.has(node.type)).map((node) => [node.position?.start.offset ?? 0, node.position?.end.offset ?? 0] as const));
}

/** Parse a document into mdast with every extension we read: directives, attribute braces, and other tools' spellings of them. */
function documentTree(source: string): { tree: Root; notes: readonly SyntaxNote[] } {
  const spelled = readSpellings(source);
  const tree = fromMarkdown(spelled.source, {
    extensions: [gfm(), math(), frontmatter(['yaml']), knownDirectives()],
    mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown(), frontmatterFromMarkdown(['yaml']), directiveFromMarkdown()],
  });
  finishTree(tree, spelled.source);
  spelled.restore(tree);
  return { tree, notes: spelled.notes };
}

/** The plain text of a node (no markup), as headings and table cells read. */
export function plainText(node: Nodes): string {
  if ('value' in node && typeof node.value === 'string') {
    return node.type === 'yaml' || node.type === 'html' ? '' : node.value;
  }
  return childrenOf(node).map(plainText).join('');
}

/** A node's children, as plain nodes (none for a leaf). */
export function childrenOf(node: Nodes): Nodes[] {
  const out: Nodes[] = [];
  if ('children' in node) { for (const child of node.children) { out.push(child); } }
  return out;
}

/** Every node of a tree, depth first. */
export function* walkTree(node: Nodes): Generator<Nodes> {
  yield node;
  for (const child of childrenOf(node)) { yield* walkTree(child); }
}

/** The node types that are inline (phrasing) content. */
const PHRASING: ReadonlySet<string> = new Set(['text', 'emphasis', 'strong', 'delete', 'inlineCode', 'break', 'link', 'linkReference', 'image', 'imageReference', 'inlineMath', 'footnoteReference', 'html', 'textDirective']);

/** Whether a node is inline content (text, emphasis, a link, a picture…). */
export function isPhrasing(node: RootContent): node is PhrasingContent {
  return PHRASING.has(node.type);
}

/** A tree's link definitions and footnote definitions, by identifier. */
export function definitionsOf(tree: Root): { defs: Map<string, Definition>; notes: Map<string, FootnoteDefinition> } {
  const defs = new Map<string, Definition>();
  const notes = new Map<string, FootnoteDefinition>();
  for (const node of walkTree(tree)) {
    if (node.type === 'definition') { defs.set(node.identifier, node); }
    if (node.type === 'footnoteDefinition') { notes.set(node.identifier, node); }
  }
  return { defs, notes };
}

/** Parse a document: its tree, front matter and sections. */
export function parseDoc(source: string): ParsedDoc {
  const { tree, notes } = documentTree(source);
  return parsed(source, tree, notes);
}

/** Parse a slide's Markdown: the same, without directives or attribute braces (slides have comments for those). */
export function parseSlide(source: string): ParsedDoc {
  return parsed(source, plainTree(source), []);
}

function parsed(source: string, tree: Root, notes: readonly SyntaxNote[]): ParsedDoc {
  const first = tree.children[0];
  const yamlNode = first?.type === 'yaml' ? first : undefined;
  const { front, problems } = readFront(yamlNode?.value);
  const bodyStart = yamlNode?.position?.end.offset ?? 0;
  const headings = tree.children.filter((node): node is Heading => node.type === 'heading');
  // each heading's path: the titles of the headings above it, by level
  const stack: Array<{ level: number; title: string }> = [];
  const paths: string[][] = [];
  for (const heading of headings) {
    const title = plainText(heading).trim() || '(untitled)';
    while (stack.length > 0 && (stack[stack.length - 1]?.level ?? 0) >= heading.depth) { stack.pop(); }
    stack.push({ level: heading.depth, title });
    paths.push(stack.map((entry) => entry.title));
  }
  const keys = sectionKeys(paths);
  const sections = headings.map((heading, index): DocSection => {
    const start = heading.position?.start.offset ?? 0;
    const headingEnd = heading.position?.end.offset ?? start;
    const next = headings[index + 1];
    const ownEnd = next?.position?.start.offset ?? source.length;
    const closer = headings.slice(index + 1).find((later) => later.depth <= heading.depth);
    const end = closer?.position?.start.offset ?? source.length;
    return { key: keys[index] ?? '', level: heading.depth, heading: paths[index]?.at(-1) ?? '', ...(heading.data?.attributes?.id === undefined ? {} : { id: heading.data.attributes.id }), start, headingEnd, ownEnd, end };
  });
  return { source, tree, front, frontProblems: problems, notes, bodyStart, sections };
}

/** The top-level nodes inside a source range. */
export function nodesIn(doc: ParsedDoc, from: number, to: number): RootContent[] {
  return doc.tree.children.filter((node) => (node.position?.start.offset ?? 0) >= from && (node.position?.end.offset ?? 0) <= to);
}

/** How many words a text has. */
export function wordCount(text: string): number {
  const words = text.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu);
  return words === null ? 0 : words.length;
}
