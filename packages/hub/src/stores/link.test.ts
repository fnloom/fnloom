/**
 * A store on the hub, end to end: a system served over the real link (the SDK's in-memory hub, its store endpoints
 * answered by the hub's own store host) migrates, writes, reads and searches its store through the link driver, in
 * and out of transactions, and only takes calls once the store is ready. Then the hub's side alone: placements, the
 * welcome, status reports and holding calls.
 */
import { copyFile, mkdtemp, rm, stat } from 'node:fs/promises';
import Database from 'better-sqlite3';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiError } from '@ayepi/core';
import { InstanceName, SystemName, mintId, type InstanceRecord, type InstanceRef, type Manifest, type StoreStatusReport } from '@fnloom/core';
import { fn, g, store, system, type StoreDb } from '@fnloom/sdk';
import { localStorePaths, migration, serve, t, type RunningSystem } from '@fnloom/sdk/server';
import { FakeHub } from '@fnloom/sdk/server/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryLog } from '../testing.ts';
import type { ConnectionChange } from '../link/index.ts';
import { SystemStoreHost } from './host.ts';
import { SystemStores, type SystemStoresOptions } from './service.ts';

interface NotesDb extends StoreDb {
  notes: { id: string; title: string; at: Date };
}

const notes = system('notes', { description: 'Notes kept in a store.' }).with({
  store: store({ description: 'Notes and their vectors.', vectors: true }),
  fns: {
    add: fn({ description: 'Add a note.', args: g.obj({ id: g.text(), title: g.text(), vector: g.list(g.num()) }), returns: g.obj({ id: g.text() }) }),
    near: fn({ description: 'The nearest notes.', args: g.obj({ vector: g.list(g.num()) }), returns: g.list(g.obj({ id: g.text(), title: g.text() })) }),
    fail: fn({ description: 'Adds a note in a transaction that fails.', args: g.obj({ id: g.text() }), returns: g.bool() }),
    bulk: fn({ description: 'Adds many long notes, then reads them all back, whole and as a stream.', args: g.obj({ count: g.num(), size: g.num() }), returns: g.obj({ read: g.num(), streamed: g.num(), bytes: g.num() }) }),
  },
});

const migrations = [
  migration('001-notes', async (db) => {
    await db.schema.createTable('notes')
      .addColumn('id', 'text', (c) => c.primaryKey())
      .addColumn('title', 'text', (c) => c.notNull())
      .addColumn('at', t.timestamp(), (c) => c.notNull())
      .execute();
    await db.vectors.create('note_text', { dimensions: 3 });
  }),
];

const ADMIN = mintId('actor');
const REF: InstanceRef = { system: SystemName.parse('notes'), instance: InstanceName.parse('main') };

let dir: string;
let storeHost: SystemStoreHost;
let running: RunningSystem<'notes'> | undefined;
const started: string[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'harness-hub-store-'));
  storeHost = new SystemStoreHost({ dir, log: memoryLog().log, clock: Date.now, lease: 5_000 });
  started.length = 0;
});
afterEach(async () => {
  await running?.stop();
  running = undefined;
  await storeHost.closeAll();
  await rm(dir, { recursive: true, force: true });
});

/** How many pages the system asked for past the first (`storeMore`). */
let morePages = 0;

/** The fake hub with its store endpoints answered by the hub's store host, for `notes@main`. */
function hubWithStore(): FakeHub {
  const hub = new FakeHub({ config: {}, store: { placement: 'hub' } });
  hub.stores = {
    open: () => storeHost.open(REF),
    run: (statement) => storeHost.run(REF, statement),
    more: (token) => { morePages += 1; return storeHost.more(REF, token); },
    begin: () => storeHost.begin(REF),
    commit: (lease) => storeHost.commit(REF, lease),
    rollback: (lease) => storeHost.rollback(REF, lease),
    snapshot: () => storeHost.snapshot(REF),
    restore: (snapshot) => storeHost.restore(REF, snapshot),
  };
  return hub;
}

