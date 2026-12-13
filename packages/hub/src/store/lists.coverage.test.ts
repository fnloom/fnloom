/**
 * More of a list read in SQL (`lists.ts`), over extension rows: an array field matches when any element does (and its
 * negative ops and `empty` when none does), an or of filter groups (an empty group holds, no groups match nothing),
 * a capped count, and the reads refused for a bad limit, an unknown field or a field read where it can't be.
 */
import type { Filter, JsonObject } from '@fnloom/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { testStore } from '../testing.ts';
import type { ListColumn, ListFind } from './lists.ts';
import type { SqliteStore } from './sqlite.ts';

const row = (id: string, at: number, data: JsonObject) => ({ extension: 'example', collection: 'notes', id, at, data });
const fields: Readonly<Record<string, ListColumn>> = {
  id: { column: 'id' }, at: { column: 'at' }, title: { column: 'data', path: '$.title' }, tags: { column: 'data', path: '$.tags', each: true },
};

let store: SqliteStore;
beforeEach(async () => {
  store = await testStore();
  await store.table('extensionRows').putAll([
    row('1', 1, { title: 'Oslo trip', tags: ['travel', 'work'] }),
    row('2', 2, { title: 'Tea', tags: ['food'] }),
    row('3', 3, { title: 'Nothing tagged', tags: [] }),
  ]);
});
afterEach(async () => { await store.close(); });

const ids = async (filters: Filter[], extra: Partial<ListFind<'extensionRows'>> = {}): Promise<string[]> =>
  (await store.lists.find({ table: 'extensionRows', fields, filters, sort: [{ field: 'at', dir: 'asc' }], offset: 0, limit: 10, ...extra })).items.map((one) => one.id);

describe('an array field', () => {
  it('matches when any element does, and its negations and emptiness when none does', async () => {
    expect(await ids([{ field: 'tags', op: 'is', value: 'work' }])).toEqual(['1']);
    expect(await ids([{ field: 'tags', op: 'isNot', value: 'work' }])).toEqual(['2', '3']);
    expect(await ids([{ field: 'tags', op: 'in', values: ['food', 'work'] }])).toEqual(['1', '2']);
    expect(await ids([{ field: 'tags', op: 'notIn', values: ['food', 'work'] }])).toEqual(['3']);
    expect(await ids([{ field: 'tags', op: 'empty' }])).toEqual(['3']);
    expect(await ids([{ field: 'tags', op: 'notEmpty' }])).toEqual(['1', '2']);
  });
});

describe('conditions', () => {
  it('or their groups, an empty group holding and no groups matching nothing', async () => {
    const tea: Filter = { field: 'title', op: 'is', value: 'Tea' };
    const early: Filter = { field: 'at', op: 'lt', value: 2 };
    expect(await ids([], { conditions: [{ any: [[tea], [early]] }] })).toEqual(['1', '2']);
    expect(await ids([], { conditions: [{ any: [[]] }] })).toEqual(['1', '2', '3']);
    expect(await ids([], { conditions: [{ any: [] }] })).toEqual([]);
  });
});

describe('counts and refusals', () => {
  it('counts up to a cap, and says when more match', async () => {
    const found = await store.lists.find({ table: 'extensionRows', fields, filters: [], sort: [], offset: 0, limit: 1, count: { cap: 2 } });
    expect(found).toMatchObject({ total: 2, capped: true });
    expect(await store.lists.find({ table: 'extensionRows', fields, filters: [], sort: [], offset: 0, limit: 1, count: { cap: 5 } })).toMatchObject({ total: 3 });
    await expect(store.lists.find({ table: 'extensionRows', fields, filters: [], sort: [], offset: 0, limit: 1, count: { cap: 0 } })).rejects.toThrow(/cap must be a whole number/);
  });

  it('refuses a bad limit, an unknown field, and a field read where it can\'t be', async () => {
    await expect(ids([], { limit: 0 })).rejects.toThrow(/the limit must be a whole number/);
    await expect(ids([{ field: 'nope', op: 'is', value: 1 }])).rejects.toThrow(/has no list field nope/);
    await expect(store.lists.find({ table: 'extensionRows', fields: { x: { column: 'missing' } }, filters: [{ field: 'x', op: 'is', value: 1 }], sort: [], offset: 0, limit: 1 })).rejects.toThrow(/has no column missing/);
    await expect(store.lists.find({ table: 'extensionRows', fields: { x: { column: 'id', path: '$.x' } }, filters: [{ field: 'x', op: 'is', value: 1 }], sort: [], offset: 0, limit: 1 })).rejects.toThrow(/can't be read at/);
    await expect(store.lists.find({ table: 'extensionRows', fields: { x: { column: 'data' } }, filters: [{ field: 'x', op: 'is', value: 1 }], sort: [], offset: 0, limit: 1 })).rejects.toThrow(/needs a path into data/);
    await expect(store.lists.values({ table: 'extensionRows', fields, field: 'tags', filters: [], limit: 5 })).rejects.toThrow(/is a list of values/);
    await expect(store.lists.values({ table: 'extensionRows', fields, field: 'title', filters: [], limit: 0 })).rejects.toThrow(/the limit must be a whole number/);
    expect(await ids([], { keys: [] })).toEqual([]);
  });
});
