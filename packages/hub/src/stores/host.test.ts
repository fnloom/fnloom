/**
 * The store host on real files: each instance's own SQLite file (sqlite-vec loaded), statements serialized,
 * transactions under leases that lapse, the guard, and snapshots put back.
 */
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiError } from '@ayepi/core';
import { InstanceName, SystemName, type InstanceRef } from '@fnloom/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryLog } from '../testing.ts';
import { isVectorSearch, SystemStoreHost } from './host.ts';

const NOTES: InstanceRef = { system: SystemName.parse('notes'), instance: InstanceName.parse('main') };
const OTHER: InstanceRef = { system: SystemName.parse('notes'), instance: InstanceName.parse('laptop') };

let dir: string;
let host: SystemStoreHost;

function make(lease = 1_000): SystemStoreHost {
  let tick = Date.UTC(2026, 10, 28);
  return new SystemStoreHost({ dir, log: memoryLog().log, clock: () => (tick += 1_000), lease });
}

const run = (ref: InstanceRef, sql: string, params: Array<string | number | null> = [], lease?: string) =>
  host.run(ref, { sql, params, ...(lease === undefined ? {} : { lease }) });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'harness-stores-'));
  host = make();
});
afterEach(async () => {
  await host.closeAll();
  await rm(dir, { recursive: true, force: true });
});