const impl = notes.implement<NotesDb>({
  fns: {
    add: {
      async run({ id, title, vector }, ctx) {
        await ctx.store.transaction().execute(async (tx) => {
          await tx.insertInto('notes').values({ id, title, at: new Date(Date.UTC(2026, 10, 28)) }).execute();
          await tx.vectors('note_text').upsert(id, vector);
        });
        return ctx.done({ id });
      },
    },
    near: {
      async run({ vector }, ctx) {
        const near = await ctx.store.vectors('note_text').nearest(vector, { k: 2 });
        if (near.length === 0) { return ctx.done([]); }
        const rows = await ctx.store.selectFrom('notes').select(['id', 'title', 'at']).where('id', 'in', near.map((hit) => hit.key)).execute();
        expect(rows.every((row) => row.at instanceof Date)).toBe(true);
        return ctx.done(near.map((hit) => rows.find((row) => row.id === hit.key)).filter((row) => row !== undefined).map(({ id, title }) => ({ id, title })));
      },
    },
    fail: {
      async run({ id }, ctx) {
        await ctx.store.transaction().execute(async (tx) => {
          await tx.insertInto('notes').values({ id, title: 'never', at: new Date() }).execute();
          throw new Error('changed my mind');
        }).catch(() => undefined);
        const kept = await ctx.store.selectFrom('notes').select('id').where('id', '=', id).executeTakeFirst();
        return ctx.done(kept !== undefined);
      },
    },
    bulk: {
      async run({ count, size }, ctx) {
        const title = 'n'.repeat(size);
        await ctx.store.transaction().execute(async (tx) => {
          for (let from = 0; from < count; from += 100) {
            await tx.insertInto('notes').values(Array.from({ length: Math.min(100, count - from) }, (_, i) => ({ id: `bulk-${String(from + i).padStart(5, '0')}`, title, at: new Date() }))).execute();
          }
        });
        const rows = await ctx.store.selectFrom('notes').select(['id', 'title']).orderBy('id').execute();
        let streamed = 0;
        for await (const row of ctx.store.selectFrom('notes').select('id').where('id', 'like', 'bulk-%').stream()) { if (row.id.startsWith('bulk-')) streamed += 1; }
        return ctx.done({ read: rows.length, streamed, bytes: rows.reduce((sum, row) => sum + row.title.length, 0) });
      },
    },
  },
  lifecycle: {
    started: async (ctx) => {
      const count = await ctx.store.selectFrom('notes').select((e) => e.fn.countAll().as('n')).executeTakeFirst();
      started.push(`started:${String(count?.n)}`);
    },
  },
});

