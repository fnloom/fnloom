/**
 * Keeping values the same object while what they hold is the same, so a redraw can tell what changed by identity: the
 * thread's rows keep their props (and Vue skips a row whose props are the same objects), and `v-memo` skips drawing a
 * row whose kept value didn't change. A token streaming into the newest answer then redraws that answer only.
 */

/** How deep `same` looks before it gives up and calls two different objects different. */
const DEPTH = 6;

/** A plain object or array (not a class instance, a Map or a function), which `same` looks inside. */
function plain(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') { return false; }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Whether two values hold the same: the same value, or arrays and plain objects whose items are the same, looked into
 * `depth` levels deep. Never says yes for values that differ; past its depth it only says yes for the very same object.
 */
export function same(a: unknown, b: unknown, depth = DEPTH): boolean {
  if (Object.is(a, b)) { return true; }
  if (depth <= 0) { return false; }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) { return false; }
    return a.every((item: unknown, i) => same(item, b[i], depth - 1));
  }
  if (!plain(a) || !plain(b)) { return false; }
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) { return false; }
  return keys.every((key) => Object.hasOwn(b, key) && same(a[key], b[key], depth - 1));
}

/** Values by key, each kept as the object it was while what it holds stays the same. */
export class Kept<T> {
  #by = new Map<string, T>();

  /** `next`, or the value kept for `key` when it holds the same. */
  keep(key: string, next: T): T {
    const before = this.#by.get(key);
    if (before !== undefined && same(before, next)) { return before; }
    this.#by.set(key, next);
    return next;
  }

  /** Forget every key not in `keys` (rows that left the thread). */
  retain(keys: ReadonlySet<string>): void {
    for (const key of this.#by.keys()) { if (!keys.has(key)) { this.#by.delete(key); } }
  }
}

/** The new list, with each item that holds the same as the one before it under its key kept as that one. */
export function keepItems<T extends { readonly key: string }>(before: readonly T[], next: readonly T[]): T[] {
  const old = new Map(before.map((item) => [item.key, item]));
  return next.map((item) => {
    const kept = old.get(item.key);
    return kept !== undefined && same(kept, item, 2) ? kept : item;
  });
}
