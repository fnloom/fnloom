/**
 * The guarded store (`store.ts`) on its own, over a real in-memory store and a guard holding one secret: totals and
 * bulk updates pass through, a live event written for other hubs is masked before it is published and still reaches
 * its listeners, and the guard says the shortest value it holds.
 */
import { ActorId, BudgetId, mintId } from '@fnloom/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { testStore } from '../testing.ts';
import type { SqliteStore } from '../store/sqlite.ts';
import { VaultGuard } from './guard.ts';
import { guardedPorts, guardedStore } from './store.ts';

const ADA = ActorId.parse('act_ada');
const KEY = 'sk-test-0123456789abcdef';

let raw: SqliteStore;
let guard: VaultGuard;
beforeEach(async () => {
  raw = await testStore();
  guard = new VaultGuard({ minLength: 2 });
  guard.register('api_key@hub', 'api_key', KEY);
});
afterEach(async () => { await raw.close(); });

describe('the guarded store', () => {
  it('passes totals and bulk updates of scalar columns through', async () => {
    const store = guardedStore(raw, guard);
    const budgets = store.table('budgets');
    await budgets.insert({ id: BudgetId.parse(mintId('budget')), target: { scope: 'hub' }, period: 'per-turn', maxCost: 2, onLimit: 'refuse', setBy: ADA });
    expect(await budgets.updateWhere({ maxCost: 2 }, { maxCost: 5 })).toBe(1);
    expect(await budgets.totals({ sum: ['maxCost'] })).toEqual([{ count: 1, sums: { maxCost: 5 } }]);
  });

  it('masks a live event for other hubs before it is published, and its listeners still hear it', async () => {
    // the hub's pub/sub for other processes on the same database (none on an in-memory store)
    const listeners = new Set<(message: string) => void>();
    const shared = { publish: (message: string) => { for (const listener of listeners) listener(message); }, subscribe: (listener: (message: string) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; } };
    const bus = guardedPorts({ ...raw.ports, bus: shared }, guard).bus;
    expect(bus).toBeDefined();
    const heard: string[] = [];
    const stop = bus?.subscribe((message) => { heard.push(message); });
    await bus?.publish(`a run said ${KEY}`);
    stop?.();
    await bus?.publish('after');
    expect(heard).toHaveLength(1);
    expect(heard[0]).not.toContain(KEY);
    expect(heard[0]).toContain('a run said');
  });
});

describe('the guard', () => {
  it('never holds a value shorter than four characters, whatever it is told', () => {
    expect(new VaultGuard({ minLength: 2 }).minLength).toBe(4);
    expect(new VaultGuard({ minLength: 12 }).minLength).toBe(12);
  });
});
