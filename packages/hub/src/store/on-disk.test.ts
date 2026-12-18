/**
 * A store on a file (`sqlite.ts`, `driver-store.ts`): it copies itself to a backup while it runs, and an update's SQL
 * reads on the file in a thread and writes through the hub's connection (a store in memory offers none). Also the
 * store tests' own seams (`fixtures.ts`): a driver registered for them says whether it is still answering, and no
 * update has data steps of its own yet (`data-steps.ts`).
 */
import Database from 'better-sqlite3';
import { ActorId, SystemName } from '@fnloom/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryLog } from '../testing.ts';
import { updateDataSteps } from './data-steps.ts';
import { openTestStore, registerTestDriver, systemName, tempDir, testDriver, testDriverBusy } from './fixtures.ts';
import { sqliteDriver, SqliteStore } from './sqlite.ts';

let temp: ReturnType<typeof tempDir>;
let store: SqliteStore | undefined;
beforeEach(() => { temp = tempDir(); });
afterEach(async () => {
  await store?.close();
  store = undefined;
  try { temp.dispose(); } catch { /* a read thread may still hold the file on Windows */ }
});

describe('a store on a file', () => {
  it('backs itself up while it runs', async () => {
    store = SqliteStore.open({ file: temp.file('hub.sqlite'), log: memoryLog().log });
    await store.migrate();
    await store.table('actors').insert({ id: ActorId.parse('act_ada'), kind: 'user', name: 'Ada', about: '', email: 'ada@example.com', role: 'admin', createdAt: 1, disabled: false });
    const copy = temp.file('backups/one.sqlite');
    await store.backup(copy);
    const db = new Database(copy, { readonly: true });
    try {
      expect(db.prepare('select name from actors').all()).toEqual([{ name: 'Ada' }]);
    } finally {
      db.close();
    }
  });

  it('reads an update\'s SQL in a thread and writes it through its own connection', async () => {
    store = SqliteStore.open({ file: temp.file('hub.sqlite'), log: memoryLog().log });
    await store.migrate();
    await store.table('actors').insert({ id: ActorId.parse('act_bo'), kind: 'user', name: 'Bo', about: '', email: 'bo@example.com', role: 'member', createdAt: 1, disabled: false });
    const sql = store.updateSql;
    expect(sql).toBeDefined();
    await expect(sql?.write('update actors set name = ? where id = ?', ['Bob', 'act_bo'])).resolves.toEqual({ changes: 1 });
    expect((await store.table('actors').get(ActorId.parse('act_bo')))?.name).toBe('Bob');
    const read = await sql?.read('select name from actors', [], { timeoutMs: 10_000, maxRows: 10 });
    expect(read?.rows).toEqual([{ name: 'Bob' }]);
  });

  it('offers no update SQL in memory', async () => {
    store = await openTestStore();
    expect(store.updateSql).toBeUndefined();
  });
});

describe('the store tests\' seams', () => {
  // it registers SQLite's driver over whatever is registered, so only where SQLite is the test driver: a run on another
  // (FNLOOM_TEST_STORE_DRIVER, such as fnloom Enterprise's Postgres, registered with its own `busy` by a setup file)
  // starts with that driver's `busy` and must keep it for the rest of the file
  it.skipIf(testDriver() !== sqliteDriver)('say whether a registered driver is still answering, and forget it when registered without', () => {
    expect(testDriverBusy()).toBeUndefined();
    let busy = true;
    registerTestDriver(sqliteDriver, { busy: () => busy });
    expect(testDriver()).toBe(sqliteDriver);
    expect(testDriverBusy()?.()).toBe(true);
    busy = false;
    expect(testDriverBusy()?.()).toBe(false);
    registerTestDriver(sqliteDriver);
    expect(testDriverBusy()).toBeUndefined();
    expect(systemName('notes')).toBe(SystemName.parse('notes'));
  });

  it('has no update data steps yet', async () => {
    const memory = await openTestStore();
    expect(updateDataSteps(memory, memoryLog().log)).toEqual([]);
    await memory.close();
  });
});
