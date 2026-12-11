/**
 * A source's budget check (before every batch it decides) is added up by the database over its budget's period's
 * syncs: at most one sync is read into the hub (the one that started before the period, for what it spent in it).
 */
import { describe, expect, it } from 'vitest';
import { ActorId, ContextSourceId, NO_COUNTS, SourceSyncId, type SourceSyncRecord } from '@fnloom/core';
import { ReadCountingStore, testStore } from '../testing.ts';
import { fillSyncSpend } from '../store/column-fills.ts';
import { periodStart, sourceSpent } from './service.ts';

const SOURCE = ContextSourceId.parse('csr_drive');
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 4, 12);

const sync = (n: number, startedAt: number, cost: number): SourceSyncRecord => ({
  id: SourceSyncId.parse(`ssy_${String(n)}`), source: SOURCE, number: n, mode: 'sync', by: ActorId.parse('act_ada'), startedAt, status: 'done', counts: NO_COUNTS,
  cost: { decide: cost, llm: 0, convert: 0, calls: 1 }, listed: true,
});

describe('a source budget’s spend', () => {
  it('adds up the period’s syncs in the database', async () => {
    const store = await testStore();
    // a year of daily syncs, and two today, stored before syncs kept their spend as columns (the data step fills them)
    await store.table('sourceSyncs').putAll([...Array.from({ length: 365 }, (_, n) => sync(n + 1, NOW - (n + 1) * DAY, 1)), sync(400, NOW - 1000, 0.25), sync(401, NOW - 10, 0.5)]);
    expect(await fillSyncSpend(store)).toBe(367);
    expect(await fillSyncSpend(store)).toBe(0);
    const counting = new ReadCountingStore(store);
    expect(await sourceSpent(counting, { id: SOURCE, budget: { maxCost: 5, period: 'day' } }, NOW)).toBeCloseTo(0.75);
    expect(await sourceSpent(counting, { id: SOURCE, budget: { maxCost: 5, period: 'total' } }, NOW)).toBeCloseTo(365.75);
    expect(counting.read('sourceSyncs')).toBeLessThanOrEqual(1);
  });

  it('keeps its periods on UTC days (the UI labels them UTC), whatever the hub machine\'s zone', () => {
    // a Sunday evening in Los Angeles is already Monday in UTC: the week (from Monday) and the day are UTC's
    const now = Date.parse('2026-11-02T03:00:00Z');
    expect(periodStart('day', now)).toBe(Date.parse('2026-11-02T00:00:00Z'));
    expect(periodStart('week', now)).toBe(Date.parse('2026-11-02T00:00:00Z'));
    expect(periodStart('month', now)).toBe(Date.parse('2026-11-01T00:00:00Z'));
    expect(periodStart('week', Date.parse('2026-11-01T23:00:00Z'))).toBe(Date.parse('2026-10-26T00:00:00Z'));
    expect(periodStart('total', now)).toBe(0);
  });
});
