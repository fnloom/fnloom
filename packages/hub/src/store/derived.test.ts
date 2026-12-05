import { QualifiedName } from '@fnloom/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contextRecord } from '../contextor/testing.ts';
import { testStore } from '../testing.ts';
import { fillContextScope, fillContextWork } from './derived.ts';
import type { HubStore } from './index.ts';
import { allRows } from './rows.ts';
import { DriverTable } from './table.ts';

const NAMES = ['docs/a', 'docs/b', 'docs/c'].map((name) => QualifiedName.parse(name));

/**
 * Change each row of the next page a table read finds, right after it reads it, leaving its derived columns empty (an
 * older hub's write): a write racing the fill.
 */
function raceNextFind(store: HubStore, clear: Record<string, undefined>): void {
  const spy = vi.spyOn(DriverTable.prototype, 'find').mockImplementation(async function raced(this: DriverTable<unknown, unknown>, query) {
    // once: the read itself is the real one
    spy.mockRestore();
    const page = await this.find(query);
    for (const name of NAMES) {
      const row = await store.table('context').get(name);
      if (row !== undefined) await store.table('context').update(name, { stale: true, updatedAt: row.updatedAt + 1 });
    }
    await store.table('context').updateWhere({}, clear);
    return page;
  });
}

afterEach(() => { vi.restoreAllMocks(); });

describe('filling derived columns', () => {
  it('never undoes a write made while the fill ran, and fills the row on its next run', async () => {
    for (const [fill, clear] of [
      [fillContextScope, { originType: undefined, memoryAuthor: undefined, memoryTo: undefined, memoryFor: undefined }],
      [fillContextWork, { inReview: undefined, wantsMetadata: undefined, wantsCheck: undefined }],
    ] as const) {
      const store = await testStore();
      await store.table('context').putAll(NAMES.map((name) => contextRecord(name)));
      await store.table('context').updateWhere({}, clear);
      raceNextFind(store, clear);
      await fill(store);
      // the racing write is kept: the fill wrote only its columns, and only on rows still as it read them
      expect((await allRows(store.table('context'))).map((row) => [row.name, row.stale, row.updatedAt]), fill.name).toEqual(NAMES.map((name) => [name, true, 1]));
      // the next run fills them, still keeping the write
      expect(await fill(store), fill.name).toBe(NAMES.length);
      expect(await fill(store), fill.name).toBe(0);
      expect((await allRows(store.table('context'))).every((row) => row.stale), fill.name).toBe(true);
      await store.close();
    }
  });
});
