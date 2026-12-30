/**
 * The guarded store (what every module of a real hub gets as `hub.store`) passes through everything the driver serves:
 * a member it leaves out is silently absent on the real hub (the hub data query once said "this hub's store can't run
 * hub data queries yet" on every SQLite hub, while its tests, on the bare store, passed).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { HubStore } from '../store/index.ts';
import { testStore } from '../testing.ts';
import { VaultGuard } from './guard.ts';
import { guardedStore } from './store.ts';

/** Every member of `HubStore`: one added to it fails to compile here until this test (and `guardedStore`) know it. */
const MEMBERS = {
  table: true, extensionTable: true, tx: true, vectors: true, text: true, recordQueries: true, lists: true, ports: true, meta: true,
  backup: true, size: true, updateSql: true, dataQuery: true, sql: true, migrate: true, recordIndexes: true, close: true,
} satisfies Record<keyof HubStore, true>;

const dir = mkdtempSync(join(tmpdir(), 'fnloom-guarded-'));
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

/** The members a store has (set, not absent). */
const present = (store: HubStore): string[] => Object.keys(MEMBERS).filter((key) => Reflect.get(store, key) !== undefined);

describe('the guarded store', () => {
  it('has every member the store under it has, outside and inside a transaction', async () => {
    // a database file, so the driver serves all it can (backups and update SQL are on-disk only)
    const store = await testStore({ file: join(dir, 'hub.db') });
    try {
      const guarded = guardedStore(store, new VaultGuard());
      expect(present(store)).toContain('dataQuery');
      expect(present(guarded)).toEqual(present(store));
      expect(guarded.dataQuery?.dialect).toBe('sqlite');
      expect(guarded.sql).toBe(store.sql);
      await guarded.tx((inner) => {
        expect(present(inner)).toEqual(present(store));
        return Promise.resolve();
      });
    } finally {
      await store.close();
    }
  });
});