describe('the store host', () => {
  it('keeps each instance in its own file, with sqlite-vec', async () => {
    await host.open(NOTES);
    await host.open(OTHER);
    await run(NOTES, 'create table notes (id text primary key, title text)');
    await run(NOTES, 'insert into notes values (?, ?)', ['a', 'Milk']);
    await expect(run(OTHER, 'select * from notes')).rejects.toThrow(/no such table/);
    expect((await run(NOTES, 'select * from notes')).rows).toEqual([{ id: 'a', title: 'Milk' }]);
    expect((await run(NOTES, 'select vec_version() as v')).rows[0]?.['v']).toMatch(/^v0\./);
    expect(host.fileOf(NOTES)).toBe(join(dir, 'notes', 'main.db'));
    const changed = await run(NOTES, 'update notes set title = ? where id = ?', ['Oat milk', 'a']);
    expect(changed.changes).toBe(1);
  });

  it('refuses a store that is not open, and statements the guard refuses', async () => {
    await expect(run(NOTES, 'select 1')).rejects.toThrow(/isn't open on the hub/);
    await host.open(NOTES);
    const refused = await run(NOTES, "attach database 'x.db' as x").catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ApiError);
    expect(refused instanceof ApiError ? refused.code : '').toBe('STATEMENT_REFUSED');
    await expect(run(NOTES, 'begin')).rejects.toThrow(/storeBegin/);
  });

  it('lets a worker replica only read: a write that returns rows, or a pragma that sets, is refused and changes nothing', async () => {
    await host.open(NOTES);
    await run(NOTES, 'create table notes (id text primary key, title text)');
    await run(NOTES, 'insert into notes values (?, ?)', ['a', 'Milk']);
    const replica = (sql: string, params: Array<string | number | null> = []) => host.run(NOTES, { sql, params }, { readOnly: true });
    expect((await replica('select title from notes')).rows).toEqual([{ title: 'Milk' }]);
    const code = (error: unknown) => (error instanceof ApiError ? error.code : String(error));
    for (const [sql, params] of [
      ['insert into notes values (?, ?) returning id', ['b', 'Eggs']],
      ['update notes set title = ? returning id', ['Gone']],
      ['delete from notes returning id', []],
      ['pragma user_version = 7', []],
      ['insert into notes values (?, ?)', ['c', 'Bread']],
    ] as const) {
      expect(code(await replica(sql, [...params]).catch((error: unknown) => error))).toBe('STORE_READ_ONLY');
    }
    expect((await run(NOTES, 'select id, title from notes')).rows).toEqual([{ id: 'a', title: 'Milk' }]);
    expect((await run(NOTES, 'pragma user_version')).rows).toEqual([{ user_version: 0 }]);
    // a setting pragma lands on the replica's own read-only connection, never the writer's
    await replica('pragma foreign_keys = off').catch(() => undefined);
    expect((await run(NOTES, 'pragma foreign_keys')).rows).toEqual([{ foreign_keys: 1 }]);
  });

  it('holds other statements while a transaction has the file, and runs its own', async () => {
    await host.open(NOTES);
    await run(NOTES, 'create table n (v integer)');
    const { lease } = await host.begin(NOTES);
    await run(NOTES, 'insert into n values (1)', [], lease);
    let outsideDone = false;
    const outside = run(NOTES, 'select count(*) as c from n').then((result) => { outsideDone = true; return result; });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(outsideDone).toBe(false);
    await run(NOTES, 'insert into n values (2)', [], lease);
    await host.commit(NOTES, lease);
    expect((await outside).rows).toEqual([{ c: 2 }]);
  });

  it('rolls back a transaction and lets a second one wait its turn', async () => {
    await host.open(NOTES);
    await run(NOTES, 'create table n (v integer)');
    const first = await host.begin(NOTES);
    const second = host.begin(NOTES);
    await run(NOTES, 'insert into n values (1)', [], first.lease);
    await host.rollback(NOTES, first.lease);
    const next = await second;
    await run(NOTES, 'insert into n values (2)', [], next.lease);
    await host.commit(NOTES, next.lease);
    expect((await run(NOTES, 'select v from n')).rows).toEqual([{ v: 2 }]);
    await expect(host.commit(NOTES, next.lease)).rejects.toThrow(/no longer open/);
  });

  it('rolls back a transaction whose lease lapses, and refuses its next statement', async () => {
    await host.closeAll();
    host = make(50);
    await host.open(NOTES);
    await run(NOTES, 'create table n (v integer)');
    const { lease } = await host.begin(NOTES);
    await run(NOTES, 'insert into n values (1)', [], lease);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const late = await run(NOTES, 'insert into n values (2)', [], lease).catch((error: unknown) => error);
    expect(late instanceof ApiError ? late.code : '').toBe('LEASE_LAPSED');
    expect((await run(NOTES, 'select count(*) as c from n')).rows).toEqual([{ c: 0 }]);
  });

  it('renews a lease with each statement', async () => {
    await host.closeAll();
    host = make(400);
    await host.open(NOTES);
    await run(NOTES, 'create table n (v integer)');
    const { lease } = await host.begin(NOTES);
    for (let i = 0; i < 4; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      await run(NOTES, 'insert into n values (?)', [i], lease);
    }
    await host.commit(NOTES, lease);
    expect((await run(NOTES, 'select count(*) as c from n')).rows).toEqual([{ c: 4 }]);
  });

  it('rolls back an open transaction when the store closes', async () => {
    await host.open(NOTES);
    await run(NOTES, 'create table n (v integer)');
    const { lease } = await host.begin(NOTES);
    await run(NOTES, 'insert into n values (1)', [], lease);
    await host.close(NOTES);
    await host.open(NOTES);
    expect((await run(NOTES, 'select count(*) as c from n')).rows).toEqual([{ c: 0 }]);
  });

  it('snapshots the store, keeps the newest three, and puts one back', async () => {
    await host.open(NOTES);
    await run(NOTES, 'create table n (v integer)');
    await run(NOTES, 'insert into n values (1)');
    const kept = await host.snapshot(NOTES);
    await run(NOTES, 'insert into n values (2)');
    await host.restore(NOTES, kept);
    expect((await run(NOTES, 'select v from n')).rows).toEqual([{ v: 1 }]);
    for (let i = 0; i < 4; i += 1) { await host.snapshot(NOTES); }
    expect(await readdir(host.snapshotsOf(NOTES))).toHaveLength(3);
    const info = await host.info(NOTES);
    expect(info.snapshots).toHaveLength(3);
    expect(info.bytes).toBeGreaterThan(0);
    await expect(host.restore(NOTES, 'missing.db')).rejects.toThrow(/no snapshot/);
  });

  it('leaves the live file as it was, and open, when putting a snapshot back fails', async () => {
    await host.open(NOTES);
    await run(NOTES, 'create table n (v integer)');
    await run(NOTES, 'insert into n values (1)');
    const kept = await host.snapshot(NOTES);
    await run(NOTES, 'insert into n values (2)');
    // the copy can't be made (a folder sits where it goes): nothing is touched
    await mkdir(`${host.fileOf(NOTES)}.restoring`);
    await expect(host.restore(NOTES, kept)).rejects.toThrow();
    expect((await run(NOTES, 'select v from n order by v')).rows).toEqual([{ v: 1 }, { v: 2 }]);
  });

  it('carries bytes both ways', async () => {
    await host.open(NOTES);
    await run(NOTES, 'create table b (data blob)');
    await host.run(NOTES, { sql: 'insert into b values (?)', params: [{ $bytes: Buffer.from([1, 2, 3]).toString('base64') }] });
    expect((await run(NOTES, 'select data from b')).rows).toEqual([{ data: { $bytes: Buffer.from([1, 2, 3]).toString('base64') } }]);
  });
  it("ends a busy lease at its absolute deadline, and a replaced connection's lease at once", async () => {
    await host.closeAll();
    let now = 0;
    host = new SystemStoreHost({ dir, log: memoryLog().log, clock: () => now, lease: 1_000, leaseMax: 2_500 });
    await host.open(NOTES);
    await run(NOTES, 'create table n (v integer)');
    const { lease } = await host.begin(NOTES);
    // a statement every 900 ms keeps it alive between statements, but not past 2.5 s in all
    for (const at of [900, 1_800]) {
      now = at;
      await run(NOTES, 'insert into n values (1)', [], lease);
    }
    now = 2_600;
    const late = await run(NOTES, 'insert into n values (2)', [], lease).catch((error: unknown) => error);
    expect(late instanceof ApiError ? late.code : '').toBe('LEASE_LAPSED');
    expect((await run(NOTES, 'select count(*) as c from n')).rows).toEqual([{ c: 0 }]);
    const second = await host.begin(NOTES);
    await run(NOTES, 'insert into n values (3)', [], second.lease);
    host.endLease(NOTES);
    // the file is free at once: a plain statement runs, without the rolled-back row
    expect((await run(NOTES, 'select count(*) as c from n')).rows).toEqual([{ c: 0 }]);
    await expect(host.commit(NOTES, second.lease)).rejects.toThrow(/no longer open/);
  });

  it('rolls back a commit SQLite refuses, and hands the file on with no transaction open', async () => {
    await host.open(NOTES);
    await run(NOTES, 'create table parent (id integer primary key)');
    await run(NOTES, 'create table child (id integer primary key, parent integer references parent(id) deferrable initially deferred)');
    await run(NOTES, 'pragma foreign_keys = on');
    const { lease } = await host.begin(NOTES);
    await run(NOTES, 'insert into child values (1, 99)', [], lease);
    await expect(host.commit(NOTES, lease)).rejects.toThrow(/couldn't commit and was rolled back/);
    // the file is free and clean: the next statement runs, the child row is gone, and a new transaction can begin
    expect((await run(NOTES, 'select count(*) as c from child')).rows).toEqual([{ c: 0 }]);
    const next = await host.begin(NOTES);
    await host.commit(NOTES, next.lease);
  });
});

describe('vector searches in the stores the hub keeps', () => {
  it('are told apart from other reads and from writes', () => {
    expect(isVectorSearch('select id, distance from items where embedding match ? and k = 3')).toBe(true);
    expect(isVectorSearch('SELECT id, vec_distance_cosine(embedding, ?) AS d FROM items ORDER BY d LIMIT 5')).toBe(true);
    expect(isVectorSearch('select * from notes')).toBe(false);
    expect(isVectorSearch('insert into items(embedding) select embedding from other where embedding match ?')).toBe(false);
  });

  it('answer the same on their own thread as on the store\'s connection, reading what is committed', async () => {
    const threaded = host;
    const plain = new SystemStoreHost({ dir, log: memoryLog().log, clock: Date.now, lease: 1_000, vectorThread: false });
    await threaded.open(NOTES);
    await run(NOTES, 'create virtual table items using vec0(embedding float[3])');
    for (const vector of ['[1,0,0]', '[0,1,0]', '[0.9,0.1,0]']) await run(NOTES, 'insert into items(embedding) values (?)', [vector]);
    const search = 'select rowid, distance from items where embedding match ? and k = 2 order by distance';
    const onThread = await run(NOTES, search, ['[1,0,0]']);
    expect(onThread.rows.map((row) => row['rowid'])).toEqual([1, 3]);
    await threaded.close(NOTES);
    await plain.open(NOTES);
    const onConnection = await plain.run(NOTES, { sql: search, params: ['[1,0,0]'] });
    expect(onConnection.rows).toEqual(onThread.rows);
    await plain.closeAll();
  });
});
