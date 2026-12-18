/**
 * Stores with the system, on real SQLite (better-sqlite3 with sqlite-vec) in a temporary folder: migrations (applied,
 * a second start a no-op, a changed or missing one refused, a failing one put back from its snapshot), the portable
 * column types, vectors, and the keeper holding calls until the store is ready.
 */
import { mkdir, mkdtemp, readdir, rm, symlink, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ApiError } from '@ayepi/core';
import { store, system, type StoreDb, type SystemStore } from '@fnloom/sdk';
import { LINK_PROTOCOL, STORE_SQLITE_LINKS, SystemPackageManifest, type MigrationId, type StoreStatusReport } from '@fnloom/core';
import { packageProblems } from '../package.ts';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ScopedLog, systemLogger } from '../log.ts';
import type { HubAccess, HubLink } from '../link.ts';
import { SQLITE_DRIVER_MODULES, loadStoreDriver, localStorePaths, openLocalStore, pruneSnapshots, restoreSnapshot, type StoreConnection } from './engines.ts';
import { StoreKeeper, systemStore } from './keeper.ts';
import { MigrationFailed, MigrationRefused, migration, runMigrations, type Migration } from './migrations.ts';
import { PortablePlugin, t } from './portable.ts';
import { createVectorSet } from './vectors.ts';

interface NotesDb extends StoreDb {
  notes: { id: string; title: string; tags: string[] | null; done: boolean; created_at: Date };
}

const NOTES: Migration[] = [
  migration('001-notes', async (db) => {
    await db.schema.createTable('notes')
      .addColumn('id', 'text', (c) => c.primaryKey())
      .addColumn('title', 'text', (c) => c.notNull())
      .addColumn('done', t.bool(), (c) => c.notNull().defaultTo(0))
      .addColumn('created_at', t.timestamp(), (c) => c.notNull())
      .execute();
    await db.vectors.create('note_text', { dimensions: 3 });
  }),
  migration('002-tags', async (db) => {
    await db.schema.alterTable('notes').addColumn('tags', t.json()).execute();
  }),
];

/** The store typed by the test's own tables. */
function notesOf(kept: SystemStore<StoreDb> | undefined): SystemStore<NotesDb> {
  if (kept === undefined) { throw new Error('the store is not open'); }
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the test's migrations make exactly these tables
  return kept as unknown as SystemStore<NotesDb>;
}

let dir: string;
const opened: StoreConnection[] = [];
const now = (): number => Date.UTC(2026, 10, 28, 12, 0, 0);

async function open(): Promise<StoreConnection> {
  const connection = await openLocalStore(dir, now);
  opened.push(connection);
  return connection;
}

beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'harness-store-')); });
afterEach(async () => {
  for (const connection of opened.splice(0)) { await connection.close().catch(() => undefined); }
  await rm(dir, { recursive: true, force: true });
});

