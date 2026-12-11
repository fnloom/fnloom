/**
 * The config kit's plain logic (`@fnloom/sdk/client-ui/state`), shared by its parts and a system's own config
 * component: problems by field path, how many fields differ from the saved config, absolute paths, durations and
 * sizes in a unit people read, a sealed secret's state, and the shapes a system's config actions answer for the
 * folder picker and the Check button.
 */
import { SECRET_KEPT, type Json } from '@fnloom/core';
import type { PartTone } from '../page-parts.ts';

export { SECRET_KEPT };

// ─── problems ─────────────────────────────────────────────────────────────────

/** Problems by the dot path of the field each is about (`roots.0.path`); `''` holds those about the whole config. */
export type ConfigProblems = Readonly<Record<string, readonly string[]>>;

/** A path as the kit keys it: `roots[0].path`, `roots/0/path` and `roots.0.path` all become `roots.0.path`. */
export function problemPath(path: string): string {
  return path.replace(/\[(\d+)\]/gu, '.$1').replaceAll('/', '.').replace(/^\.+|\.+$/gu, '');
}

/**
 * `validate`'s lines (`roots.0.path: must be absolute`) by field path. A line with no path, or whose path isn't one,
 * is kept under `''`.
 */
export function problemsByPath(lines: readonly string[]): ConfigProblems {
  const out: Record<string, string[]> = {};
  for (const line of lines) {
    const match = /^([\w$[\].-]+(?:\[\d+\])*):\s+(.+)$/su.exec(line);
    const path = match?.[1] === undefined ? '' : problemPath(match[1]);
    (out[path] ??= []).push(match?.[2] ?? line);
  }
  return out;
}

/** Merge problem maps (the kit's own checks and `validate`'s), each path's lines kept once. */
export function mergeProblems(...maps: readonly ConfigProblems[]): ConfigProblems {
  const out: Record<string, string[]> = {};
  for (const map of maps) {
    for (const [path, lines] of Object.entries(map)) {
      const kept = (out[path] ??= []);
      for (const line of lines) { if (!kept.includes(line)) { kept.push(line); } }
    }
  }
  return out;
}

/** The first problem at a field path, or `''` (what a field's `problem` prop takes). */
export function problemAt(problems: ConfigProblems, path: string): string {
  return problems[problemPath(path)]?.[0] ?? '';
}

/** Whether any problem is at a path or under it (`roots.0` has `roots.0.path`'s). */
export function hasProblemUnder(problems: ConfigProblems, path: string): boolean {
  const at = problemPath(path);
  return Object.entries(problems).some(([key, lines]) => lines.length > 0 && (key === at || key.startsWith(`${at}.`)));
}

/** How many problems there are in all. */
export function problemCount(problems: ConfigProblems): number {
  return Object.values(problems).reduce((sum, lines) => sum + lines.length, 0);
}

// ─── changes ──────────────────────────────────────────────────────────────────

/** Whether a value is a plain JSON object. */
function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * How many fields differ between the saved config and the draft, counted as people see them: each changed leaf (a text,
 * a number, a switch), each row added or removed from a list, each field added or cleared. `undefined` (nothing saved
 * yet) differs from a draft in each of the draft's leaves.
 */
export function countChanges(saved: unknown, draft: unknown): number {
  if (isObject(saved) || isObject(draft)) {
    const a = isObject(saved) ? saved : {};
    const b = isObject(draft) ? draft : {};
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    let count = 0;
    for (const key of keys) { count += countChanges(a[key], b[key]); }
    return count;
  }
  if (Array.isArray(saved) || Array.isArray(draft)) {
    const a: readonly unknown[] = Array.isArray(saved) ? saved : [];
    const b: readonly unknown[] = Array.isArray(draft) ? draft : [];
    let count = Math.abs(a.length - b.length);
    for (let at = 0; at < Math.min(a.length, b.length); at += 1) { count += countChanges(a[at], b[at]) > 0 ? 1 : 0; }
    return count;
  }
  return saved === draft ? 0 : 1;
}

// ─── paths ────────────────────────────────────────────────────────────────────

/** Whether a path is absolute on the machine the system runs on: `/home/ada`, `C:\Users\ada`, `C:/x` or `\\server\share`. */
export function isAbsolutePath(path: string): boolean {
  const text = path.trim();
  return text.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(text) || /^\\\\[^\\]+\\[^\\]+/u.test(text);
}

