/**
 * A document's headings for its contents list and numbers, the same for every exporter: where each starts, its text,
 * its level, its number when headings are numbered (`{.unnumbered}` leaves one out), and an id of its own to link to.
 */
import type { Heading, Root } from 'mdast';
import type { DocLook } from '../../shared/doc-look.ts';
import { plainText, walkTree } from './parse.ts';

/** One heading. */
export interface HeadingEntry {
  readonly depth: number;
  readonly text: string;
  /** Its number (2.1), when headings are numbered and it isn't left out. */
  readonly number?: string;
  /** How deep its number is: 1 for 2.1. */
  readonly level?: number;
  /** Its own id (`{#results}`), or one from its text. */
  readonly id: string;
}

/** A document's headings, and the level numbers and the contents list count from (the highest it uses). */
export interface Headings {
  readonly base: number;
  readonly entries: ReadonlyMap<Heading, HeadingEntry>;
}

/** Whether a heading is left out of the numbers. */
export function isUnnumbered(node: Heading): boolean {
  return node.data?.attributes?.classes.includes('unnumbered') === true;
}

/** An id from a heading's text. */
function slug(text: string): string {
  return text.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'section';
}

/**
 * The headings of a tree, in order. A number counts the headings it stands under, not the levels between: a level 3
 * heading right under chapter 3 is 3.1 (never 3.0.1), and the next heading under that chapter 3.2, so every format
 * shows the same number, Word's own included.
 */
export function headingsOf(tree: Root, look: DocLook): Headings {
  const nodes = [...walkTree(tree)].filter((node): node is Heading => node.type === 'heading');
  const base = Math.min(6, ...nodes.map((node) => node.depth));
  const counts = [0, 0, 0, 0, 0, 0];
  /** The depths of the numbered headings this place stands under. */
  const open: number[] = [];
  const used = new Set<string>();
  const entries = new Map<Heading, HeadingEntry>();
  for (const node of nodes) {
    const text = plainText(node).trim();
    let number: string | undefined;
    let level = 0;
    if (look.numbered && !isUnnumbered(node)) {
      while ((open.at(-1) ?? 0) >= node.depth) { open.pop(); }
      level = open.push(node.depth) - 1;
      counts[level] = (counts[level] ?? 0) + 1;
      counts.fill(0, level + 1);
      number = counts.slice(0, level + 1).join('.');
    }
    const wanted = node.data?.attributes?.id ?? slug(text);
    let id = wanted;
    for (let count = 2; used.has(id); count += 1) { id = `${wanted}-${String(count)}`; }
    used.add(id);
    entries.set(node, { depth: node.depth, text, id, ...(number === undefined ? {} : { number, level }) });
  }
  return { base: nodes.length === 0 ? 1 : base, entries };
}

/** Whether a heading starts a page: it says so (`{break=page}`), or its level does (`pageBreakBefore`). */
export function startsPage(node: Heading, look: DocLook): boolean {
  return node.data?.attributes?.values['break'] === 'page' || node.depth <= look.breakLevel;
}

/** How many levels a `::toc{depth=2}` lists. */
export function tocDepth(value: string | undefined, otherwise: number): number {
  const depth = Number(value);
  return value !== undefined && Number.isInteger(depth) && depth >= 1 && depth <= 6 ? depth : otherwise;
}
