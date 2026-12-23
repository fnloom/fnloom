/**
 * Other tools' spellings of our directives, read as ours: `::: note`, `::: warning A title` (VitePress),
 * `::: {.callout-note title="A title"}` (Pandoc, Quarto), containers nested with the same number of colons,
 * `[text]{.smallcaps}` spans, `\newpage`, citations as Pandoc writes them (`[@smith04, p. 3]`) and an equation's id after
 * its closing `$$`. The source is rewritten line by line before it is parsed, and positions in
 * the tree are mapped back, so what is kept is never changed. Each rewrite leaves a note the check shows as a warning
 * with the form to write. A source with nothing to rewrite is parsed as it is.
 */
import type { Nodes } from 'mdast';
import { CALLOUTS } from '../../shared/deck-look.ts';
import { readAttributes } from './attributes.ts';
import { CONTAINER_NAMES, LEAF_NAMES } from './directives.ts';

/** Something the check says about how a directive is written. */
export interface SyntaxNote {
  readonly severity: 'error' | 'warning';
  readonly line: number;
  readonly message: string;
}

/** One replaced piece of the source. */
interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** A source as it is parsed, with the way back to where things stood. */
export interface Spelled {
  readonly source: string;
  readonly notes: readonly SyntaxNote[];
  /** Move a tree's offsets back to the source as it was written. */
  restore(tree: Nodes): void;
}

/** Names other tools use, and ours. */
const ALIASES: Readonly<Record<string, string>> = {
  info: 'note', details: 'note', hint: 'tip', success: 'tip', danger: 'caution', error: 'caution', 'page-break': 'pagebreak', newpage: 'pagebreak', 'column-break': 'colbreak', contents: 'toc',
};

function ourName(written: string): string {
  const bare = written.toLowerCase().replace(/^(?:callout|admonition)-/, '');
  const alias = ALIASES[bare] ?? bare;
  return CONTAINER_NAMES.includes(alias) || LEAF_NAMES.includes(alias) ? alias : written;
}

/** A directive's opening as it was written. */
interface Opening {
  readonly name: string;
  /** The label with its brackets, and the braces with their attributes, as they go after the name. */
  readonly rest: string;
}

/** Read what follows an opening's colons; undefined when it isn't one. */
function readOpening(text: string): Opening | undefined {
  const braces = /^\{([^{}]*)\}\s*:*$/.exec(text);
  if (braces !== null) {
    const inside = braces[1] ?? '';
    const classes = readAttributes(inside)?.classes ?? [];
    const named = classes.find((one) => CONTAINER_NAMES.includes(ourName(one)) || LEAF_NAMES.includes(ourName(one))) ?? classes[0];
    if (named === undefined) { return undefined; }
    const left = inside.replace(`.${named}`, '').replace(/\s+/g, ' ').trim();
    return { name: ourName(named), rest: left === '' ? '' : `{${left}}` };
  }
  const plain = /^([A-Za-z][\w-]*)\s*(\[[^\]]*\])?\s*(\{[^{}]*\})?\s*:*$/.exec(text);
  if (plain !== null) { return { name: ourName(plain[1] ?? ''), rest: `${plain[2] ?? ''}${plain[3] ?? ''}` }; }
  // VitePress: the words after a callout's name are its title
  const titled = /^([A-Za-z][\w-]*)\s+([^{}[\]]+?)\s*(\{[^{}]*\})?$/.exec(text);
  const name = ourName(titled?.[1] ?? '');
  return titled !== null && CALLOUTS.some((one) => one === name) ? { name, rest: `[${titled[2] ?? ''}]${titled[3] ?? ''}` } : undefined;
}

/** A container found in the source. */
interface Fence {
  readonly line: number;
  readonly start: number;
  readonly end: number;
  readonly indent: string;
  readonly open: number;
  readonly opening: Opening;
  readonly children: Fence[];
  close?: { readonly start: number; readonly end: number; readonly indent: string; readonly count: number };
}