/** What is wrong with a folder path typed by hand, in words, or `''`. A relative path is never taken silently. */
export function pathProblem(path: string, options: { readonly required?: boolean } = {}): string {
  const text = path.trim();
  if (text === '') { return options.required === false ? '' : 'Pick a folder, or type its full path.'; }
  if (/^~([\\/]|$)/u.test(text)) { return 'Type the full path: ~ isn’t expanded here (for example /home/you/notes).'; }
  if (!isAbsolutePath(text)) { return `“${text}” is a relative path. Type the full path, starting with / (or a drive letter such as C:\\ on Windows).`; }
  return '';
}

/** A folder's last name (`/home/ada/notes` → `notes`, `C:\` → `C:`), to name a root after its folder. */
export function folderName(path: string): string {
  const parts = path.trim().split(/[\\/]+/u).filter((part) => part !== '');
  return parts.at(-1) ?? path.trim();
}

/** One folder a config action listed (`FolderList`). */
export interface FolderEntry {
  readonly name: string;
  /** Its absolute path. */
  readonly path: string;
}

/**
 * What a system's "list folders" config action answers, which the folder picker draws: the folder listed (`null` for
 * the top: the drives on Windows, `/` and the home folder elsewhere), the one above it (`null` at the top), and the
 * folders in it. Return exactly this shape from the action (declare it with `g.obj`), so the picker can browse.
 */
export interface FolderList {
  readonly path: string | null;
  readonly parent: string | null;
  readonly folders: readonly FolderEntry[];
  /** Why it couldn't be listed in full (no access), shown under the list. */
  readonly problem?: string | undefined;
}

/** What a system's "check a folder" config action answers, which the picker shows under the path. */
export interface PathCheck {
  readonly exists: boolean;
  readonly folder: boolean;
  /** Whether the system can write in it (false for a read-only folder or one it may not change). */
  readonly writable: boolean;
  /** Anything else worth saying (it is inside another root, it is the system's own folder). */
  readonly note?: string | undefined;
}

/** The picker's line about a checked path, and its tone. */
export function pathCheckWords(check: PathCheck, wantsWrite: boolean): { readonly tone: PartTone; readonly text: string } {
  if (!check.exists) { return { tone: 'danger', text: 'There is no folder there on this machine.' }; }
  if (!check.folder) { return { tone: 'danger', text: 'That is a file, not a folder.' }; }
  if (wantsWrite && !check.writable) { return { tone: 'warn', text: 'Found, but it can’t be written to: turn off Can change files, or pick another folder.' }; }
  return { tone: 'ok', text: check.note ?? (check.writable ? 'Found. It can be read and changed.' : 'Found. It can be read.') };
}

// ─── choices, checks and statuses ─────────────────────────────────────────────

/** One option of a `ConfigChoice`: its value, its words, and what choosing it does. */
export interface ConfigOption {
  readonly value: string;
  readonly label: string;
  readonly about?: string | undefined;
}


/** A connection's state, as a status chip says it. */
export type ConfigStatusKind = 'connected' | 'needs-sign-in' | 'error' | 'checking' | 'unchecked' | 'off';

/** The chip's words and tone for each state. */
export const STATUS_WORDS: Readonly<Record<ConfigStatusKind, { readonly word: string; readonly tone: PartTone }>> = {
  connected: { word: 'Connected', tone: 'ok' },
  'needs-sign-in': { word: 'Needs sign-in', tone: 'warn' },
  error: { word: 'Error', tone: 'danger' },
  checking: { word: 'Checking…', tone: 'accent' },
  unchecked: { word: 'Not checked', tone: 'neutral' },
  off: { word: 'Off', tone: 'neutral' },
};

/** What a Check button's action came back with: worked or not, in a short title and an optional line. */
export interface CheckOutcome {
  readonly ok: boolean;
  readonly title: string;
  readonly detail?: string | undefined;
  /** The status chip to show beside it (`connected` when it worked, `error` when not, unless said). */
  readonly status?: ConfigStatusKind | undefined;
  /**
   * The chip's own words for this outcome (`Ready`, `Found`, `3 models`), in place of the button's `success` or
   * `failure` words and the status's.
   */
  readonly label?: string | undefined;
}

/**
 * The words a Check button's chip says when it worked and when it didn't: a check that isn't of a connection (a test
 * program, the renderers, a price) says `Works` or `Ready` rather than `Connected`.
 */
export interface CheckWords {
  /** When it worked; `Connected` when left out. */
  readonly success?: string | undefined;
  /** When it didn't; `Error` when left out. */
  readonly failure?: string | undefined;
}

