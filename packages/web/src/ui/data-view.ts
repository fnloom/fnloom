/**
 * The data viewer's rows (`UiDataView`): a JSON value flattened into the rows that show, given which branches are
 * open. Each row has its depth, its key (or the label a type gives it), a one-line preview, how its value reads (text,
 * long text folded, a link, a date, an id, a number, yes/no, nothing) and its path (`items[2].name`) to copy. An array
 * of like objects shows as a small table; large branches page their entries; a search narrows the rows to its matches
 * and the branches on the way to them. Pure and free of the hub, so it is tested alone and renderers can use it.
 */

/** A value's place: keys and indexes from the root. */
export type DataPath = readonly (string | number)[];

/** What a type says about a field: its label and what it is for. */
export interface DataField {
  readonly label?: string;
  readonly docs?: string;
}

/** Labels for the fields of the data, by path (from a known type); undefined where nothing is known. */
export type DataFields = (path: DataPath) => DataField | undefined;

/** What a value is. */
export type DataKind = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';

/** How a value reads in the viewer. */
export type DataLook = 'branch' | 'text' | 'long' | 'url' | 'email' | 'date' | 'id' | 'number' | 'boolean' | 'null';

/** One cell of a table row. */
export interface DataCell {
  readonly text: string;
  readonly look: DataLook;
  readonly href?: string | undefined;
  /** The whole value, when the cell shows it shortened (a tooltip). */
  readonly full?: string | undefined;
}

/** One row the viewer draws. */
export type DataRow =
  | {
    readonly kind: 'value';
    readonly id: string;
    readonly path: DataPath;
    readonly depth: number;
    /** The key or index it has in its parent; '' for the root. */
    readonly key: string;
    /** The type's label for it, when one is known; else ''. */
    readonly label: string;
    readonly docs: string;
    readonly type: DataKind;
    readonly look: DataLook;
    /** The value in one line (`text`, `12`, `{ 3 keys }`, a date as people read it). */
    readonly preview: string;
    /** A string's whole text (long text, folded until opened). */
    readonly text?: string | undefined;
    readonly href?: string | undefined;
    readonly branch: boolean;
    readonly open: boolean;
    readonly match: boolean;
    /** An open array of like objects, drawn as a table under the row. */
    readonly table?: DataTable | undefined;
  }
  | { readonly kind: 'more'; readonly id: string; readonly path: DataPath; readonly depth: number; readonly hidden: number };

/** An array of like objects as columns and rows. */
export interface DataTable {
  readonly columns: readonly { readonly key: string; readonly label: string; readonly docs: string }[];
  readonly rows: readonly { readonly index: number; readonly cells: readonly DataCell[] }[];
  /** Rows not shown yet ("Show more"). */
  readonly hidden: number;
}

/** Entries of an open branch (or rows of a table) shown before a "show more" row. */
export const DATA_PAGE = 100;
/** Text longer than this (or on more than one line) folds. */
export const LONG_TEXT = 160;
/** A table has at most this many columns; more, and the array shows as a tree. */
export const TABLE_COLUMNS = 8;

/** What the viewer shows: which paths are open, how many entries of each, which are trees rather than tables, the search. */
export interface DataState {
  readonly open: ReadonlySet<string>;
  /** Entries shown per branch path, beyond the first `DATA_PAGE`. */
  readonly shown: ReadonlyMap<string, number>;
  /** Arrays of like objects the person turned back into trees. */
  readonly trees?: ReadonlySet<string>;
  readonly search: string;
  readonly fields?: DataFields | undefined;
}

type Obj = Record<string, unknown>;
const isObject = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);

/** What a value is. */
export function dataKind(value: unknown): DataKind {
  if (value === null || value === undefined) { return 'null'; }
  if (Array.isArray(value)) { return 'array'; }
  if (isObject(value)) { return 'object'; }
  return typeof value === 'string' ? 'string' : typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'boolean' : 'string';
}

/** The path of a child: `a.b`, `a[2]`, and `a["odd key"]` for a key that isn't an identifier. */
export function pathText(path: DataPath): string {
  let out = '';
  for (const step of path) {
    if (typeof step === 'number') { out += `[${step}]`; } else if (/^[A-Za-z_$][\w$]*$/.test(step)) { out += out === '' ? step : `.${step}`; } else { out += `[${JSON.stringify(step)}]`; }
  }
  return out;
}

/** The value at a path, or undefined. */
export function dataAt(root: unknown, path: DataPath): unknown {
  let at: unknown = root;
  for (const step of path) {
    if (typeof step === 'number') { at = Array.isArray(at) ? at[step] : undefined; } else { at = isObject(at) ? at[step] : undefined; }
    if (at === undefined) { return undefined; }
  }
  return at;
}

