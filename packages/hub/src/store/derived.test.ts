import { type ContextRecord, QualifiedName } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { contextRecord } from '../contextor/testing.ts';
import { testStore } from '../testing.ts';
import { fillContextScope, fillContextWork } from './derived.ts';
import type { HubStore } from './index.ts';
import { allRows } from './rows.ts';

const NAMES = ['docs/a', 'docs/b', 'docs/c'].map((name) => QualifiedName.parse(name));

/**
 * The store, with each row of the first context page the fill reads changed right after it reads it, and its derived
 * columns left empty (an older hub's write): a write racing the fill.
 */
function racing(store: HubStore, clear: Record<string, undefined>): HubStore {
  let raced = false;
  return new Proxy(store, {
    get(target, property) {
      if (property !== 'table') return Reflect.get(target, property) as unknown;
      return (name: Parameters<HubStore['table']>[0]) => {
        const table = target.table(name);
        if (name !== 'context') return table;
        return new Proxy(table, {
          get(inner, key) {
            if (key !== 'find') {
              const value = Reflect.get(inner, key) as unknown;
              return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(inner) : value;
            }
            return async (query: Parameters<typeof inner.find>[0]) => {
              const page = await inner.find(query);
              if (!raced) {
                raced = true;
                for (const row of page.items as ContextRecord[]) await target.table('context').update(row.name, { stale: true, updatedAt: row.updatedAt + 1 });
                await target.table('context').updateWhere({}, clear);
              }
              return page;
            };
          },
        });
      };
    },
  });
}

describe('filling derived columns', () => {
  it('never undoes a write made while the fill ran, and fills the row on its next run', async () => {
    for (const [fill, clear] of [
      [fillContextScope, { originType: undefined, memoryAuthor: undefined, memoryTo: undefined, memoryFor: undefined }],
      [fillContextWork, { inReview: undefined, wantsMetadata: undefined, wantsCheck: undefined }],
    ] as const) {
      const store = await testStore();
      await store.table('context').putAll(NAMES.map((name) => contextRecord(name)));
      await store.table('context').updateWhere({}, clear);
      await fill(racing(store, clear));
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
