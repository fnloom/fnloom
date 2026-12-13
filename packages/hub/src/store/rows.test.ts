import { IDS } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { actorId } from '../chat/testing.ts';
import { testStore } from '../testing.ts';
import type { Page } from '@fnloom/core';
import type { Table, TableQuery } from './index.ts';
import { allRows, FIRST_PAGE, filteredPage, nextPageSize, PAGE, PAGE_BUDGET, someRows } from './rows.ts';

describe('paging', () => {
  it('collects filtered rows across store pages with an exact cursor', async () => {
    const s = await testStore();
    for (let i = 0; i < 10; i++) {
      await s.table('sessions').insert({
        id: IDS.session.parse(`ses_${i}`), title: i % 2 === 0 ? `even ${i}` : `odd ${i}`, owner: actorId('act_a'), agent: 'hub/chat', participants: [], systems: 'all', tools: [], context: [],
        status: 'idle', transcript: [], createdAt: i, updatedAt: i, archived: false,
      });
    }
    const table = s.table('sessions');
    const query = { order: [['createdAt', 'asc']] as const, limit: 2 };
    const first = await filteredPage(table, query, (r) => r.title.startsWith('even'));
    expect(first.items.map((r) => r.title)).toEqual(['even 0', 'even 2']);
    const second = await filteredPage(table, { ...query, cursor: first.cursor }, (r) => r.title.startsWith('even'));
    expect(second.items.map((r) => r.title)).toEqual(['even 4', 'even 6']);
    const third = await filteredPage(table, { ...query, cursor: second.cursor }, (r) => r.title.startsWith('even'));
    expect(third.items.map((r) => r.title)).toEqual(['even 8']);
    expect(third.cursor).toBeUndefined();
  });

  it('stops a long scan with a cursor to go on from', async () => {
    const s = await testStore();
    for (let i = 0; i < 6; i++) {
      await s.table('sessions').insert({
        id: IDS.session.parse(`ses_${i}`), title: `t${i}`, owner: actorId('act_a'), agent: 'hub/chat', participants: [], systems: 'all', tools: [], context: [],
        status: 'idle', transcript: [], createdAt: i, updatedAt: i, archived: false,
      });
    }
    const page = await filteredPage(s.table('sessions'), { order: [['createdAt', 'asc']], limit: 1 }, () => false, 2);
    expect(page.items).toEqual([]);
    expect(page.cursor).toBeDefined();
  });

  it('refuses a cursor it did not give out', async () => {
    await expect(filteredPage((await testStore()).table('sessions'), { limit: 1, cursor: 'nonsense' }, () => true)).rejects.toMatchObject({ status: 400 });
  });

  it('reads every row up to a maximum', async () => {
    const s = await testStore();
    for (let i = 0; i < 5; i++) { await s.table('memberships').insert({ group: actorId('act_g'), user: actorId(`act_${i}`), addedBy: actorId('act_a'), addedAt: i }); }
    expect(await someRows(s.table('memberships'), { where: { group: actorId('act_g') } }, 3)).toHaveLength(3);
    expect(await someRows(s.table('memberships'), {}, 100)).toHaveLength(5);
  });

  it('sizes each page of a full read by how long the last took, so a page of wide rows holds the loop briefly', async () => {
    // rows that each take 1 ms to read and decode (a context item's whole text): the pages shrink to the budget
    const total = 1_000;
    const limits: number[] = [];
    const busy = (ms: number): void => { const until = performance.now() + ms; while (performance.now() < until) { /* reading */ } };
    const find = (query: TableQuery<{ n: number }>): Promise<Page<{ n: number }>> => {
      limits.push(query.limit);
      const from = query.cursor === undefined ? 0 : Number(query.cursor);
      const to = Math.min(total, from + query.limit);
      busy(to - from);
      const items = Array.from({ length: to - from }, (_, i) => ({ n: from + i }));
      return Promise.resolve(to < total ? { items, cursor: String(to) } : { items });
    };
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a table that only pages
    const table = { find } as unknown as Table<{ n: number }, number>;
    const read = await allRows(table);
    expect(read.map((row) => row.n)).toEqual(Array.from({ length: total }, (_, i) => i));
    expect(limits[0]).toBe(FIRST_PAGE);
    // after the first page every page is about the budget's worth of rows, never a whole PAGE
    expect(Math.max(...limits.slice(1))).toBeLessThanOrEqual(PAGE_BUDGET * 1.5);
  });

  it('grows the pages of a quick read up to PAGE, and shrinks a slow one down to a floor', () => {
    expect(nextPageSize(100, 1)).toBe(200);
    expect(nextPageSize(400, 1)).toBe(PAGE);
    expect(nextPageSize(100, PAGE_BUDGET)).toBe(100);
    expect(nextPageSize(100, PAGE_BUDGET * 4)).toBe(25);
    expect(nextPageSize(100, 100_000)).toBe(10);
  });
});