const URL_RE = /^https?:\/\/[^\s"<>]+$/i;
const EMAIL_RE = /^[^\s@"<>]+@[^\s@"<>]+\.[a-z]{2,}$/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
/** An id the hub or a system made: `run_01J…`, a ULID, a UUID. */
const ID_RE = /^(?:[a-z][a-z0-9]{1,15}_[0-9A-Za-z]{8,}|[0-9A-HJKMNP-TV-Z]{26}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
/** A key whose number is a time in milliseconds (`createdAt`, `at`, `startedTime`). */
const TIME_KEY = /(?:At|^at|Time|^time|^when|Date)$/;
/** Milliseconds between 2001 and 2096: a plausible time. */
const isTimeMs = (n: number): boolean => Number.isInteger(n) && n > 978_307_200_000 && n < 4_000_000_000_000;

/** A date as people read it. */
function dateText(at: number): string {
  return new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** How a scalar reads: its look, its one-line text, its link and its whole text. */
export function scalarLook(value: unknown, key: string): { look: DataLook; preview: string; href?: string; text?: string } {
  if (value === null || value === undefined) { return { look: 'null', preview: 'null' }; }
  if (typeof value === 'boolean') { return { look: 'boolean', preview: String(value) }; }
  if (typeof value === 'number') {
    if (TIME_KEY.test(key) && isTimeMs(value)) { return { look: 'date', preview: dateText(value), text: String(value) }; }
    return { look: 'number', preview: String(value) };
  }
  // nothing else comes from JSON; anything that does reads as its kind
  if (typeof value !== 'string') { return { look: 'text', preview: typeof value }; }
  if (value.length > LONG_TEXT || value.includes('\n')) {
    const first = value.split('\n', 1)[0] ?? '';
    return { look: 'long', preview: first.length > LONG_TEXT ? `${first.slice(0, LONG_TEXT - 1)}…` : `${first}…`, text: value };
  }
  if (URL_RE.test(value)) { return { look: 'url', preview: value, href: value }; }
  if (EMAIL_RE.test(value)) { return { look: 'email', preview: value, href: `mailto:${value}` }; }
  if (ISO_RE.test(value) && !Number.isNaN(Date.parse(value))) { return { look: 'date', preview: value.length <= 10 ? value : dateText(Date.parse(value)), text: value }; }
  if (ID_RE.test(value)) { return { look: 'id', preview: value }; }
  return { look: 'text', preview: value };
}

/** A branch in one line: `[ 3 items ]`, `{ 2 keys }`. */
function branchPreview(value: unknown): string {
  if (Array.isArray(value)) { return value.length === 0 ? '[]' : `[ ${value.length.toLocaleString()} ${value.length === 1 ? 'item' : 'items'} ]`; }
  const n = isObject(value) ? Object.keys(value).length : 0;
  return n === 0 ? '{}' : `{ ${n.toLocaleString()} ${n === 1 ? 'key' : 'keys'} }`;
}

/** A value's children, as key and value. */
function childrenOf(value: unknown): (readonly [string | number, unknown])[] {
  if (Array.isArray(value)) { return value.map((item, i) => [i, item] as const); }
  return isObject(value) ? Object.entries(value) : [];
}

const isBranch = (value: unknown): boolean => (Array.isArray(value) ? value.length > 0 : isObject(value) && Object.keys(value).length > 0);

/**
 * The columns of an array that reads best as a table: two or more objects, at most `TABLE_COLUMNS` keys between them,
 * every key in at least half of them and every object sharing most of its keys; undefined for any other array.
 */
export function tableColumns(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length < 2 || !value.every(isObject)) { return undefined; }
  const counts = new Map<string, number>();
  for (const item of value) { for (const key of Object.keys(item)) { counts.set(key, (counts.get(key) ?? 0) + 1); } }
  if (counts.size === 0 || counts.size > TABLE_COLUMNS) { return undefined; }
  if ([...counts.values()].some((n) => n * 2 < value.length)) { return undefined; }
  return [...counts.keys()];
}

/** A table cell: a scalar as it reads, a branch as its one line. */
function cellOf(value: unknown, key: string): DataCell {
  if (value === undefined) { return { text: '', look: 'null' }; }
  if (isBranch(value) || Array.isArray(value) || isObject(value)) { return { text: branchPreview(value), look: 'branch', full: JSON.stringify(value) }; }
  const look = scalarLook(value, key);
  return { text: look.preview, look: look.look, href: look.href, full: look.text ?? (look.preview.length > 40 ? look.preview : undefined) };
}

/** Whether a key or a scalar value has the search words (lowercased). */
function hits(key: string, value: unknown, search: string): boolean {
  if (search === '') { return false; }
  if (key.toLowerCase().includes(search)) { return true; }
  return !isBranch(value) && !Array.isArray(value) && !isObject(value) && String(value).toLowerCase().includes(search);
}

/** The path texts of every value whose key or value has the search words, and of every branch on the way to one. */
export function searchPaths(root: unknown, search: string): { matches: Set<string>; ways: Set<string> } {
  const needle = search.trim().toLowerCase();
  const matches = new Set<string>();
  const ways = new Set<string>();
  if (needle === '') { return { matches, ways }; }
  const walk = (value: unknown, key: string, path: (string | number)[]): boolean => {
    let found = hits(key, value, needle);
    if (found) { matches.add(pathText(path)); }
    for (const [childKey, child] of childrenOf(value)) {
      if (walk(child, String(childKey), [...path, childKey])) { found = true; }
    }
    if (found) { ways.add(pathText(path)); }
    return found;
  };
  walk(root, '', []);
  return { matches, ways };
}

/** How many values a value holds (itself and everything in it), counting no further than `cap`. */
export function dataSize(root: unknown, cap = 10_000): number {
  let count = 0;
  const walk = (value: unknown): void => {
    if (count >= cap) { return; }
    count++;
    for (const [, child] of childrenOf(value)) { walk(child); }
  };
  walk(root);
  return count;
}

/** The path texts of every branch down to `depth` levels (the root is level 0), to open them all at once. */
export function openTo(root: unknown, depth: number): Set<string> {
  const paths = new Set<string>(['']);
  const walk = (value: unknown, path: (string | number)[], level: number): void => {
    if (level >= depth || !isBranch(value)) { return; }
    paths.add(pathText(path));
    for (const [key, child] of childrenOf(value)) { walk(child, [...path, key], level + 1); }
  };
  walk(root, [], 0);
  return paths;
}

/** What opens first: the root, and its branches too when the data is small. */
export function firstOpen(root: unknown): Set<string> {
  return dataSize(root, 201) <= 200 ? openTo(root, 2) : new Set(['']);
}

/** The rows that show for a value. A search shows only its matches and the branches on the way to them, open. */
export function dataRows(root: unknown, state: DataState): DataRow[] {
  const searching = state.search.trim() !== '';
  const found = searchPaths(root, state.search);
  const rows: DataRow[] = [];
  const walk = (value: unknown, key: string, path: (string | number)[], depth: number): void => {
    const id = pathText(path);
    if (searching && !found.ways.has(id)) { return; }
    const field = path.length === 0 ? undefined : state.fields?.(path);
    const branch = isBranch(value);
    const open = branch && (searching || state.open.has(id));
    const type = dataKind(value);
    const columns = open && !searching && state.trees?.has(id) !== true ? tableColumns(value) : undefined;
    const base = { kind: 'value' as const, id, path, depth, key, label: field?.label ?? '', docs: field?.docs ?? '', type, branch, open, match: found.matches.has(id) };
    if (Array.isArray(value) || isObject(value)) {
      const table = columns === undefined || !Array.isArray(value) ? undefined : tableOf(value, columns, path, state);
      rows.push({ ...base, look: 'branch', preview: branchPreview(value), table });
      if (!open || table !== undefined) { return; }
      const children = childrenOf(value);
      const limit = searching ? children.length : state.shown.get(id) ?? DATA_PAGE;
      for (const [childKey, child] of children.slice(0, limit)) { walk(child, String(childKey), [...path, childKey], depth + 1); }
      if (children.length > limit) { rows.push({ kind: 'more', id: `${id}…`, path, depth: depth + 1, hidden: children.length - limit }); }
      return;
    }
    rows.push({ ...base, ...scalarLook(value, key) });
  };
  walk(root, '', [], 0);
  return rows;
}

/** An array of like objects as its table, paged like a branch. */
function tableOf(items: readonly unknown[], columns: readonly string[], path: readonly (string | number)[], state: DataState): DataTable {
  const limit = state.shown.get(pathText(path)) ?? DATA_PAGE;
  return {
    columns: columns.map((key) => {
      const field = state.fields?.([...path, 0, key]);
      return { key, label: field?.label ?? key, docs: field?.docs ?? '' };
    }),
    rows: items.slice(0, limit).map((item, index) => ({ index, cells: columns.map((key) => cellOf(isObject(item) ? item[key] : undefined, key)) })),
    hidden: Math.max(0, items.length - limit),
  };
}

/** Parse JSON text (or JSON Lines, as an array of their lines), or say why it doesn't read. */
export function parseData(text: string, lines = false): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly problem: string } {
  try {
    const value: unknown = lines ? text.split(/\r?\n/).filter((line) => line.trim() !== '').map((line): unknown => JSON.parse(line)) : JSON.parse(text);
    return { ok: true, value };
  } catch (error) {
    return { ok: false, problem: error instanceof Error ? error.message : String(error) };
  }
}

/** A value as indented JSON text, for Source and for copying; `undefined` reads as nothing at all. */
export function dataText(value: unknown): string {
  if (value === undefined) { return ''; }
  return JSON.stringify(value, null, 2);
}
