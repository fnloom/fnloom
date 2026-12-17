/**
 * A plain line diff the chat draws itself when no system renderer can draw a change (a diff attachment whose build
 * failed to load, or whose data doesn't fit the build's type): from the `before` and `after` texts the data carries,
 * with its counts for the one-line summary of a collapsed card. Pure, so the card only draws.
 */
import type { Json } from '@fnloom/core';

/** One line of a plain diff. */
export interface PlainLine {
  readonly kind: 'same' | 'added' | 'removed';
  readonly text: string;
}

/** A run of lines to show, or a count of unchanged lines left out between them. */
export type PlainBlock = { readonly kind: 'lines'; readonly lines: readonly PlainLine[] } | { readonly kind: 'gap'; readonly count: number };

/** What a change's data holds: a file's text before and after, and its path when it says. */
export interface ChangeData {
  readonly before: string;
  readonly after: string;
  readonly path?: string;
}

/** Past this many changed lines (after the common start and end), the diff shows the old lines then the new ones. */
const MYERS_LIMIT = 4000;

/** The data of a change, when it has `before` and `after` texts (as the fs diff attachment's does). */
export function changeData(data: Json): ChangeData | undefined {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) { return undefined; }
  const { before, after, path } = data;
  if (typeof before !== 'string' || typeof after !== 'string') { return undefined; }
  return { before, after, ...(typeof path === 'string' ? { path } : {}) };
}

/** Text as lines, without an empty last line after a final newline. */
export function splitLines(text: string): string[] {
  if (text === '') { return []; }
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') { lines.pop(); }
  return lines;
}

/** The lines of a change: the common start and end kept as they are, the middle diffed (Myers). */
export function plainDiff(before: string, after: string): PlainLine[] {
  const a = splitLines(before);
  const b = splitLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) { start += 1; }
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) { end += 1; }
  const head = a.slice(0, start).map((text): PlainLine => ({ kind: 'same', text }));
  const tail = a.slice(a.length - end).map((text): PlainLine => ({ kind: 'same', text }));
  const midA = a.slice(start, a.length - end);
  const midB = b.slice(start, b.length - end);
  const middle = midA.length + midB.length > MYERS_LIMIT
    ? [...midA.map((text): PlainLine => ({ kind: 'removed', text })), ...midB.map((text): PlainLine => ({ kind: 'added', text }))]
    : myers(midA, midB);
  return [...head, ...middle, ...tail];
}

/** The shortest edit script from `a` to `b`. */
function myers(a: readonly string[], b: readonly string[]): PlainLine[] {
  const max = a.length + b.length;
  const offset = max + 1;
  const v = new Array<number>(2 * max + 3).fill(0);
  const trace: number[][] = [];
  for (let d = 0, done = false; d <= max && !done; d += 1) {
    trace.push([...v]);
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0));
      let x = down ? (v[offset + k + 1] ?? 0) : (v[offset + k - 1] ?? 0) + 1;
      let y = x - k;
      while (x < a.length && y < b.length && a[x] === b[y]) { x += 1; y += 1; }
      v[offset + k] = x;
      if (x >= a.length && y >= b.length) { done = true; break; }
    }
  }
  const out: PlainLine[] = [];
  let x = a.length;
  let y = b.length;
  for (let d = trace.length - 1; d >= 0; d -= 1) {
    const vd = trace[d] ?? [];
    const k = x - y;
    const down = k === -d || (k !== d && (vd[offset + k - 1] ?? 0) < (vd[offset + k + 1] ?? 0));
    const prevK = down ? k + 1 : k - 1;
    const prevX = vd[offset + prevK] ?? 0;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { x -= 1; y -= 1; out.push({ kind: 'same', text: a[x] ?? '' }); }
    if (d === 0) { break; }
    if (down) { y -= 1; out.push({ kind: 'added', text: b[y] ?? '' }); } else { x -= 1; out.push({ kind: 'removed', text: a[x] ?? '' }); }
  }
  return out.reverse();
}

/** How many lines were added and removed. */
export function plainStats(lines: readonly PlainLine[]): { added: number; removed: number } {
  return { added: lines.filter((l) => l.kind === 'added').length, removed: lines.filter((l) => l.kind === 'removed').length };
}

/** The changed lines with `context` unchanged lines around each; the unchanged runs between are counted, not shown. */
export function plainBlocks(lines: readonly PlainLine[], context = 3): PlainBlock[] {
  const keep = lines.map((line) => line.kind !== 'same');
  lines.forEach((line, i) => {
    if (line.kind === 'same') { return; }
    for (let j = Math.max(0, i - context); j <= Math.min(lines.length - 1, i + context); j += 1) { keep[j] = true; }
  });
  const blocks: PlainBlock[] = [];
  let run: PlainLine[] = [];
  let gap = 0;
  for (const [i, line] of lines.entries()) {
    if (keep[i] === true) {
      if (gap > 0) { blocks.push({ kind: 'gap', count: gap }); gap = 0; }
      run.push(line);
    } else {
      if (run.length > 0) { blocks.push({ kind: 'lines', lines: run }); run = []; }
      gap += 1;
    }
  }
  if (run.length > 0) { blocks.push({ kind: 'lines', lines: run }); }
  if (gap > 0) { blocks.push({ kind: 'gap', count: gap }); }
  return blocks;
}

/**
 * The lines of the file as it is now that a change touched, first to last (1-based), for "Open in files": from the
 * texts' common start and end, so it is cheap on any size. Undefined when nothing is left to point at (the file
 * emptied) or nothing changed.
 */
export function changedLines(before: string, after: string): { start: number; end: number } | undefined {
  const a = splitLines(before);
  const b = splitLines(after);
  if (b.length === 0) { return undefined; }
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) { start += 1; }
  if (start === a.length && start === b.length) { return undefined; }
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) { end += 1; }
  // only lines removed: the line now where they were
  const first = Math.min(start + 1, b.length);
  return { start: first, end: Math.max(first, b.length - end) };
}

/**
 * A change's card title split into what was done and the file (`Edited src/a.ts` → `Edited`, `src/a.ts`), when the
 * title ends with the file's path as its root names it; else the title, then the file's name when it doesn't say it.
 */
export function changeTitle(title: string, path: string | undefined): { verb: string; file: string } {
  const match = /^(\S+)\s+(.+)$/.exec(title);
  const slashed = (text: string) => text.replace(/\\/g, '/');
  if (match?.[1] !== undefined && match[2] !== undefined && path !== undefined && slashed(path).endsWith(slashed(match[2]))) { return { verb: match[1], file: match[2] }; }
  // a title that doesn't name the file ("Edited plan"): the file's name after it
  const name = path === undefined ? undefined : slashed(path).split('/').pop();
  return name === undefined || name === '' || title.endsWith(name) ? { verb: '', file: title } : { verb: title, file: name };
}
