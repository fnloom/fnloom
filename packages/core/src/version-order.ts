/**
 * Version order, with no dependency: `compareVersions` (a small semver subset, `v` and build metadata ignored), shared by
 * the release tooling, the hub, the updater and the code that picks which installed runtime runs (`@fnloom/hub/runtime`,
 * which the CLI's bin and the desktop app load before anything else). `updates.ts` re-exports it.
 */

/** A version's numeric parts and its prerelease tag (`0.9.0-beta.2` → `[0, 9, 0]`, `beta.2`). */
export function versionParts(version: string): { readonly nums: readonly number[]; readonly pre: string | undefined } {
  const clean = version.trim().replace(/^v/, '').split('+')[0] ?? '';
  const dash = clean.indexOf('-');
  const core = dash < 0 ? clean : clean.slice(0, dash);
  const pre = dash < 0 ? undefined : clean.slice(dash + 1);
  const nums = core.split('.').map((part) => (part === '' || part === 'x' || part === '*' ? 0 : Number(part)));
  if (nums.some((n) => !Number.isInteger(n) || n < 0)) throw new Error(`not a version: ${version}`);
  while (nums.length < 3) nums.push(0);
  return { nums, pre };
}

/** Compare two prerelease tags by their dot-separated identifiers (numbers numerically, below words). */
function comparePre(a: string, b: string): number {
  const as = a.split('.');
  const bs = b.split('.');
  for (let i = 0; i < Math.max(as.length, bs.length); i += 1) {
    const x = as[i];
    const y = bs[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x) ? Number(x) : undefined;
    const yn = /^\d+$/.test(y) ? Number(y) : undefined;
    if (xn !== undefined && yn !== undefined) { if (xn !== yn) return xn < yn ? -1 : 1; continue; }
    if (xn !== undefined) return -1;
    if (yn !== undefined) return 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** Negative when `a` is older than `b`, positive when newer, 0 when the same (semver order; a prerelease is older). */
export function compareVersions(a: string, b: string): number {
  const x = versionParts(a);
  const y = versionParts(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i += 1) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  if (x.pre === undefined && y.pre === undefined) return 0;
  if (x.pre === undefined) return 1;
  if (y.pre === undefined) return -1;
  return comparePre(x.pre, y.pre);
}