describe('a store on the hub, over the link', () => {
  it('migrates, then serves: writes, reads and searches go through the hub to its file', async () => {
    const hub = hubWithStore();
    running = await serve(notes, impl, { hub: 'ws://hub/link', state: dir, store: { migrations } }, hub.host());
    await running.ready();
    expect(started).toEqual(['started:0']);
    expect(hub.storeStatuses.map((s) => s.state)).toEqual(['preparing', 'migrating', 'ready']);
    expect(hub.storeStatuses.at(-1)?.migrations.applied.map((m) => m.id)).toEqual(['001-notes']);
    await hub.run('notes/add', { id: 'east', title: 'East', vector: [1, 0, 0] });
    await hub.run('notes/add', { id: 'north', title: 'North', vector: [0, 1, 0] });
    const near = await hub.run('notes/near', { vector: [0.9, 0.2, 0] });
    expect(near).toMatchObject({ status: 'done', result: [{ id: 'east', title: 'East' }, { id: 'north', title: 'North' }] });
    const failed = await hub.run('notes/fail', { id: 'gone' });
    expect(failed).toMatchObject({ status: 'done', result: false });
    // the rows are in the hub's file for the instance, nowhere else
    expect((await storeHost.run(REF, { sql: 'select id from notes order by id', params: [] })).rows).toEqual([{ id: 'east' }, { id: 'north' }]);
    // the migration record is in the store too, with its checksum
    const record = await storeHost.run(REF, { sql: 'select name, checksum from _store_migrations', params: [] });
    expect(record.rows).toEqual([{ name: '001-notes', checksum: migrations[0]?.checksum ?? '' }]);
  });

  it('reads rows too many for one link frame a page at a time, whole and as a stream', async () => {
    const hub = hubWithStore();
    running = await serve(notes, impl, { hub: 'ws://hub/link', state: dir, store: { migrations } }, hub.host());
    await running.ready();
    morePages = 0;
    // 6 MB of titles: past the 4 MB a frame carries, so it can only come in pages
    const read = await hub.run('notes/bulk', { count: 1_500, size: 4_000 });
    expect(read).toMatchObject({ status: 'done', result: { read: 1_500, streamed: 1_500, bytes: 6_000_000 } });
    expect(morePages).toBeGreaterThan(8);
  });

  it('counts the rows of each of its tables on the hub, leaving out the migrations\' record and the vector shadow tables', async () => {
    const hub = hubWithStore();
    running = await serve(notes, impl, { hub: 'ws://hub/link', state: dir, store: { migrations } }, hub.host());
    await running.ready();
    await hub.run('notes/add', { id: 'east', title: 'East', vector: [1, 0, 0] });
    await hub.run('notes/add', { id: 'north', title: 'North', vector: [0, 1, 0] });
    expect(await storeHost.tables(REF)).toEqual({ tables: [{ name: '_vec_note_text', rows: 2 }, { name: 'notes', rows: 2 }], more: false });
    // a store on the hub is counted by the hub, so the system reports no count of its own
    expect(hub.storeStatuses.every((s) => s.measure === undefined)).toBe(true);
    expect(await storeHost.tables({ system: REF.system, instance: InstanceName.parse('other') })).toEqual({ tables: [], more: false });
  });

  it('counts a store with the system itself, and reports the count once it is ready', async () => {
    const hub = new FakeHub({ config: {}, store: { placement: 'system' } });
    running = await serve(notes, impl, { hub: 'ws://hub/link', state: dir, store: { migrations } }, hub.host());
    await running.ready();
    await expect.poll(() => hub.storeStatuses.at(-1)?.measure?.tables).toEqual([{ name: '_vec_note_text', rows: 0 }, { name: 'notes', rows: 0 }]);
    const measured = hub.storeStatuses.at(-1)?.measure;
    expect(measured?.bytes).toBeGreaterThan(0);
    expect(hub.storeStatuses.at(-1)?.state).toBe('ready');
  });

  it('folds the write-ahead log of a store with the system into store.db when the hub exports the data folder', async () => {
    const hub = new FakeHub({ config: {}, store: { placement: 'system' } });
    running = await serve(notes, impl, { hub: 'ws://hub/link', state: dir, store: { migrations } }, hub.host());
    await running.ready();
    await hub.run('notes/add', { id: 'east', title: 'East', vector: [1, 0, 0] });
    const { data } = await hub.peer().call('export', { timeout: 5_000 });
    const file = localStorePaths(data).file;
    // the log is empty, so a copy of the file alone (as a folder copy may catch it) holds every row
    expect((await stat(`${file}-wal`).catch(() => undefined))?.size ?? 0).toBe(0);
    const copy = join(dir, 'copied.db');
    await copyFile(file, copy);
    const copied = new Database(copy, { readonly: true });
    try {
      expect(copied.prepare('select id from notes').all()).toEqual([{ id: 'east' }]);
    } finally {
      copied.close();
    }
  });

  it('starts again without migrating, and refuses a migration that changed', async () => {
    const hub = hubWithStore();
    running = await serve(notes, impl, { hub: 'ws://hub/link', state: dir, store: { migrations } }, hub.host());
    await running.ready();
    await running.stop();
    const again = hubWithStore();
    running = await serve(notes, impl, { hub: 'ws://hub/link', state: dir, store: { migrations } }, again.host());
    await running.ready();
    expect(again.storeStatuses.map((s) => s.state)).toEqual(['preparing', 'ready']);
    await running.stop();
    const changed = [migration('001-notes', async (db) => { await db.schema.createTable('notes').addColumn('id', 'text').execute(); })];
    const third = hubWithStore();
    running = await serve(notes, impl, { hub: 'ws://hub/link', state: dir, store: { migrations: changed } }, third.host());
    await third.whenConnected();
    await expect.poll(() => third.storeStatuses.at(-1)?.state).toBe('failed');
    expect(third.storeStatuses.at(-1)?.error).toMatch(/001-notes changed since it ran/);
    // a call that needs the store is refused, not run
    const refused = await third.run('notes/near', { vector: [1, 0, 0] }).catch((error: unknown) => error);
    expect(refused instanceof ApiError ? refused.code : '').toBe('STORE_NOT_READY');
  });

  it('puts the hub\'s snapshot back when a migration fails part-way', async () => {
    const broken = [...migrations, migration('002-half', async (db) => {
      await db.schema.createTable('extra').addColumn('id', 'text').execute();
      await db.schema.createTable('extra').addColumn('id', 'text').execute();
    })];
    const hub = hubWithStore();
    running = await serve(notes, impl, { hub: 'ws://hub/link', state: dir, store: { migrations: broken } }, hub.host());
    await hub.whenConnected();
    await expect.poll(() => hub.storeStatuses.at(-1)?.state).toBe('failed');
    expect(hub.storeStatuses.at(-1)?.error).toMatch(/002-half failed/);
    expect(started).toEqual([]);
    // the file is as it was before the migrations ran: the snapshot was empty
    expect((await storeHost.run(REF, { sql: "select name from sqlite_master where type = 'table' and name in ('extra', 'notes')", params: [] })).rows).toEqual([]);
    expect((await storeHost.info(REF)).snapshots).toHaveLength(1);
  });

  it('refuses serving a store without migrations, and migrations without a store', async () => {
    const hub = hubWithStore();
    await expect(serve(notes, impl, { hub: 'ws://hub/link', state: dir }, hub.host())).rejects.toThrow(/declares a store, so serve needs its migrations/);
    const plain = system('plain', { description: 'No store.' });
    await expect(serve(plain, {}, { hub: 'ws://hub/link', state: dir, store: { migrations } }, hub.host())).rejects.toThrow(/declares no store/);
  });
});

