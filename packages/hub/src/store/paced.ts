/**
 * Many writes without holding the hub's event loop. Kysely over better-sqlite3 runs every statement synchronously, and a
 * transaction's statements follow one another with nothing else in between, so one transaction over hundreds of items
 * (a big file's sections into the text index) holds the loop for hundreds of milliseconds. `pacedAtomic` writes them
 * in several transactions instead, each about `PACE_BUDGET` ms long, letting the loop run between them. Inside a
 * transaction already it writes them all in it, as before (yielding there would let other work into it).
 */
import { performance } from 'node:perf_hooks';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { Scope } from './db.ts';

/** How long one batch of paced writes runs before the event loop is let run, in milliseconds. */
export const PACE_BUDGET = 15;

/**
 * Write each item with `each`, atomically per batch: batches of about `budget` ms of work each, the event loop let run
 * between them; within a transaction, all of them in a savepoint of it. A failure stops there: batches written before
 * it stay written (each item's write stands on its own).
 */
export async function pacedAtomic<T extends object>(scope: Scope, items: readonly T[], each: (scope: Scope, item: T) => Promise<void>, budget: number = PACE_BUDGET): Promise<void> {
  if (items.length === 0) return;
  if (scope.inTransaction) {
    await scope.atomic(async (inner) => { for (const item of items) await each(inner, item); });
    return;
  }
  let at = 0;
  while (at < items.length) {
    const started = performance.now();
    at = await scope.atomic(async (inner) => {
      let next = at;
      do {
        const item = items[next];
        if (item !== undefined) await each(inner, item);
        next++;
      } while (next < items.length && performance.now() - started < budget);
      return next;
    });
    if (at < items.length) await nextTurn();
  }
}
