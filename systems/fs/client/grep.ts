/**
 * What the grep card shows, worked out from its run so the component only draws: the matching lines grouped by file
 * (each path shown once, relative to the folder every match is under), the matched text of each line marked, the
 * marks laid over the highlighter's colours, and whether the search stopped at its limit. Pure and browser-safe.
 */
import type { CodeToken, CodeTokenKind } from '@fnloom/sdk';

/** One matching line, as `fs/grep` gives it. */
export interface GrepMatch {
  readonly path: string;
  readonly line: number;
  readonly text: string;
}

/** A matching line in a file's group. */
export interface GrepLine {
  readonly line: number;
  readonly text: string;
  /** Where the pattern matched in it, as [start, end) character offsets, in order and not overlapping. */
  readonly hits: readonly (readonly [number, number])[];
}

/** One file's matching lines. */
export interface GrepFile {
  /** The path as given (absolute), which names the file uniquely. */
  readonly path: string;
  /** The folder it is in, relative to the folder every match is under ('' when it is right there). */
  readonly folder: string;
  readonly name: string;
  readonly lines: readonly GrepLine[];
  /** The highlighter's language for it, by its name ('text' when its name says nothing). */
  readonly language: string;
}

/** The whole search, grouped. */
export interface GrepGroups {
  /** The folder every match is under, shown once ('' when they share none). */
  readonly base: string;
  readonly files: readonly GrepFile[];
  /** How many matching lines came back. */
  readonly total: number;
  /** Matching lines in sensitive files left out. */
  readonly hidden: number;
  /** The most it gives, when it stopped there (there may be more); undefined when it found them all. */
  readonly stoppedAt: number | undefined;
}