describe('migrations', () => {
  it('apply in order, record each with its checksum, and do nothing on the next start', async () => {
    const first = await runMigrations(await open(), NOTES);
    expect(first.pending).toEqual([]);
    expect(first.applied.map((m) => m.id)).toEqual(['001-notes', '002-tags']);
    expect(first.applied.map((m) => m.checksum)).toEqual(NOTES.map((m) => m.checksum));
    await opened[0]?.close();
    opened.splice(0);
    let ran = 0;
    const again = await runMigrations(await open(), NOTES, { beforePending: () => { ran += 1; return Promise.resolve(); } });
    expect(ran).toBe(0);
    expect(again.applied.map((m) => m.id)).toEqual(['001-notes', '002-tags']);
  });

  it('run only the new ones when the list grows', async () => {
    await runMigrations(await open(), NOTES.slice(0, 1));
    const pending: MigrationId[][] = [];
    const status = await runMigrations(opened[0] ?? await open(), NOTES, { beforePending: (before) => { pending.push([...before.pending]); return Promise.resolve(); } });
    expect(pending).toEqual([['002-tags']]);
    expect(status.applied).toHaveLength(2);
  });

  it('refuse a migration that changed since it ran, and one that is gone', async () => {
    await runMigrations(await open(), NOTES);
    const changed = [NOTES[0], migration('002-tags', async (db) => { await db.schema.alterTable('notes').addColumn('labels', t.json()).execute(); })].filter((m) => m !== undefined);
    await expect(runMigrations(opened[0] ?? await open(), changed)).rejects.toBeInstanceOf(MigrationRefused);
    await expect(runMigrations(opened[0] ?? await open(), changed)).rejects.toThrow(/002-tags changed since it ran/);
    await expect(runMigrations(opened[0] ?? await open(), NOTES.slice(0, 1))).rejects.toThrow(/002-tags ran on this store but is no longer/);
  });

  it('still refuse a changed migration whose record lost its checksum to a crash', async () => {
    const connection = await open();
    await runMigrations(connection, NOTES);
    // a crash after the Migrator wrote the record row but before the checksum was copied onto it
    await sql`update _store_migrations set checksum = null where name = '002-tags'`.execute(connection.db);
    const changed = [NOTES[0], migration('002-tags', async (db) => { await db.schema.alterTable('notes').addColumn('labels', t.json()).execute(); })].filter((m) => m !== undefined);
    await expect(runMigrations(connection, changed)).rejects.toThrow(/002-tags changed since it ran/);
    // and the unchanged list starts, with the checksum copied back onto the record
    const status = await runMigrations(connection, NOTES);
    expect(status.applied.map((m) => m.checksum)).toEqual(NOTES.map((m) => m.checksum));
  });

  it('refuse a list out of order or with an id twice', async () => {
    const [a, b] = NOTES;
    if (a === undefined || b === undefined) { throw new Error('two migrations'); }
    await expect(runMigrations(await open(), [b, a])).rejects.toThrow(/listed after/);
    await expect(runMigrations(opened[0] ?? await open(), [a, a])).rejects.toThrow(/listed twice/);
  });

  it('report a failing migration by its id', async () => {
    const failing = [...NOTES, migration('003-broken', async (db) => { await db.schema.createTable('notes').addColumn('id', 'text').execute(); })];
    const error = await runMigrations(await open(), failing).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MigrationFailed);
    expect(error instanceof MigrationFailed ? error.migration : '').toBe('003-broken');
  });
});