/** The hub's view of instances and connections, in memory. */
function storesOver(manifest: Pick<Manifest, 'store'> | undefined, hold = 200, drivers?: SystemStoresOptions['drivers']) {
  const records = new Map<string, InstanceRecord>();
  const listeners: Array<(change: ConnectionChange) => void> = [];
  const connected = new Set<string>();
  const secrets = new Map<string, string>();
  const base: InstanceRecord = {
    system: REF.system, instance: REF.instance, description: '', status: 'connected', keyFingerprint: 'k', publicKey: 'p', version: '0.1.0', manifestHash: 'h',
  };
  records.set('notes@main', base);
  const stores = new SystemStores({
    host: storeHost,
    catalog: { manifest: () => Promise.resolve(manifest) },
    instances: {
      get: (ref) => Promise.resolve(records.get(`${ref.system}@${ref.instance}`)),
      sync: (ref, change) => {
        const key = `${ref.system}@${ref.instance}`;
        const current = records.get(key) ?? base;
        const next = typeof change === 'function' ? change(current) : { ...current, ...change };
        records.set(key, next);
        return Promise.resolve(next);
      },
    },
    links: {
      onChange: (listener) => { listeners.push(listener); return () => undefined; },
      connection: (system, instance) => (connected.has(`${system}@${instance ?? 'main'}`) ? {} : undefined),
    },
    vault: () => ({
      store: ({ value }) => { const id = mintId('secret'); secrets.set(id, value); return Promise.resolve(id); },
      reveal: (id) => Promise.resolve(secrets.get(id)),
      remove: (id) => Promise.resolve(secrets.delete(id)),
    }),
    log: memoryLog().log, clock: () => 1_000, hold, ...(drivers === undefined ? {} : { drivers }),
  });
  const connect = (on: boolean, replaced = false): void => {
    if (on) { connected.add('notes@main'); } else { connected.delete('notes@main'); }
    for (const listener of listeners) { listener({ system: REF.system, instance: REF.instance, connected: on, ...(replaced ? { replaced } : {}) }); }
  };
  return { stores, records, secrets, connect };
}

const LINK = { system: REF.system, instance: REF.instance, boot: 'b1' };
const READY: StoreStatusReport = { state: 'ready', engine: 'sqlite', migrations: { applied: [], pending: [] } };
const DECL = { store: { description: 'Notes.', vectors: true, engines: ['sqlite' as const, 'postgres' as const] } };

