/** Many writes in short transactions, so the hub's loop keeps running between them. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestStore } from './fixtures.ts';
import { pace, pacedAtomic } from './paced.ts';
import type { Scope } from './db.ts';
import type { SqliteStore } from './sqlite.ts';

let store: SqliteStore;
beforeEach(async () => { store = await openTestStore(); });
afterEach(async () => { await store.close(); });

/** A root scope that counts the transactions it opens. */
function fakeRoot(): Scope & { transactions: number } {
  const scope = {
    inTransaction: false, transactions: 0,
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- only the fields pacedAtomic reads
    db: undefined as unknown as Scope['db'],
    atomic: async <T>(fn: (inner: Scope) => Promise<T>): Promise<T> => { scope.transactions++; return fn({ ...scope, inTransaction: true }); },
    exclusive: <T>(fn: () => T): Promise<T> => Promise.resolve().then(fn),
  };
  return scope;
}

describe('pacedAtomic', () => {
  it('writes every item, in several transactions when the work is long, letting timers run between them', async () => {
    const scope = fakeRoot();
    const written: number[] = [];
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 1);
    await pacedAtomic(scope, Array.from({ length: 40 }, (_, i) => ({ i })), ({ inTransaction }, { i }) => {
      expect(inTransaction).toBe(true);
      const until = performance.now() + 2;
      while (performance.now() < until) { /* a statement's worth of work */ }
      written.push(i);
      return Promise.resolve();
    }, 10);
    clearInterval(timer);
    expect(written).toEqual(Array.from({ length: 40 }, (_, i) => i));
    expect(scope.transactions).toBeGreaterThan(4);
    expect(ticks).toBeGreaterThan(0);
  });

  it('writes everything in one savepoint inside a transaction already open', async () => {
    const outer = fakeRoot();
    const inside = { ...outer, inTransaction: true };
    let n = 0;
    await pacedAtomic(inside, Array.from({ length: 30 }, () => ({})), () => { n++; return Promise.resolve(); }, 0);
    expect(n).toBe(30);
    expect(outer.transactions).toBe(1);
  });

  it('lets the loop run between calls once paced work ran past the budget, and not before', async () => {
    await pace(5);
    let ran = false;
    setImmediate(() => { ran = true; });
    await pace(1_000);
    expect(ran).toBe(false);
    const until = performance.now() + 10;
    while (performance.now() < until) { /* work */ }
    await pace(5);
    expect(ran).toBe(true);
  });

  it('does nothing for no items', async () => {
    const scope = fakeRoot();
    await pacedAtomic(scope, [], () => Promise.reject(new Error('never')));
    expect(scope.transactions).toBe(0);
  });

  it('keeps the text index whole across batches', async () => {
    const entries = Array.from({ length: 300 }, (_, i) => ({ kind: 'fn' as const, key: `fn${String(i)}`, text: `alpha word${String(i)} ${'filler '.repeat(200)}` }));
    await store.text.upsert(entries);
    await store.text.upsert(entries.slice(0, 10).map((entry) => ({ ...entry, text: 'beta' })));
    expect(await store.text.search({ text: 'alpha', kinds: ['fn'], limit: 1_000 })).toHaveLength(290);
    expect(await store.text.search({ text: 'beta', kinds: ['fn'], limit: 1_000 })).toHaveLength(10);
  });
});
