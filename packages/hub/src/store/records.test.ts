/**
 * The record finds count their total with a cap (as the lists do): the database stops one past it, so a page of a big
 * type never counts every record; by default the cap is the end of the page, enough to tell whether more follow.
 */
import { QualifiedName, RecordId, type DataRecord } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { testStore } from '../testing.ts';

const NOTE = QualifiedName.parse('shop/Note');

async function withNotes(count: number) {
  const store = await testStore();
  for (let i = 0; i < count; i++) {
    const record: DataRecord = { id: RecordId.parse(`rec_n${String(i).padStart(4, '0')}`), type: NOTE, value: { n: i, odd: i % 2 === 1 }, title: `Note ${String(i)}`, version: 1, createdAt: i, updatedAt: i };
    await store.table('records').put(record);
  }
  return store;
}

describe('record finds', () => {
  it('count to the end of the page by default, and say when more match', async () => {
    const store = await withNotes(12);
    try {
      const find = (offset: number, limit: number, countCap?: number) => store.recordQueries.find({ type: NOTE, filters: [], sort: [{ field: 'n', dir: 'asc' }], offset, limit, ...(countCap === undefined ? {} : { countCap }) });
      expect(await find(0, 5)).toMatchObject({ total: 5, capped: true });
      expect((await find(0, 5)).items).toHaveLength(5);
      expect(await find(5, 5)).toMatchObject({ total: 10, capped: true });
      // the last page: the count is exact
      const last = await find(10, 5);
      expect(last.items).toHaveLength(2);
      expect(last.total).toBe(12);
      expect(last.capped).toBeUndefined();
      // a cap of its own: exact up to it
      expect((await find(0, 5, 100)).total).toBe(12);
      expect(await find(0, 5, 11)).toMatchObject({ total: 11, capped: true });
      // filters and ids count the same way
      expect(await store.recordQueries.find({ type: NOTE, filters: [{ field: 'odd', op: 'is', value: true }], sort: [], offset: 0, limit: 10 })).toMatchObject({ total: 6 });
      const ids = [RecordId.parse('rec_n0001'), RecordId.parse('rec_n0002'), RecordId.parse('rec_nope')];
      const byId = await store.recordQueries.find({ type: NOTE, ids, filters: [], sort: [], offset: 0, limit: 3 });
      expect(byId.items.map((record) => record.id).sort()).toEqual(['rec_n0001', 'rec_n0002']);
      expect(byId.total).toBe(2);
      await expect(find(0, 5, 0)).rejects.toThrow('cap');
    } finally {
      await store.close();
    }
  });
});