/** How many colons a container needs: one more than what it holds. */
function needed(fence: Fence): number {
  return Math.max(3, ...fence.children.map((child) => needed(child) + 1));
}

function* fencesOf(fences: readonly Fence[]): Generator<Fence> {
  for (const fence of fences) { yield fence; yield* fencesOf(fence.children); }
}

/** Whether the colons already nest as the parser reads them. */
function nests(fence: Fence): boolean {
  return (fence.close === undefined || fence.close.count >= fence.open)
    && [...fencesOf(fence.children)].every((inner) => inner.open < fence.open && (inner.close === undefined || inner.close.count < fence.open));
}

/** What might be another spelling, tested before anything is parsed. */
const MAYBE = /^[ \t]*:{3,}|\]\{[^{}\n]+\}|^[ \t]*\\(?:newpage|pagebreak)[ \t]*$|^[ \t]*::(?:page-break|newpage|column-break|contents)\b|\[@[^\s\]]/m;
/** What a bracketed span may be, by its class. */
const SPAN_CLASSES: Readonly<Record<string, string>> = { mark: 'mark', highlight: 'mark', kbd: 'kbd' };
/** A citation as Pandoc writes it; read only where the front matter has sources. */
const CITED = /(?<![\]!\\\w])\[(@[^\s\][@,;]+(?:[^\][\n]*))\](?![[(])/g;
const SPAN = /(?<![\]!\\\w])\[([^[\]\n]+)\]\{([^{}\n]+)\}/g;

/** An equation whose closing `$$` carries its braces, as Quarto writes it: Markdown wouldn't end the equation there. */
const CLOSED_WITH_ID = /^[ \t]*\$\$[ \t]*\{[^{}\n]+\}[ \t]*\r?$/m;

/** Move the braces after an equation's closing `$$` to its opening one. */
function equationIds(source: string): Spelled {
  if (!CLOSED_WITH_ID.test(source)) { return { source, notes: [], restore: () => undefined }; }
  const edits: Edit[] = [];
  const notes: SyntaxNote[] = [];
  let at = 0;
  let fence: string | undefined;
  let opened: { end: number; line: number; bare: boolean } | undefined;
  for (const [index, text] of source.split('\n').entries()) {
    const start = at;
    const line = text.replace(/\r$/, '');
    at += text.length + 1;
    const marks = /^[ \t]*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence !== undefined) { if (marks?.startsWith(fence) === true) { fence = undefined; } continue; }
    if (opened === undefined && marks !== undefined) { fence = marks; continue; }
    const math = /^[ \t]*\$\$[ \t]*(\{[^{}]+\})?[ \t]*$/.exec(line);
    if (math === null) { continue; }
    if (opened === undefined) { opened = { end: start + line.length, line: index + 1, bare: math[1] === undefined }; continue; }
    if (math[1] !== undefined && opened.bare) {
      edits.push({ start: opened.end, end: opened.end, text: ` ${math[1]}` }, { start: start + line.indexOf('$$') + 2, end: start + line.length, text: '' });
      notes.push({ severity: 'warning', line: index + 1, message: `The ${math[1]} after the equation's closing $$ is read as if it stood after the opening one: write it there ($$ ${math[1]}), where every Markdown reader ends the equation.` });
    }
    opened = undefined;
  }
  return edited(source, edits, notes);
}

/** Read a source's other spellings as ours. `verbatim` gives the ranges of a source that are code, maths or HTML, where nothing is read. */
export function normaliseSpellings(written: string, verbatim: (source: string) => ReadonlyArray<readonly [number, number]>): Spelled {
  const equations = equationIds(written);
  const rest = otherSpellings(equations.source, () => verbatim(equations.source));
  return { source: rest.source, notes: [...equations.notes, ...rest.notes], restore: (tree) => { rest.restore(tree); equations.restore(tree); } };
}