/** The most matches one search gives when no `limit` is set (fs's `FS_GREP_LIMIT` default). */
export const GREP_DEFAULT_LIMIT = 200;
/** Past this many marks on one line the rest of it is left unmarked (a pattern like `.` would mark every letter). */
const MOST_HITS = 50;
/** A group holding a repeat that is itself repeated: the shape that can backtrack for ages. */
const NESTED_REPEAT = /\([^)]*[+*}][^)]*\)\s*[+*{]/;

/** Compile the search's pattern for marking, as fs/grep does (`new RegExp(pattern)`, no flags); undefined when it can't. */
export function patternOf(pattern: string | undefined): RegExp | undefined {
  if (pattern === undefined || pattern === '') { return undefined; }
  // a repeat of a repeat (`(a+)+`) can take ages on one line; the server matched it with a time limit, the page has none
  if (NESTED_REPEAT.test(pattern)) { return undefined; }
  try {
    return new RegExp(pattern, 'g');
  } catch {
    return undefined;
  }
}

/** Where `pattern` matches in a line: [start, end) offsets, empty matches skipped. */
export function hitsIn(text: string, pattern: RegExp | undefined): Array<[number, number]> {
  if (pattern === undefined) { return []; }
  const global = pattern.global ? pattern : new RegExp(pattern.source, `${pattern.flags}g`);
  global.lastIndex = 0;
  const out: Array<[number, number]> = [];
  for (let found = global.exec(text); found !== null && out.length < MOST_HITS; found = global.exec(text)) {
    if (found[0] === '') {
      global.lastIndex++;
      if (global.lastIndex > text.length) { break; }
      continue;
    }
    out.push([found.index, found.index + found[0].length]);
  }
  return out;
}

/** The folder every path is under (forward slashes, no trailing slash); '' when they share none. One file's is its folder. */
export function commonFolder(paths: readonly string[]): string {
  const folders = paths.map((path) => path.replaceAll('\\', '/').split('/').slice(0, -1));
  const first = folders[0];
  if (first === undefined) { return ''; }
  let shared = first.length;
  for (const parts of folders) {
    let i = 0;
    while (i < shared && i < parts.length && parts[i] === first[i]) { i++; }
    shared = i;
  }
  return first.slice(0, shared).join('/');
}

/** Extensions whose language goes by another name (the rest are the highlighter's own names or aliases: ts, py, go). */
const EXTENSION_LANGUAGE: Readonly<Record<string, string>> = {
  mjs: 'js', cjs: 'js', mts: 'ts', cts: 'ts', h: 'c', hpp: 'cpp', cc: 'cpp', yml: 'yaml', htm: 'html', txt: 'text', log: 'text',
  svg: 'xml', jsonl: 'json', ps1: 'powershell', bat: 'bat', cmd: 'bat', zsh: 'sh', bash: 'sh', env: 'dotenv',
};

/** The highlighter's language for a file, by its name ('text' when its name says nothing). */
export function languageOf(name: string): string {
  const lower = name.toLowerCase();
  if (lower === 'dockerfile') { return 'dockerfile'; }
  if (lower === 'makefile') { return 'make'; }
  const dot = lower.lastIndexOf('.');
  if (dot <= 0) { return 'text'; }
  const extension = lower.slice(dot + 1);
  return EXTENSION_LANGUAGE[extension] ?? extension;
}

/**
 * Group a search's matching lines by file, in the order the files first came, each file's lines by line number, every
 * path shown relative to the folder all of them are under. `limit` is the search's own (`args.limit`), else the
 * default; a search that gave that many (with the hidden ones) stopped there.
 */
export function groupMatches(
  matches: readonly GrepMatch[], options: { readonly pattern?: string | undefined; readonly limit?: number | undefined; readonly hidden?: number | undefined } = {},
): GrepGroups {
  const pattern = patternOf(options.pattern);
  const byPath = new Map<string, GrepMatch[]>();
  for (const match of matches) {
    const lines = byPath.get(match.path);
    if (lines === undefined) { byPath.set(match.path, [match]); } else { lines.push(match); }
  }
  const paths = [...byPath.keys()];
  const base = commonFolder(paths);
  const files = paths.map((path): GrepFile => {
    const parts = path.replaceAll('\\', '/').split('/');
    const name = parts.at(-1) ?? path;
    const inside = parts.slice(0, -1).join('/');
    const folder = base === '' ? inside : inside.slice(base.length).replace(/^\//, '');
    const lines = [...(byPath.get(path) ?? [])].sort((a, b) => a.line - b.line).map((m) => ({ line: m.line, text: m.text, hits: hitsIn(m.text, pattern) }));
    return { path, folder, name, lines, language: languageOf(name) };
  });
  const hidden = options.hidden ?? 0;
  const limit = options.limit ?? GREP_DEFAULT_LIMIT;
  return { base, files, total: matches.length, hidden, stoppedAt: matches.length > 0 && matches.length + hidden >= limit ? limit : undefined };
}

/** A run of a line's text to draw: its colour and whether the pattern matched it. */
export interface MarkedPiece {
  readonly kind: CodeTokenKind;
  readonly text: string;
  readonly hit: boolean;
}

/** Lay a line's match marks over its highlighted tokens, splitting tokens where a mark starts or ends. */
export function markTokens(tokens: readonly CodeToken[], hits: readonly (readonly [number, number])[]): MarkedPiece[] {
  const out: MarkedPiece[] = [];
  const push = (kind: CodeTokenKind, text: string, hit: boolean): void => {
    if (text === '') { return; }
    const last = out.at(-1);
    if (last !== undefined && last.kind === kind && last.hit === hit) { out[out.length - 1] = { kind, text: last.text + text, hit }; } else { out.push({ kind, text, hit }); }
  };
  let at = 0;
  for (const token of tokens) {
    const end = at + token.text.length;
    let from = at;
    while (from < end) {
      // the mark covering `from`, else the next one to start inside this token
      const covering = hits.find(([s, e]) => s <= from && from < e);
      const next = hits.find(([s]) => s > from);
      const stop = covering !== undefined ? Math.min(covering[1], end) : Math.min(next?.[0] ?? end, end);
      push(token.kind, token.text.slice(from - at, stop - at), covering !== undefined);
      from = stop;
    }
    at = end;
  }
  return out;
}

/** A count with its noun: "1 match", "3 matches". */
export function counted(n: number, one: string, many: string): string {
  return `${String(n)} ${n === 1 ? one : many}`;
}

/** The card's one-line summary: "12 matches in 4 files", "No matches". */
export function grepSummary(groups: Pick<GrepGroups, 'total' | 'files'>): string {
  if (groups.total === 0) { return 'No matches'; }
  return `${counted(groups.total, 'match', 'matches')} in ${counted(groups.files.length, 'file', 'files')}`;
}

/** Which files start open: all of them when the matches are few, else the first few. */
export function openAtFirst(files: readonly GrepFile[], few = 40, first = 3): Set<string> {
  const total = files.reduce((n, file) => n + file.lines.length, 0);
  return new Set((total <= few ? files : files.slice(0, first)).map((file) => file.path));
}