describe('portable columns and vectors on SQLite', () => {
  it('writes an array as JSON where a row is written, and binds it as an array anywhere else', () => {
    const db = new Kysely<{ notes: { id: string; tags: unknown } }>({
      dialect: {
        createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(),
        createIntrospector: (kysely) => new PostgresIntrospector(kysely), createQueryCompiler: () => new PostgresQueryCompiler(),
      },
      plugins: [new PortablePlugin('postgres')],
    });
    const insert = db.insertInto('notes').values({ id: 'a', tags: ['x', 'y'] }).compile();
    expect(insert.parameters).toEqual(['a', '["x","y"]']);
    const update = db.updateTable('notes').set({ tags: ['z'] }).where('id', '=', 'a').compile();
    expect(update.parameters).toEqual(['["z"]', 'a']);
    const select = db.selectFrom('notes').select('id').where(sql<boolean>`id = any(${['a', 'b']})`).compile();
    expect(select.parameters).toEqual([['a', 'b']]);
  });

  it('refuses a vector set larger than its engine takes', async () => {
    const connection = await open();
    // SQL Server 2025's VECTOR holds 1998 numbers at most; refused before any SQL reaches the database
    await expect(createVectorSet(connection.db, { engine: 'sqlserver', schema: 'notes' }, 'big', 2_000)).rejects.toThrow(/1 to 1998 on sqlserver/);
    await expect(createVectorSet(connection.db, connection.place, 'big', 9_000)).rejects.toThrow(/1 to 8192 on sqlite/);
    await createVectorSet(connection.db, connection.place, 'fits', 1_998);
  });

  it('write and read dates, booleans and JSON as the system wrote them, in and out of transactions', async () => {
    const connection = await open();
    await runMigrations(connection, NOTES);
    const db = notesOf(systemStore(connection.db, connection.place));
    const created = new Date(Date.UTC(2026, 0, 2, 3, 4, 5));
    await db.insertInto('notes').values({ id: 'a', title: 'Milk', tags: ['shop', 'home'], done: true, created_at: created }).execute();
    await db.transaction().execute(async (tx) => {
      await tx.insertInto('notes').values({ id: 'b', title: 'Bread', tags: null, done: false, created_at: created }).execute();
      await tx.vectors('note_text').upsert('b', [0, 1, 0]);
    });
    const rows = await db.selectFrom('notes').selectAll().orderBy('id').execute();
    expect(rows).toEqual([
      { id: 'a', title: 'Milk', tags: ['shop', 'home'], done: true, created_at: created },
      { id: 'b', title: 'Bread', tags: null, done: false, created_at: created },
    ]);
    // the engine stores them its own way
    const raw = await connection.db.selectFrom('notes').select(['created_at']).where('id', '=', 'a').executeTakeFirst();
    expect(raw).toEqual({ created_at: created });
    expect(db.engine).toBe('sqlite');
  });

  it('roll a failed transaction back, vectors with it', async () => {
    const connection = await open();
    await runMigrations(connection, NOTES);
    const db = systemStore(connection.db, connection.place);
    await expect(db.transaction().execute(async (tx) => {
      await tx.vectors('note_text').upsert('x', [1, 0, 0]);
      throw new Error('stop');
    })).rejects.toThrow('stop');
    expect(await db.vectors('note_text').nearest([1, 0, 0])).toEqual([]);
  });

  it('keep vectors by key: nearest first, among keys, replaced and removed', async () => {
    const connection = await open();
    await runMigrations(connection, NOTES);
    const vectors = systemStore(connection.db, connection.place).vectors('note_text');
    await vectors.upsert('east', [1, 0, 0]);
    await vectors.upsert('north', [0, 1, 0]);
    await vectors.upsert('up', [0, 0, 1]);
    const near = await vectors.nearest([0.9, 0.1, 0], { k: 2 });
    expect(near.map((hit) => hit.key)).toEqual(['east', 'north']);
    expect(near[0]?.score).toBeGreaterThan(0.9);
    expect((await vectors.nearest([1, 0, 0], { keys: ['up', 'north'] })).map((hit) => hit.key)).toEqual(['north', 'up']);
    await vectors.upsert('east', [0, 0, 1]);
    expect((await vectors.nearest([0, 0, 1], { k: 1 }))[0]?.key).toMatch(/^(east|up)$/);
    await vectors.remove(['east', 'up']);
    expect((await vectors.nearest([0, 0, 1])).map((hit) => hit.key)).toEqual(['north']);
    await expect(vectors.upsert('bad', [1, 2])).rejects.toThrow(/holds vectors of 3 numbers/);
    await expect(systemStore(connection.db, connection.place).vectors('missing').nearest([1, 2, 3])).rejects.toThrow(/no vector set missing/);
  });

  it('refuse making a vector set again at another size', async () => {
    const connection = await open();
    await expect(runMigrations(connection, [...NOTES, migration('003-resize', async (db) => { await db.vectors.create('note_text', { dimensions: 4 }); })]))
      .rejects.toThrow(/made with 3 dimensions, not 4/);
  });

  it('keep the newest snapshots only', async () => {
    const snapshots = localStorePaths(dir).snapshots;
    const connection = await open();
    for (let i = 0; i < 5; i += 1) { await connection.snapshot?.(); await new Promise((r) => setTimeout(r, 2)); }
    await pruneSnapshots(snapshots);
    expect((await readdir(snapshots)).length).toBeLessThanOrEqual(3);
  });
});

/** A hub link that records each store status the keeper reports. */
function recordingHub(reports: StoreStatusReport[]): HubAccess {
  const link = {
    call: (name: string, body: StoreStatusReport) => {
      if (name === 'storeStatus') { reports.push(body); }
      return Promise.resolve(undefined);
    },
  };
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the keeper calls only storeStatus on it here
  const hub = link as unknown as HubLink;
  return { ready: () => Promise.resolve(hub), now: () => hub, limits: () => ({ maxFrame: 1_000_000, maxChunk: 64_000, heartbeat: 1_000 }) };
}

function keeper(migrations: readonly Migration[], reports: StoreStatusReport[], hold = 2_000): StoreKeeper {
  return new StoreKeeper({
    system: 'notes', decl: store({ description: 'Notes.', vectors: true }), migrations, dataDir: dir, hub: recordingHub(reports),
    log: new ScopedLog(systemLogger({ level: 'error', json: false, sink: () => undefined, console: 'none' }), {}), now, signal: new AbortController().signal, hold,
  });
}

describe('putting a snapshot back', () => {
  it('leaves the file as it was when the copy fails', async () => {
    const paths = localStorePaths(dir);
    const connection = await open();
    await runMigrations(connection, NOTES.slice(0, 1));
    await notesOf(systemStore(connection.db, connection.place)).insertInto('notes').values({ id: 'kept', title: 'Kept', done: false, created_at: new Date() }).execute();
    await connection.close();
    await expect(restoreSnapshot(paths.file, paths.snapshots, 'missing.db')).rejects.toThrow();
    const again = await open();
    expect(await notesOf(systemStore(again.db, again.place)).selectFrom('notes').select('id').execute()).toEqual([{ id: 'kept' }]);
  });
});