function otherSpellings(source: string, verbatim: () => ReadonlyArray<readonly [number, number]>): Spelled {
  if (!MAYBE.test(source)) { return { source, notes: [], restore: () => undefined }; }
  const skip = verbatim();
  const skipped = (at: number) => skip.some(([from, to]) => at >= from && at < to);
  const notes: SyntaxNote[] = [];
  const edits: Edit[] = [];
  const roots: Fence[] = [];
  const stack: Fence[] = [];
  const strays: Array<{ start: number; end: number; line: number }> = [];
  let directives = 0;
  let at = 0;
  for (const [index, text] of source.split('\n').entries()) {
    const start = at;
    const written = text.replace(/\r$/, '');
    const end = start + written.length;
    at += text.length + 1;
    const line = index + 1;
    if (skipped(start + (/^[ \t]*/.exec(written)?.[0].length ?? 0))) { continue; }
    if (/^[ \t]*\\(?:newpage|pagebreak)[ \t]*$/.test(written)) {
      edits.push({ start, end, text: '::pagebreak' });
      notes.push({ severity: 'warning', line, message: `${written.trim()} is read as ::pagebreak: write it that way.` });
      continue;
    }
    const leaf = /^([ \t]*)::([A-Za-z][\w-]*)((?:\[[^\]]*\])?(?:\{[^{}]*\})?)[ \t]*$/.exec(written);
    if (leaf !== null) {
      const name = ourName(leaf[2] ?? '');
      if (name !== leaf[2] && LEAF_NAMES.includes(name)) {
        edits.push({ start, end, text: `${leaf[1] ?? ''}::${name}${leaf[3] ?? ''}` });
        notes.push({ severity: 'warning', line, message: `::${leaf[2] ?? ''} is read as ::${name}: write it that way.` });
      }
      continue;
    }
    const fence = /^([ \t]*)(:{3,})[ \t]*(.*?)[ \t]*$/.exec(written);
    if (fence === null) { continue; }
    const [, indent = '', colons = '', after = ''] = fence;
    if (after === '') {
      // the container opened with as many colons, else the innermost one
      const same = stack.findLastIndex((one) => one.open === colons.length);
      const which = same >= 0 ? same : stack.length - 1;
      const closed = stack[which];
      if (closed === undefined) { strays.push({ start, end, line }); continue; }
      stack.length = which;
      closed.close = { start, end, indent, count: colons.length };
      continue;
    }
    const opening = readOpening(after);
    if (opening === undefined) { continue; }
    directives += 1;
    if (LEAF_NAMES.includes(opening.name)) {
      edits.push({ start, end, text: `${indent}::${opening.name}${opening.rest}` });
      notes.push({ severity: 'warning', line, message: `${written.trim()} is read as ::${opening.name}, which has two colons and no closing line: write it that way.` });
      continue;
    }
    const found: Fence = { line, start, end, indent, open: colons.length, opening, children: [] };
    (stack.at(-1)?.children ?? roots).push(found);
    stack.push(found);
    if (written.trim() !== `${colons}${opening.name}${opening.rest}`) {
      const canonical = `:::${opening.name}${opening.rest}`;
      notes.push({ severity: 'warning', line, message: `"${written.trim()}" is read as ${canonical}: write it that way.` });
    }
  }
  const bad = roots.filter((root) => ![root, ...fencesOf(root.children)].every(nests));
  for (const fence of fencesOf(roots)) {
    if (fence.close === undefined) { notes.push({ severity: 'error', line: fence.line, message: `:::${fence.opening.name} is never closed, so it takes in everything after it: end it with a line of ${':'.repeat(fence.open)}.` }); }
  }
  const colonsOf = new Map<Fence, number>(bad.flatMap((root) => [root, ...fencesOf(root.children)].map((fence) => [fence, needed(fence)] as const)));
  for (const root of bad) {
    notes.push({ severity: 'warning', line: root.line, message: `:::${root.opening.name} holds another container with as many colons: give the outer one more (:::: around :::).` });
  }
  for (const fence of fencesOf(roots)) {
    const count = colonsOf.get(fence);
    const colons = ':'.repeat(count ?? fence.open);
    const opened = `${fence.indent}${colons}${fence.opening.name}${fence.opening.rest}`;
    if (opened !== source.slice(fence.start, fence.end)) { edits.push({ start: fence.start, end: fence.end, text: opened }); }
    if (count !== undefined && fence.close !== undefined) { edits.push({ start: fence.close.start, end: fence.close.end, text: `${fence.close.indent}${colons}` }); }
  }
  // a closing line with nothing to close is text in a document without containers, and a slip in one with them
  if (directives > 0) {
    for (const stray of strays) {
      edits.push({ start: stray.start, end: stray.end, text: '' });
      notes.push({ severity: 'warning', line: stray.line, message: 'This ::: line closes nothing: remove it.' });
    }
  }
  for (const match of source.matchAll(SPAN)) {
    const attributes = readAttributes(match[2] ?? '');
    if (attributes === undefined || skipped(match.index)) { continue; }
    const named = attributes.classes.map((one) => SPAN_CLASSES[one]).find((one) => one !== undefined);
    const plain = attributes.classes.includes('smallcaps') || attributes.values['color'] !== undefined || attributes.values['size'] !== undefined;
    if (named === undefined && !plain) { continue; }
    const text = named === undefined ? `:span[${match[1] ?? ''}]{${match[2] ?? ''}}` : `:${named}[${match[1] ?? ''}]`;
    edits.push({ start: match.index, end: match.index + match[0].length, text });
    notes.push({ severity: 'warning', line: source.slice(0, match.index).split('\n').length, message: `${match[0]} is read as ${text}: write it that way.` });
  }
  if (/^---\r?\n(?:(?!---).*\n)*references:/.test(source)) {
    for (const match of source.matchAll(CITED)) {
      if (skipped(match.index)) { continue; }
      const text = `:cite[${(match[1] ?? '').replace(/(^|;\s*)@/g, '$1')}]`;
      edits.push({ start: match.index, end: match.index + match[0].length, text });
      notes.push({ severity: 'warning', line: source.slice(0, match.index).split('\n').length, message: `${match[0]} is read as ${text}: write it that way.` });
    }
  }
  return edited(source, edits, notes);
}

