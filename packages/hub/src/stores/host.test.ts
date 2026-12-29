/**
 * The store host on real files: each instance's own SQLite file (sqlite-vec loaded), statements serialized,
 * transactions under leases that lapse, the guard, and snapshots put back.
 */
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiError } from '@ayepi/core';
import { InstanceName, STORE_PAGE_BYTES, STORE_READ_ROWS, SystemName, type InstanceRef, type StoreResult } from '@fnloom/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryLog } from '../testing.ts';
import { isVectorSearch, rowBytes, SystemStoreHost } from './host.ts';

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
    const plain = new SystemStoreHost({ dir, log: memoryLog().log, clock: Date.now, lease: 1_000, vectorThread: false, readThread: false });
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

/** The code of a refusal (an `ApiError`), or what was thrown. */
async function codeOf(work: Promise<unknown>): Promise<string> {
  const error = await work.then(() => undefined, (thrown: unknown) => thrown);
  return error instanceof ApiError ? error.code : String(error);
}

/** A count to `n` that SQLite works through before its one row (no row to stop between). */
const counting = (n: number) => `with recursive c(x) as (select 1 union all select x + 1 from c where x < ${String(n)}) select count(*) as n from c`;

describe('reads in the stores the hub keeps', () => {
  it('run on the store\'s thread, leaving the hub\'s event loop free, and are refused at their time limit even before a row', async () => {
    const quick = new SystemStoreHost({ dir, log: memoryLog().log, clock: Date.now, lease: 1_000, readTimeout: 300 });
    await quick.open(NOTES);
    // warm: the thread starts on the first read
    expect((await quick.run(NOTES, { sql: 'select 1 as one', params: [] })).rows).toEqual([{ one: 1 }]);
    let ticks = 0;
    const ticker = setInterval(() => { ticks += 1; }, 5);
    const started = performance.now();
    // a count that takes SQLite about a third of a second, within the limit
    const counted = await quick.run(NOTES, { sql: counting(1_500_000), params: [] }).catch((error: unknown) => error);
    const took = performance.now() - started;
    if (!(counted instanceof ApiError)) expect(counted).toEqual({ rows: [{ n: 1_500_000 }] });
    // the timer kept firing while the thread counted: the loop was never held for the whole of it
    expect(ticks).toBeGreaterThan(Math.min(10, took / 50));
    // one statement that works long before its first row (about 2 s): refused at its limit, not when it answers
    const timing = performance.now();
    expect(await codeOf(quick.run(NOTES, { sql: counting(10_000_000), params: [] }))).toBe('STATEMENT_TIMEOUT');
    expect(performance.now() - timing).toBeLessThan(1_500);
    clearInterval(ticker);
    // a new thread takes the next read
    expect((await quick.run(NOTES, { sql: 'select 2 as two', params: [] })).rows).toEqual([{ two: 2 }]);
    await quick.closeAll();
  });

  it('refuse a read of too many rows, rather than holding the hub for it', async () => {
    await host.open(NOTES);
    const over = `with recursive c(x) as (select 1 union all select x + 1 from c where x < ${String(STORE_READ_ROWS + 1)}) select x from c`;
    expect(await codeOf(host.run(NOTES, { sql: over, params: [], page: true }))).toBe('STORE_TOO_MANY_ROWS');
    expect(await codeOf(host.run(NOTES, { sql: over, params: [] }))).toBe('STORE_TOO_MANY_ROWS');
    // on the store's connection too (inside a transaction)
    const { lease } = await host.begin(NOTES);
    expect(await codeOf(host.run(NOTES, { sql: over, params: [], lease, page: true }))).toBe('STORE_TOO_MANY_ROWS');
    await host.rollback(NOTES, lease);
    const at = `with recursive c(x) as (select 1 union all select x + 1 from c where x < ${String(STORE_READ_ROWS)}) select x from c`;
    let rows = 0;
    let answer = await host.run(NOTES, { sql: at, params: [], page: true });
    for (;;) {
      rows += answer.rows.length;
      if (answer.more === undefined) break;
      answer = await host.more(NOTES, answer.more);
    }
    expect(rows).toBe(STORE_READ_ROWS);
  });

  it('answer a page at a time when asked, the rest kept for more, in order and once', async () => {
    await host.open(NOTES);
    await run(NOTES, 'create table notes (id integer primary key, body text)');
    const body = 'x'.repeat(1_000);
    await run(NOTES, `insert into notes (id, body) select x, ? from (with recursive c(x) as (select 1 union all select x + 1 from c where x < 3000) select x from c)`, [body]);
    const first = await host.run(NOTES, { sql: 'select id, body from notes order by id', params: [], page: true });
    expect(first.more).toMatch(/^rows_/);
    expect(first.rows.reduce((sum, row) => sum + rowBytes(row), 0)).toBeLessThanOrEqual(STORE_PAGE_BYTES + 2_000);
    const ids: number[] = first.rows.map((row) => Number(row['id']));
    let answer: StoreResult = first;
    let pages = 1;
    while (answer.more !== undefined) {
      const token = answer.more;
      // only the instance that ran it may read on
      expect(await codeOf(host.more(OTHER, token))).toBe('ROWS_GONE');
      answer = await host.more(NOTES, token);
      ids.push(...answer.rows.map((row) => Number(row['id'])));
      pages += 1;
      // each page read once
      expect(await codeOf(host.more(NOTES, token))).toBe('ROWS_GONE');
    }
    expect(pages).toBeGreaterThan(4);
    expect(ids).toEqual(Array.from({ length: 3_000 }, (_, i) => i + 1));
    // read whole (an SDK from before pages): every row in one answer, while it fits in a frame
    expect((await host.run(NOTES, { sql: 'select id from notes', params: [] })).rows).toHaveLength(3_000);
    // a store keeps the unread pages of its last four statements: a fifth lets the oldest go
    const tokens: string[] = [];
    for (let n = 0; n < 5; n += 1) tokens.push((await host.run(NOTES, { sql: 'select id, body from notes order by id', params: [], page: true })).more ?? '');
    expect(await codeOf(host.more(NOTES, tokens[0] ?? ''))).toBe('ROWS_GONE');
    expect((await host.more(NOTES, tokens[1] ?? '')).rows.length).toBeGreaterThan(0);
    // a store that closes lets its unread pages go
    const left = await host.run(NOTES, { sql: 'select id, body from notes order by id', params: [], page: true });
    await host.close(NOTES);
    await host.open(NOTES);
    expect(await codeOf(host.more(NOTES, left.more ?? 'rows_00000000'))).toBe('ROWS_GONE');
  });

  it('refuse rows too big for one frame to an asker reading whole, and page them for one that pages', async () => {
    const small = new SystemStoreHost({ dir, log: memoryLog().log, clock: Date.now, lease: 1_000, maxFrame: 65_536 });
    await small.open(NOTES);
    await small.run(NOTES, { sql: 'create table notes (id integer primary key, body text)', params: [] });
    await small.run(NOTES, { sql: `insert into notes (id, body) select x, ? from (with recursive c(x) as (select 1 union all select x + 1 from c where x < 100) select x from c)`, params: ['y'.repeat(1_000)] });
    expect(await codeOf(small.run(NOTES, { sql: 'select * from notes', params: [] }))).toBe('STORE_RESULT_TOO_BIG');
    const paged = await small.run(NOTES, { sql: 'select * from notes', params: [], page: true });
    expect(paged.rows).toHaveLength(100);
    // and in a transaction, on the store's connection
    const { lease } = await small.begin(NOTES);
    expect(await codeOf(small.run(NOTES, { sql: 'select * from notes', params: [], lease }))).toBe('STORE_RESULT_TOO_BIG');
    await small.commit(NOTES, lease);
    await small.closeAll();
  });

  it('read what a transaction wrote on the store\'s connection, and only what is committed on the thread after', async () => {
    await host.open(NOTES);
    await run(NOTES, 'create table notes (id text primary key)');
    const { lease } = await host.begin(NOTES);
    await run(NOTES, 'insert into notes values (?)', ['a'], lease);
    expect((await run(NOTES, 'select id from notes', [], lease)).rows).toEqual([{ id: 'a' }]);
    await host.commit(NOTES, lease);
    expect((await run(NOTES, 'select id from notes')).rows).toEqual([{ id: 'a' }]);
    // a write right after a read, and a read right after it: in order
    const [, written, read] = await Promise.all([run(NOTES, 'select id from notes'), run(NOTES, 'insert into notes values (?)', ['b']), run(NOTES, 'select id from notes order by id')]);
    expect(written.changes).toBe(1);
    expect(read.rows).toEqual([{ id: 'a' }, { id: 'b' }]);
  });
});