describe('the hub\'s stores service', () => {
  it('installs the database driver before keeping an external placement, and keeps nothing when that fails', async () => {
    const asked: string[] = [];
    let fail = false;
    const drivers = {
      ensure: (_record: unknown, _ref: InstanceRef, engine: string) => {
        asked.push(engine);
        return fail ? Promise.reject(new Error('The hub couldn\'t install the Postgres driver')) : Promise.resolve();
      },
    };
    const { stores, records, secrets } = storesOver(DECL, 200, drivers);
    await stores.place(REF, { placement: 'hub' }, ADMIN);
    expect(asked).toEqual([]);
    fail = true;
    await expect(stores.place(REF, { placement: 'external', engine: 'postgres', connection: 'postgres://u:p@db/x', schema: 'notes' }, ADMIN)).rejects.toThrow(/couldn't install/);
    expect(records.get('notes@main')?.store?.placement).toEqual({ placement: 'hub' });
    expect(secrets.size).toBe(0);
    fail = false;
    await stores.place(REF, { placement: 'external', engine: 'postgres', connection: 'postgres://u:p@db/x', schema: 'notes' }, ADMIN);
    expect(asked).toEqual(['postgres', 'postgres']);
    expect(records.get('notes@main')?.store?.placement).toMatchObject({ placement: 'external', engine: 'postgres' });
  });

  it('holds calls that run the system\'s code until its store reports ready', async () => {
    const { stores, connect } = storesOver(DECL, 2_000);
    connect(true);
    expect(await stores.holding(REF)).toBe(true);
    let through = false;
    const held = stores.hold(REF, 'run').then(() => { through = true; });
    await stores.hold(REF, 'control');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(through).toBe(false);
    await stores.report(LINK, { ...READY, state: 'migrating' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(through).toBe(false);
    await stores.report(LINK, READY);
    await held;
    expect(through).toBe(true);
    expect(await stores.holding(REF)).toBe(false);
  });

  it('refuses a held call once the hold runs out, as getting its storage ready', async () => {
    const { stores, connect } = storesOver(DECL, 30);
    connect(true);
    const error = await stores.hold(REF, 'hook').catch((e: unknown) => e);
    expect(error instanceof ApiError ? [error.status, error.code, error.message] : []).toEqual([503, 'STORE_NOT_READY', 'notes is getting its storage ready']);
  });

  it('refuses a held call at once when the system disconnects', async () => {
    const { stores, connect } = storesOver(DECL, 5_000);
    connect(true);
    const started = Date.now();
    const held = stores.hold(REF, 'run').catch((e: unknown) => e);
    await new Promise((resolve) => setTimeout(resolve, 20));
    connect(false);
    const error = await held;
    expect(error instanceof ApiError ? [error.status, error.code] : []).toEqual([503, 'SYSTEM_OFFLINE']);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('never holds a system without a store, and starts over on each connection', async () => {
    const plain = storesOver({});
    plain.connect(true);
    await expect(plain.stores.hold(REF, 'run')).resolves.toBeUndefined();
    const { stores, connect } = storesOver(DECL, 30);
    connect(true);
    await stores.report(LINK, READY);
    await expect(stores.hold(REF, 'run')).resolves.toBeUndefined();
    connect(false);
    connect(true);
    await expect(stores.hold(REF, 'run')).rejects.toThrow(/getting its storage ready/);
  });

  it("lets a hub store's file go at once when its connection is replaced mid-transaction", async () => {
    const { stores, connect } = storesOver(DECL);
    connect(true);
    await storeHost.open(REF);
    const { lease } = await storeHost.begin(REF);
    connect(true, true);
    // no wait for the lease to lapse: the next statement runs now, and the old lease is gone
    await expect(storeHost.run(REF, { sql: 'select 1 as one', params: [] })).resolves.toMatchObject({ rows: [{ one: 1 }] });
    await expect(storeHost.commit(REF, lease)).rejects.toThrow(/no longer open/);
    expect(stores.host).toBe(storeHost);
  });

  it('keeps a placement, sealing an external connection, and tells the welcome', async () => {
    const { stores, records, secrets } = storesOver(DECL);
    await stores.place(REF, { placement: 'external', engine: 'postgres', connection: 'postgres://u:p@db/notes', schema: 'notes' }, ADMIN);
    const placement = records.get('notes@main')?.store?.placement;
    expect(placement).toMatchObject({ placement: 'external', engine: 'postgres', schema: 'notes' });
    expect(placement?.placement === 'external' ? placement.connection.$secret : '').toMatch(/^sec_/);
    expect(JSON.stringify(placement)).not.toContain('u:p@db');
    const record = records.get('notes@main');
    if (record === undefined) { throw new Error('the instance'); }
    expect(await stores.welcome(record)).toEqual({ placement: 'external', engine: 'postgres', schema: 'notes', connection: 'postgres://u:p@db/notes' });
    // a new placement drops the old sealed connection
    await stores.place(REF, { placement: 'hub' }, ADMIN);
    expect(secrets.size).toBe(0);
    expect(await stores.welcome(records.get('notes@main') ?? record)).toEqual({ placement: 'hub' });
  });

  it('refuses a placement on an engine the store does not take', async () => {
    const { stores } = storesOver(DECL);
    await expect(stores.check(REF.system, { placement: 'external', engine: 'sqlserver', connection: 'sqlserver://u:p@db/x', schema: 'x' })).rejects.toThrow(/runs only on sqlite, postgres/);
    await expect(stores.check(REF.system, { placement: 'hub' })).resolves.toBeUndefined();
  });

  it('refuses a place for a store when the contract it knows keeps none, and leaves an unknown contract to the system', async () => {
    const known = storesOver({}).stores;
    const error = await known.check(REF.system, { placement: 'hub' }).catch((e: unknown) => e);
    expect(error instanceof ApiError ? [error.status, error.code, error.message] : []).toEqual([422, 'NO_STORE', 'notes keeps no store of its own, so there is nowhere to place one.']);
    // with the system is the default, and means nothing for a system that keeps no store
    await expect(known.check(REF.system, { placement: 'system' })).resolves.toBeUndefined();
    await expect(storesOver(undefined).stores.check(REF.system, { placement: 'hub' })).resolves.toBeUndefined();
  });

  it('serves the store endpoints only to an instance whose store is on the hub', async () => {
    const { stores, records } = storesOver(DECL);
    const record = records.get('notes@main');
    if (record === undefined) { throw new Error('the instance'); }
    await stores.welcome(record);
    expect(() => stores.onHub(LINK)).toThrow(/not kept on the hub/);
    await stores.place(REF, { placement: 'hub' }, ADMIN);
    await stores.welcome(records.get('notes@main') ?? record);
    expect(stores.onHub(LINK)).toEqual(REF);
  });

  it('lets a worker replica read its instance’s store on the hub, and nothing more', async () => {
    const { stores, records } = storesOver(DECL);
    await stores.place(REF, { placement: 'hub' }, ADMIN);
    const base = records.get('notes@main');
    if (base === undefined) { throw new Error('the instance'); }
    await stores.welcome(base);
    const replica = { system: REF.system, instance: InstanceName.parse('main-worker-1') };
    expect(await stores.welcomeReplica(replica, base)).toEqual({ placement: 'hub' });
    const link = { ...replica, boot: 'r1' };
    expect(stores.reader(link)).toBe(true);
    expect(stores.onHub(link)).toEqual(REF);
    expect(stores.reader(LINK)).toBe(false);
    // the host takes its reads and refuses its writes
    await storeHost.open(REF);
    await storeHost.run(REF, { sql: 'create table notes (id text primary key)', params: [] });
    await storeHost.run(REF, { sql: 'insert into notes values (?)', params: ['a'] });
    expect((await storeHost.run(REF, { sql: 'select id from notes', params: [] }, { readOnly: true })).rows).toEqual([{ id: 'a' }]);
    await expect(storeHost.run(REF, { sql: 'insert into notes values (?)', params: ['b'] }, { readOnly: true })).rejects.toMatchObject({ code: 'STORE_READ_ONLY' });
  });

  it('shows the store: what it holds, where, its last status and its file on the hub', async () => {
    const { stores, records, connect } = storesOver(DECL);
    await stores.place(REF, { placement: 'hub' }, ADMIN);
    connect(true);
    await stores.report(LINK, READY);
    await storeHost.open(REF);
    const view = await stores.view(REF);
    expect(view).toMatchObject({ system: 'notes', instance: 'main', decl: DECL.store, placement: { placement: 'hub' }, status: { state: 'ready', at: 1_000 }, holding: false });
    expect(view.file?.bytes).toBeGreaterThanOrEqual(0);
    // the hub counts a store it holds itself, as of the view
    expect(view.measure).toEqual({ bytes: view.file?.bytes, tables: [], at: 1_000 });
    expect(records.get('notes@main')?.store?.status?.state).toBe('ready');
    await expect(storesOver({}).stores.view(REF)).rejects.toThrow(/declares no store/);
  });

  it('shows a store with the system by what the system last counted, never an external connection', async () => {
    const { stores, connect } = storesOver(DECL);
    await stores.place(REF, { placement: 'external', engine: 'postgres', connection: 'postgres://u:p@db/notes', schema: 'notes' }, ADMIN);
    connect(true);
    const measure = { tables: [{ name: 'notes', rows: 7 }], at: 900 };
    await stores.report(LINK, { ...READY, engine: 'postgres', measure });
    const view = await stores.view(REF);
    expect(view.placement).toEqual({ placement: 'external', engine: 'postgres', schema: 'notes' });
    expect(view.measure).toEqual(measure);
    expect(view.file).toBeUndefined();
    expect(JSON.stringify(view)).not.toContain('u:p@db');
  });
});
