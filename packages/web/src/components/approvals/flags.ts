/**
 * Sensitive files on an approval card, in plain words: what the call does to each file ("Writes", "May read" when the
 * system only found the path in a command line), what kind of file it is and why it is guarded. A call that touches
 * one is asked about every time; the answer is never remembered.
 *
 * The rows are split in two: the risks (writes, and reads of files that are sensitive themselves: env files, keys,
 * gitignored files) and the plain reads (a read fs couldn't check, of a path outside its folders or one a variable
 * names, or a read a rule lets through), so a long list of reads doesn't hide the one write that matters.
 */
import type { SensitivityFlag, SensitivityKind } from '@fnloom/core';

/** What kind of file each sensitivity kind is, as the card says it. */
export const SENSITIVE_KIND_WORDS = {
  gitignored: 'Ignored by git',
  env: 'Environment file',
  key: 'Key file',
  credential: 'Credentials',
  token: 'Token',
  'secret-content': 'Holds a secret',
  'runs-code': 'Runs code',
  'unknown-path': 'Path not known',
} as const satisfies Record<SensitivityKind, string>;

/** The rule fs names a command line's path outside its folders with (its kind is `unknown-path`). */
const OUTSIDE_PATH_RULE = 'outside-path';

/** The rule fs names code given on a command line with (`node -e`, `python -c`). */
const CODE_RULE = 'unchecked-code';

/** One flagged file, ready to show. */
export interface FlagRow {
  readonly key: string;
  readonly path: string;
  /** "Reads", "Writes", "May read", "May write". */
  readonly verb: string;
  readonly kind: string;
  readonly why: string;
  readonly write: boolean;
  /** A write, or a read of a file that is sensitive itself; false for a read fs only couldn't check, or one a rule allows. */
  readonly risk: boolean;
}

/** The flags as rows: writes first, then by path; one row per file and access. */
export function flagRows(flags: readonly SensitivityFlag[]): FlagRow[] {
  const rows = new Map<string, FlagRow>();
  for (const flag of flags) {
    const write = flag.access === 'write';
    const key = `${flag.access}:${flag.path}`;
    if (rows.has(key)) { continue; }
    const verb = flag.certain ? (write ? 'Writes' : 'Reads') : (write ? 'May write' : 'May read');
    const kind = flag.rule === OUTSIDE_PATH_RULE ? 'Outside the folders' : flag.rule === CODE_RULE ? 'Code not checked' : SENSITIVE_KIND_WORDS[flag.kind];
    const risk = write || (flag.action !== 'allow' && flag.kind !== 'unknown-path');
    rows.set(key, { key, path: flag.path, verb, kind, why: flag.why, write, risk });
  }
  return [...rows.values()].sort((a, b) => Number(b.risk) - Number(a.risk) || Number(b.write) - Number(a.write) || a.path.localeCompare(b.path));
}

/** The rows as the card groups them: the risks, then the plain reads. */
export function flagGroups(rows: readonly FlagRow[]): { readonly risks: FlagRow[]; readonly reads: FlagRow[] } {
  return { risks: rows.filter((row) => row.risk), reads: rows.filter((row) => !row.risk) };
}

/** The heading over the plain reads. */
export function readsHeading(reads: readonly FlagRow[], afterRisks: boolean): string {
  const files = new Set(reads.map((row) => row.path)).size;
  const what = files === 1 ? 'a file' : `${String(files)} files`;
  return afterRisks ? `It also reads ${what}` : `It reads ${what}`;
}

/** The heading over the rows: how many files. */
export function flagsHeading(rows: readonly FlagRow[]): string {
  const files = new Set(rows.map((row) => row.path)).size;
  return files === 1 ? 'It touches a sensitive file' : `It touches ${String(files)} sensitive files`;
}
