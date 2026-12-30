/**
 * The CI test shards' blob reports (`.github/workflows/test.yml`): each shard runs a slice of the unit and web tests
 * with coverage and writes `.vitest/blob/blob-<i>-<n>.json`, which a later job merges (`vitest --merge-reports
 * --coverage`) to report every test and check the coverage floors on the whole. A blob names every file by its absolute
 * path, and runners check the repository out into folders of their own, so a blob from one runner names files the
 * merging runner doesn't have. This records where each blob was made and moves it to the merging checkout:
 *
 *   npx tsx scripts/ci/blob-root.ts mark [dir]     after a shard: write `<blob>.root` (this checkout's folder) per blob
 *   npx tsx scripts/ci/blob-root.ts rebase [dir]   before merging: rewrite each blob to this checkout, drop the `.root`s
 *
 * `dir` is `.vitest/blob` by default (Vitest's).
 */
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** Vitest's blob folder. */
export const BLOB_DIR = join('.vitest', 'blob');

/** A folder without a trailing separator. */
const trim = (root: string): string => root.replace(/[\\/]+$/, '');
/** A folder as a blob writes it with Windows separators: backslashes, JSON-escaped (each written twice). */
const backslashed = (root: string): string => JSON.stringify(trim(root).replaceAll('/', '\\')).slice(1, -1);
/** A folder as a blob writes it with forward slashes. */
const slashed = (root: string): string => trim(root).replaceAll('\\', '/');

/**
 * A blob's text with every path under `from` moved under `to`, each in the form it was written in (escaped
 * backslashes stay backslashes, forward slashes stay forward). Only a whole folder name matches: `C:/w/repo` never
 * touches `C:/w/repo-2`.
 */
export function rebaseBlob(text: string, from: string, to: string): string {
  if (trim(from) === trim(to)) return text;
  let out = text;
  for (const [was, now] of [[backslashed(from), backslashed(to)], [slashed(from), slashed(to)]] as const) {
    const pattern = was.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // followed by a separator (an escaped backslash or a slash) or the string's end quote: never a longer name
    out = out.replace(new RegExp(`${pattern}(?=\\\\\\\\|/|")`, 'g'), () => now);
  }
  return out;
}

/** The blob files in `dir`. */
function blobs(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((name) => /^blob-.*\.json$/.test(name)) : [];
}

/** After a shard: record this checkout's folder beside each blob. Returns how many were marked. */
export function mark(dir: string, root: string): number {
  const found = blobs(dir);
  for (const name of found) writeFileSync(join(dir, `${name}.root`), root);
  return found.length;
}

/** Before merging: move each marked blob to `root` and remove its mark (Vitest reads every file in the folder). */
export function rebase(dir: string, root: string): number {
  let moved = 0;
  for (const name of blobs(dir)) {
    const markFile = join(dir, `${name}.root`);
    if (!existsSync(markFile)) continue;
    const from = readFileSync(markFile, 'utf8').trim();
    const file = join(dir, name);
    const text = readFileSync(file, 'utf8');
    const next = rebaseBlob(text, from, root);
    if (next !== text) { writeFileSync(file, next); moved++; }
    rmSync(markFile);
  }
  return moved;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const [command, dirArg] = process.argv.slice(2);
  const dir = dirArg ?? BLOB_DIR;
  const root = process.cwd();
  if (command === 'mark') {
    const count = mark(dir, root);
    if (count === 0) { console.error(`no blob report in ${dir}`); process.exit(1); }
    console.log(`marked ${String(count)} blob report(s) as made in ${root}`);
  } else if (command === 'rebase') {
    console.log(`moved ${String(rebase(dir, root))} blob report(s) to ${root}`);
  } else {
    console.error('usage: blob-root.ts mark|rebase [dir]');
    process.exit(2);
  }
}