/** The folder a package this test resolves is in (sqlite-vec's exports leave out its package.json). */
function packageDir(name: string): string {
  let at = dirname(createRequire(import.meta.url).resolve(name));
  while (!existsSync(join(at, 'package.json')) && dirname(at) !== at) { at = dirname(at); }
  return at;
}

describe("a store's SQLite drivers", () => {
  /** An importer for a system with no drivers of its own: a bare name isn't found, a resolved file is. */
  const calls: string[] = [];
  const bundled = (name: string): Promise<unknown> => {
    calls.push(name);
    return name.startsWith('file:') ? import(/* @vite-ignore */ name) : Promise.reject(new Error(`Cannot find package '${name}'`));
  };
  beforeEach(() => { calls.length = 0; });

  it("come from the hub's drivers folder when the system has none of its own", async () => {
    const drivers = join(dir, 'store-drivers');
    await mkdir(join(drivers, STORE_SQLITE_LINKS, 'node_modules'), { recursive: true });
    const links = SQLITE_DRIVER_MODULES.map((name) => join(drivers, STORE_SQLITE_LINKS, 'node_modules', name));
    try {
      for (const [i, name] of SQLITE_DRIVER_MODULES.entries()) { await symlink(packageDir(name), links[i] ?? '', process.platform === 'win32' ? 'junction' : 'dir'); }
      const { default: Database } = await loadStoreDriver('better-sqlite3', drivers, bundled);
      const vec = await loadStoreDriver('sqlite-vec', drivers, bundled);
      expect(calls).toEqual(['better-sqlite3', expect.stringMatching(/^file:.*better-sqlite3/), 'sqlite-vec', expect.stringMatching(/^file:.*sqlite-vec/)]);
      const database = new Database(':memory:');
      vec.load(database);
      expect(z.object({ v: z.string() }).parse(database.prepare('select vec_version() as v').get()).v).toMatch(/^v/);
      database.close();
    } finally {
      // the links themselves, before the folder is removed: never what they point at
      for (const link of links) { await unlink(link).catch(() => undefined); }
    }
  });

  it("are the system's own first, without looking in the drivers folder", async () => {
    const own = (name: string): Promise<unknown> => { calls.push(name); return import(/* @vite-ignore */ name); };
    await expect(loadStoreDriver('better-sqlite3', join(dir, 'nowhere'), own)).resolves.toHaveProperty('default');
    expect(calls).toEqual(['better-sqlite3']);
  });

  it('say what to do when neither the system nor the drivers folder has them', async () => {
    const drivers = join(dir, 'empty-drivers');
    await expect(loadStoreDriver('sqlite-vec', drivers, bundled)).rejects.toThrow(/The store needs the sqlite-vec package.*links its own copy into .*empty-drivers.sqlite.*restart the system/);
    await expect(loadStoreDriver('better-sqlite3', undefined, bundled)).rejects.toThrow(/list it in system\.json's server\.external/);
  });
});

describe('a package with a store', () => {
  it('must list its SQLite drivers in server.external', () => {
    const notes = system('notes', { description: 'Notes.' }).with({ store: store({ description: 'Notes.' }) });
    const manifest = SystemPackageManifest.parse({ format: 1, name: 'notes', version: '0.1.0', description: 'Notes.', protocol: LINK_PROTOCOL, server: { entry: 'server/main.ts', external: { 'better-sqlite3': '^12.4.1' } } });
    expect(packageProblems(notes, manifest)).toEqual([expect.stringMatching(/server\.external must list sqlite-vec/)]);
    const listed = SystemPackageManifest.parse({ ...manifest, server: { ...manifest.server, external: { 'better-sqlite3': '^12.4.1', 'sqlite-vec': '^0.1.7-alpha.2' } } });
    expect(packageProblems(notes, listed)).toEqual([]);
    expect(packageProblems(system('notes', { description: 'No store.' }), manifest)).toEqual([]);
  });
});

describe('the store keeper', () => {
  it('opens and migrates, reporting each state, and lets held calls through once ready', async () => {
    const reports: StoreStatusReport[] = [];
    const kept = keeper(NOTES, reports);
    const waiting = kept.whenReady();
    await kept.open(undefined);
    await expect(waiting).resolves.toBeUndefined();
    expect(reports.map((r) => r.state)).toEqual(['preparing', 'migrating', 'ready']);
    expect(reports.at(-1)?.migrations.applied.map((m) => m.id)).toEqual(['001-notes', '002-tags']);
    expect(kept.store.engine).toBe('sqlite');
    await kept.close();
  });

  it('puts the snapshot back when a migration fails, and refuses calls with why', async () => {
    const reports: StoreStatusReport[] = [];
    const first = keeper(NOTES.slice(0, 1), reports);
    await first.open(undefined);
    await notesOf(first.store).insertInto('notes').values({ id: 'kept', title: 'Kept', done: false, created_at: new Date() }).execute();
    await first.close();
    const broken = migration('002-half', async (db) => {
      await db.schema.createTable('extra').addColumn('id', 'text').execute();
      await db.schema.createTable('extra').addColumn('id', 'text').execute();
    });
    const second = keeper([...NOTES.slice(0, 1), broken], reports);
    await second.open(undefined);
    expect(second.state).toBe('failed');
    expect(reports.at(-1)?.state).toBe('failed');
    expect(reports.at(-1)?.error).toMatch(/002-half failed/);
    // put back from the snapshot: what had run before is applied, the failed one still pending
    expect(reports.at(-1)?.migrations.applied.map((m) => m.id)).toEqual(['001-notes']);
    expect(reports.at(-1)?.migrations.pending).toEqual(['002-half']);
    await expect(second.whenReady()).rejects.toThrow(/can't open its store/);
    // the half-made table went with the snapshot: the store is as it was before
    const third = keeper(NOTES.slice(0, 1), reports);
    await third.open(undefined);
    expect(third.state).toBe('ready');
    expect(await notesOf(third.store).selectFrom('notes').select('id').execute()).toEqual([{ id: 'kept' }]);
    await expect(sql`select * from extra`.execute(notesOf(third.store))).rejects.toThrow(/no such table: extra/);
    await third.close();
  });

  it('keeps calls waiting until the hold runs out, then refuses them as getting ready', async () => {
    const reports: StoreStatusReport[] = [];
    const kept = keeper(NOTES, reports, 30);
    const error = await kept.whenReady().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error instanceof ApiError ? error.message : '').toBe('notes is getting its storage ready');
  });

  it('sends a status report again when the hub did not take it', async () => {
    const reports: StoreStatusReport[] = [];
    let refuse = 2;
    const link = {
      call: (name: string, body: StoreStatusReport) => {
        if (name !== 'storeStatus') { return Promise.resolve(undefined); }
        if (body.state === 'ready' && refuse > 0) { refuse -= 1; return Promise.reject(new Error('the link dropped the frame')); }
        reports.push(body);
        return Promise.resolve(undefined);
      },
    };
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the keeper calls only storeStatus on it here
    const hub = link as unknown as HubLink;
    const kept = new StoreKeeper({
      system: 'notes', decl: store({ description: 'Notes.' }), migrations: NOTES, dataDir: dir, resend: 5,
      hub: { ready: () => Promise.resolve(hub), now: () => hub, limits: () => ({ maxFrame: 1_000_000, maxChunk: 64_000, heartbeat: 1_000 }) },
      log: new ScopedLog(systemLogger({ level: 'error', json: false, sink: () => undefined, console: 'none' }), {}), now, signal: new AbortController().signal, hold: 100,
    });
    await kept.open(undefined);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(reports.map((r) => r.state)).toEqual(['preparing', 'migrating', 'ready']);
    await kept.close();
  });

  it('says it is not ready before closing the store to open it elsewhere', async () => {
    const reports: StoreStatusReport[] = [];
    const kept = keeper(NOTES, reports);
    await kept.open(undefined);
    const states: Array<[string, boolean]> = [];
    const opening = kept.open({ placement: 'hub' });
    states.push([kept.state, kept.connection !== undefined]);
    await opening;
    expect(states[0]).toEqual(['preparing', false]);
    expect(reports.map((r) => r.state).slice(0, 4)).toEqual(['preparing', 'migrating', 'ready', 'preparing']);
    await kept.close();
  });

  it('refuses a placement the store does not accept', async () => {
    const reports: StoreStatusReport[] = [];
    const kept = new StoreKeeper({
      system: 'notes', decl: store({ description: 'Notes.', engines: ['postgres'] }), migrations: [], dataDir: dir, hub: recordingHub(reports),
      log: new ScopedLog(systemLogger({ level: 'error', json: false, sink: () => undefined, console: 'none' }), {}), now, signal: new AbortController().signal, hold: 100,
    });
    await kept.open({ placement: 'hub' });
    expect(reports.at(-1)?.state).toBe('failed');
    expect(reports.at(-1)?.error).toMatch(/runs only on postgres/);
  });
});