/** A source with its edits made, and the way back. */
function edited(source: string, edits: Edit[], notes: readonly SyntaxNote[]): Spelled {
  if (edits.length === 0) { return { source, notes, restore: () => undefined }; }
  // an edit inside another (a span in a fence's label) goes with the outer one
  const ordered = edits.sort((a, b) => a.start - b.start || b.end - a.end).filter((edit, index, all) => !all.slice(0, index).some((outer) => outer.end > edit.start));
  let out = '';
  let from = 0;
  const moved: Array<{ start: number; end: number; was: Edit }> = [];
  for (const edit of ordered) {
    out += source.slice(from, edit.start);
    moved.push({ start: out.length, end: out.length + edit.text.length, was: edit });
    out += edit.text;
    from = edit.end;
  }
  out += source.slice(from);
  const back = (offset: number): number => {
    const edit = moved.findLast((one) => one.start <= offset);
    if (edit === undefined) { return offset; }
    if (offset >= edit.end) { return edit.was.end + (offset - edit.end); }
    return Math.min(edit.was.end, edit.was.start + (offset - edit.start));
  };
  const restore = (node: Nodes): void => {
    if (node.position !== undefined) {
      for (const point of [node.position.start, node.position.end]) { if (point.offset !== undefined) { point.offset = back(point.offset); } }
    }
    if ('children' in node) { for (const child of node.children) { restore(child); } }
  };
  return { source: out, notes, restore };
}
