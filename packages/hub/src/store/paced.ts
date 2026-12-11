/**
 * Many writes without holding the hub's event loop. Kysely over better-sqlite3 runs every statement synchronously, and a
 * transaction's statements follow one another with nothing else in between, so one transaction over hundreds of items
 * (a big file's sections into the text index) holds the loop for hundreds of milliseconds. `pacedAtomic` writes them
 * in several transactions instead, letting the loop run between them. Inside a transaction already it writes them all
 * in it, as before (yielding there would let other work into it).
 *
 * The pace is shared: `pace()` lets the loop run once `PACE_BUDGET` ms went by since paced work last did, so a loop of
 * many small paced calls (the indexer's catch-up, one upsert after another) is paced as a whole, not only each call.
 */
import { performance } from 'node:perf_hooks';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { Scope } from './db.ts';

/** How long paced work runs before it lets the event loop run, in milliseconds. */
export const PACE_BUDGET = 15;

/** When paced work last let the loop run (`performance.now()`). */
let rested = performance.now();

/** Whether paced work has run `budget` ms since it last let the loop run. */
function due(budget: number): boolean {
  return performance.now() - rested >= budget;
}

/**
 * Between items of a long loop: let the event loop run (timers, sockets, other requests) when `budget` ms went by since
 * paced work last did; otherwise go on at once. Never inside a transaction (see `pacedAtomic`).
 */
export async function pace(budget: number = PACE_BUDGET): Promise<void> {
  if (!due(budget)) return;
  await nextTurn();
  rested = performance.now();
}

/**
 * Write each item with `each`, atomically per batch: batches of about `budget` ms of work, the event loop let run
 * between them (and before the first, when paced work already ran that long); within a transaction, all of them in a
 * savepoint of it. A failure stops there: batches written before it stay written (each item's write stands on its own).
 */
export async function pacedAtomic<T extends object>(scope: Scope, items: readonly T[], each: (scope: Scope, item: T) => Promise<void>, budget: number = PACE_BUDGET): Promise<void> {
  if (items.length === 0) return;
  if (scope.inTransaction) {
    await scope.atomic(async (inner) => { for (const item of items) await each(inner, item); });
    return;
  }
  let at = 0;
  while (at < items.length) {
    await pace(budget);
    at = await scope.atomic(async (inner) => {
      let next = at;
      do {
        const item = items[next];
        if (item !== undefined) await each(inner, item);
        next++;
      } while (next < items.length && !due(budget));
      return next;
    });
  }
}
