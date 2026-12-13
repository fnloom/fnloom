/**
 * The tables whose writes keep others up to date (`driver-store.ts`, `HookedTable`): budgets bump their generation on
 * every write, even a bulk change or removal, and read their totals like any table; and the work queue's holds and
 * counts by tag through the store's gated ports (`ports.ts`).
 */
import { ActorId, BudgetId, mintId } from '@fnloom/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestStore } from './fixtures.ts';
import { BUDGETS_GENERATION } from './hub-meta.ts';
import type { SqliteStore } from './sqlite.ts';

const ADA = ActorId.parse('act_ada');
let store: SqliteStore;
beforeEach(async () => { store = await openTestStore(); });
afterEach(async () => { await store.close(); });

const budget = (maxCost: number) => ({ id: BudgetId.parse(mintId('budget')), target: { scope: 'hub' as const }, period: 'per-turn' as const, maxCost, onLimit: 'refuse' as const, setBy: ADA });

describe('a hooked table', () => {
  it('sums its rows, and bumps the budgets\' generation on bulk changes and removals', async () => {
    const budgets = store.table('budgets');
    await budgets.insert(budget(2));
    await budgets.insert(budget(3));
    expect(await budgets.totals({ sum: ['maxCost'] })).toEqual([{ count: 2, sums: { maxCost: 5 } }]);
    const first = await store.meta.get(BUDGETS_GENERATION);
    expect(await budgets.updateWhere({ maxCost: 2 }, { maxCost: 4 })).toBe(1);
    const second = await store.meta.get(BUDGETS_GENERATION);
    expect(second).not.toBe(first);
    expect(await budgets.totals({ sum: ['maxCost'] })).toEqual([{ count: 2, sums: { maxCost: 7 } }]);
    expect(await budgets.removeWhere({ maxCost: 4 })).toBe(1);
    expect(await store.meta.get(BUDGETS_GENERATION)).not.toBe(second);
    expect(await budgets.count()).toBe(1);
  });
});

describe('the work queue\'s holds', () => {
  it('holds a tag, lists and releases it, and counts items by tag', async () => {
    const queue = store.ports.work.queue;
    // the store's queue keeps holds and counts (a queue backend may not)
    expect(['hold', 'release', 'holds', 'count'].every((method) => typeof Reflect.get(queue, method) === 'function')).toBe(true);
    await queue.push('one', { tags: ['job:a'] });
    await queue.push('two', { tags: ['job:b'] });
    expect(await queue.count?.()).toBe(2);
    expect(await queue.count?.({ tags: ['job:a'] })).toBe(1);
    await queue.hold?.('job:a', { why: 'update' });
    expect(((await queue.holds?.()) ?? []).map((hold) => ({ tag: hold.tag, info: hold.info }))).toEqual([{ tag: 'job:a', info: { why: 'update' } }]);
    // a held tag's items are not leased
    expect((await queue.pop(10, 1_000)).map((item) => item.body)).toEqual(['two']);
    await queue.release?.('job:a');
    expect(await queue.holds?.()).toEqual([]);
    expect((await queue.pop(10, 1_000)).map((item) => item.body)).toEqual(['one']);
  });
});