/**
 * The status chip for an outcome: its status (`connected` when it worked, `error` when not, unless it said), and its
 * words: the outcome's own `label`, else the button's `success` or `failure` words for a plain worked or failed,
 * else `''` (the status's own words).
 */
export function checkChip(outcome: CheckOutcome, words: CheckWords = {}): { readonly status: ConfigStatusKind; readonly label: string } {
  const status = outcome.status ?? (outcome.ok ? 'connected' : 'error');
  if (outcome.label !== undefined && outcome.label !== '') { return { status, label: outcome.label }; }
  if (outcome.ok && status === 'connected') { return { status, label: words.success ?? '' }; }
  if (!outcome.ok && status === 'error') { return { status, label: words.failure ?? '' }; }
  return { status, label: '' };
}

// ─── units ────────────────────────────────────────────────────────────────────

/** A unit a number is shown in: its words and how many of the stored unit one of it is. */
export interface ConfigUnit {
  readonly value: string;
  readonly label: string;
  readonly factor: number;
}

/** Durations stored in milliseconds. */
export const DURATION_UNITS: readonly ConfigUnit[] = [
  { value: 'ms', label: 'milliseconds', factor: 1 },
  { value: 's', label: 'seconds', factor: 1_000 },
  { value: 'min', label: 'minutes', factor: 60_000 },
  { value: 'h', label: 'hours', factor: 3_600_000 },
];

/** Sizes stored in bytes. */
export const SIZE_UNITS: readonly ConfigUnit[] = [
  { value: 'B', label: 'bytes', factor: 1 },
  { value: 'KB', label: 'KB', factor: 1_024 },
  { value: 'MB', label: 'MB', factor: 1_048_576 },
  { value: 'GB', label: 'GB', factor: 1_073_741_824 },
];

/** The largest unit a stored number is a whole number of (60000 ms → minutes), else the smallest. */
export function bestUnit(stored: number | undefined, units: readonly ConfigUnit[]): ConfigUnit {
  const fallback = units[0];
  if (fallback === undefined) { throw new Error('bestUnit needs at least one unit'); }
  if (stored === undefined || stored === 0) { return units[1] ?? fallback; }
  return [...units].reverse().find((unit) => stored % unit.factor === 0) ?? fallback;
}

/** A stored number in words (`120000` ms → `2 minutes`), for help text and defaults. */
export function unitWords(stored: number, units: readonly ConfigUnit[]): string {
  const unit = bestUnit(stored, units);
  const amount = stored / unit.factor;
  const label = amount === 1 && unit.label.endsWith('s') && unit.label !== 'bytes' ? unit.label.slice(0, -1) : unit.label;
  return `${String(amount)} ${label}`;
}

/** Read a typed amount in a unit back to the stored number (whole unless `whole` is false), or undefined when blank or not a number. */
export function storedOf(text: string, unit: ConfigUnit, whole = true): number | undefined {
  const trimmed = text.trim();
  if (trimmed === '') { return undefined; }
  const amount = Number(trimmed);
  if (!Number.isFinite(amount)) { return undefined; }
  return whole ? Math.round(amount * unit.factor) : amount * unit.factor;
}

// ─── sync ───────────────────────────────────────────────────────────────────────

/** The room each person's synced copy may take (`syncMaxMegabytes`, `ConfigSync`), in words: a whole number of MB, at least 1. */
export function syncLimitProblems(megabytes: number | undefined): ConfigProblems {
  if (megabytes === undefined) { return {}; }
  if (!Number.isInteger(megabytes) || megabytes < 1) { return { syncMaxMegabytes: ['Give each person at least 1 MB, or leave it empty for no limit.'] }; }
  return {};
}

// ─── secrets ──────────────────────────────────────────────────────────────────

/** A secret field's state: kept by the hub (sealed, never shown), typed now, or not set. */
export type SecretState = 'kept' | 'typed' | 'empty';

/** Where a secret field's value stands. */
export function secretState(value: string | undefined): SecretState {
  if (value === SECRET_KEPT) { return 'kept'; }
  return value === undefined || value === '' ? 'empty' : 'typed';
}

/** A JSON value at a dot path (`roots.0.path`), or undefined. */
export function jsonAt(value: Json | undefined, path: string): Json | undefined {
  let at: Json | undefined = value;
  for (const part of problemPath(path).split('.').filter((p) => p !== '')) {
    if (Array.isArray(at)) { at = at[Number(part)]; } else if (typeof at === 'object' && at !== null) { at = at[part]; } else { return undefined; }
  }
  return at;
}
