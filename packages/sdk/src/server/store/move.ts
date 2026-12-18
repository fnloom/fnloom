/**
 * Moving a store, the system's side. The hub decides a move and holds calls; the copy itself runs here, in the
 * system's process, because only the system reaches all three places a store can be: its own file, an external
 * database (with the drivers it ships), and the hub's file (over its link). The hub's side is `hub/src/stores/moves.ts`.
 *
 * A move is three calls from the hub:
 * 1. `storeProbe`, before anything changes: is the target reachable, empty, and able to hold the store's vectors?
 * 2. `storeMove`: the keeper closes the store (it reports `moving`), and the store is copied:
 *    - **SQLite to SQLite** (hub and system): a whole copy (`VACUUM INTO`) crosses the link in chunks
 *      (`storeExport`/`storeDownload` from the hub, `storeUpload`/`storeUploadDone` to it), checked by sha-256 at the
 *      far end;
 *    - **to or from Postgres or SQL Server**: the target gets the same migrations on an empty schema, every table is
 *      copied in pages (vector sets too, re-inserted), the migration record is copied over, and every table's row
 *      count is compared. A SQLite side is a local file then: the hub's store is downloaded first, and a store bound
 *      for the hub is built locally and uploaded.
 *    A failure throws the copy away and opens the store where it was.
 * 3. `storeMoveEnd`: `switched` keeps the old copy with the system as a backup (`<data>/store/backups/`) and opens
 *    the store on its new placement; `aborted` throws the new copy away and opens the old one again.
 *
 * Nothing on the old side is changed before `switched`, so a move that fails part-way leaves the old placement live.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open as openFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { sql } from 'kysely';
import {
  NO_MOVE_PROGRESS, STORE_MIGRATIONS_TABLE, STORE_MOVE_CHUNK, STORE_MOVE_PAGE, VECTOR_DIMENSIONS_MAX, storeEngineOf, storePlacementProblems,
  type StoreDecl, type StoreEngine, type StoreMoveId, type StoreMoveProgress, type StoreOpen,
} from '@fnloom/core';
import { z } from 'zod';
import type { HubAccess } from '../link.ts';
import type { ScopedLog } from '../log.ts';
import { messageOf } from '../wire.ts';
import { localStorePaths, openSqliteFile, openSqliteStore, snapshotName, type StoreConnection } from './engines.ts';
import type { StoreKeeper } from './keeper.ts';
import { runMigrations } from './migrations.ts';
import { VECTORS_TABLE, hasTable, storeTable, vectorSet, type AnyKysely, type StorePlace } from './vectors.ts';

/** What a move needs from the system. */
export interface StoreMoverParts {
  readonly decl: StoreDecl;
  readonly keeper: StoreKeeper;
  /** The instance's data folder. */
  readonly dataDir: string;
  readonly hub: HubAccess;
  readonly log: ScopedLog;
  readonly now: () => number;
  readonly signal: AbortSignal;
  /** The hub's drivers folder (`FNLOOM_STORE_DRIVERS`), where SQLite's drivers are found when the system has none. */
  readonly drivers?: string | undefined;
}

/** What a finished copy carried. */
export interface MoveCopied {
  readonly tables: number;
  readonly rows: number;
  readonly bytes: number;
}

/** A backup a switched move left with the system. */
export interface LocalBackup {
  readonly id: string;
  readonly bytes: number;
}

const VectorRow = z.object({ name: z.string(), dimensions: z.coerce.number().int() });
const NameRow = z.object({ name: z.string() });
const CountRow = z.object({ n: z.coerce.number() });
const VectorText = z.object({ key: z.string(), v: z.string() });
const MigrationRecord = z.object({ name: z.string(), timestamp: z.string(), checksum: z.string().nullable().optional() });

/** Whether a table is the SDK's own bookkeeping (migrated on the target, never copied as rows) or a vector set's. */
function bookkeeping(name: string): boolean {
  return name.startsWith('_store_') || name.startsWith('_vec_');
}

/** The sha-256 of a file, hex. */
export async function fileHash(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) { hash.update(z.instanceof(Buffer).parse(chunk)); }
  return hash.digest('hex');
}

/** The vector sets a store holds, with their sizes. */
async function vectorSizes(db: AnyKysely, place: StorePlace): Promise<Array<{ name: string; dimensions: number }>> {
  if (!await hasTable(db, place, VECTORS_TABLE)) { return []; }
  return (await db.selectFrom(VECTORS_TABLE).select(['name', 'dimensions']).execute()).map((row) => VectorRow.parse(row));
}

/** The store's own tables (not the SDK's bookkeeping or vector sets), in a steady order. */
async function userTables(db: AnyKysely, place: StorePlace): Promise<string[]> {
  const rows = place.engine === 'sqlite'
    ? await sql`select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name`.execute(db)
    : await sql`select table_name as name from information_schema.tables where table_schema = ${place.schema ?? ''} and table_type = 'BASE TABLE' order by table_name`.execute(db);
  return rows.rows.map((row) => NameRow.parse(row).name).filter((name) => !bookkeeping(name));
}

/** How many rows a table, or a vector set, holds. */
async function countOf(db: AnyKysely, place: StorePlace, table: string): Promise<number> {
  const result = await sql`select count(*) as n from ${storeTable(place, table)}`.execute(db);
  return CountRow.parse(result.rows[0] ?? { n: 0 }).n;
}

/** Whether a store is empty: no migration has run on it. */
async function isEmpty(db: AnyKysely, place: StorePlace): Promise<boolean> {
  if (!await hasTable(db, place, STORE_MIGRATIONS_TABLE)) { return true; }
  return await countOf(db, place, STORE_MIGRATIONS_TABLE) === 0;
}

/** Problems with the store's vector sets on an engine: a set larger than the engine takes. */
function vectorProblems(sets: ReadonlyArray<{ name: string; dimensions: number }>, engine: StoreEngine): string[] {
  const most = VECTOR_DIMENSIONS_MAX[engine];
  return sets.filter((set) => set.dimensions > most)
    .map((set) => `Vector set ${set.name} holds vectors of ${set.dimensions} numbers, and ${engine} takes ${most} at most.`);
}

/** Moves one instance's store. */
export class StoreMover {
  readonly #parts: StoreMoverParts;

  constructor(parts: StoreMoverParts) {
    this.#parts = parts;
  }

  /** What stands in the way of moving the store to `to`, in plain words; empty when nothing does. */
  async probe(to: StoreOpen): Promise<string[]> {
    const { decl, keeper } = this.#parts;
    const problems = storePlacementProblems(decl, to);
    if (problems.length > 0) { return problems; }
    const current = keeper.connection;
    if (current === undefined) { return [`The store isn't ready (it is ${keeper.state}), so it can't move now.`]; }
    if (current.memory === true) { return ['The store is held in memory (for a test), so it has no file to move: give the test a folder for it (localStoreConnect).']; }
    const sets = await vectorSizes(current.db, current.place);
    problems.push(...vectorProblems(sets, storeEngineOf(to)));
    if (to.placement !== 'external' || problems.length > 0) { return problems; }
    let target: StoreConnection;
    try {
      // opening it checks the database can hold vectors when the store keeps them (pgvector, SQL Server 2025)
      target = await keeper.connect(to);
    } catch (error) {
      return [...problems, `The ${to.engine} database can't be used: ${messageOf(error)}`];
    }
    try {
      if (!await isEmpty(target.db, target.place)) {
        problems.push(`Schema ${to.schema} already holds a store (it has applied migrations): move to an empty schema.`);
      }
    } finally {
      await target.close().catch(() => undefined);
    }
    return problems;
  }

  /**
   * Close the store and copy it from `from` to `to` (see the module comment). On a failure the copy is thrown away,
   * the store opens on `from` again, and the error is thrown.
   */
  async copy(move: StoreMoveId, from: StoreOpen, to: StoreOpen): Promise<MoveCopied> {
    const { keeper, log } = this.#parts;
    const paths = localStorePaths(this.#parts.dataDir);
    const progress = new ProgressReporter(this.#parts.hub, move, this.#parts.signal);
    await keeper.suspend();
    try {
      await rm(paths.moving, { recursive: true, force: true });
      await mkdir(paths.moving, { recursive: true });
      const copied = await this.#copy(move, from, to, progress);
      log.info('store.move-copied', { move, from: from.placement, to: to.placement, ...copied });
      return copied;
    } catch (error) {
      log.error('store.move-failed', { move, from: from.placement, to: to.placement, error: messageOf(error) });
      await rm(paths.moving, { recursive: true, force: true }).catch(() => undefined);
      void keeper.resume(from);
      throw error;
    }
  }

  /** End a move: keep the old copy and open the new one (`switched`), or throw the new copy away (`aborted`). */
  async end(move: StoreMoveId, outcome: 'switched' | 'aborted', from: StoreOpen, to: StoreOpen): Promise<LocalBackup[]> {
    const { keeper, log } = this.#parts;
    const paths = localStorePaths(this.#parts.dataDir);
    const backups: LocalBackup[] = [];
    if (outcome === 'switched') {
      // a store with the system left behind (it moved away before, or was kept): kept as a backup, never lost
      if (from.placement === 'system' || to.placement === 'system') {
        const kept = await this.#backUpLocal();
        if (kept !== undefined) { backups.push(kept); }
      }
      if (to.placement === 'system') { await rename(join(paths.moving, 'next.db'), paths.file); }
    }
    await rm(paths.moving, { recursive: true, force: true }).catch(() => undefined);
    log.info('store.move-ended', { move, outcome, backups: backups.map((b) => b.id) });
    void keeper.resume(outcome === 'switched' ? to : from);
    return backups;
  }

  /** Delete one backup with the system, or the whole store folder (the instance was removed with "delete it"). */
  async discard(what: { what: 'store' } | { what: 'backup'; backup: string }): Promise<void> {
    const paths = localStorePaths(this.#parts.dataDir);
    if (what.what === 'store') {
      await this.#parts.keeper.close();
      await rm(paths.dir, { recursive: true, force: true });
      return;
    }
    await rm(join(paths.backups, what.backup), { force: true });
  }

  // ─── Inside ─────────────────────────────────────────────────────────────────

  async #copy(move: StoreMoveId, from: StoreOpen, to: StoreOpen, progress: ProgressReporter): Promise<MoveCopied> {
    const paths = localStorePaths(this.#parts.dataDir);
    const sqliteFrom = from.placement !== 'external';
    const sqliteTo = to.placement !== 'external';
    // a SQLite source becomes a whole local copy first: the hub's downloaded, the system's own vacuumed
    const sourceFile = join(paths.moving, 'source.db');
    if (sqliteFrom) {
      progress.set({ step: 'exporting' });
      if (from.placement === 'hub') { await this.#download(move, sourceFile, progress); } else { await this.#vacuumLocal(sourceFile); }
    }
    let targetFile: string | undefined;
    let copied: MoveCopied;
    if (sqliteFrom && sqliteTo) {
      targetFile = sourceFile;
      copied = { tables: 0, rows: 0, bytes: (await stat(sourceFile)).size };
    } else {
      const source = sqliteFrom ? await openSqliteStore(sourceFile, this.#parts.drivers) : await this.#parts.keeper.connect(from);
      let target: StoreConnection | undefined;
      try {
        if (sqliteTo) {
          targetFile = join(paths.moving, 'target.db');
          target = await openSqliteStore(targetFile, this.#parts.drivers);
        } else {
          target = await this.#parts.keeper.connect(to);
        }
        copied = await this.#copyTables(source, target, progress);
      } finally {
        await target?.close().catch(() => undefined);
        await source.close().catch(() => undefined);
      }
      if (targetFile !== undefined) { copied = { ...copied, bytes: (await stat(targetFile)).size }; }
    }
    if (targetFile !== undefined && to.placement === 'hub') { await this.#upload(move, targetFile, progress); }
    if (targetFile !== undefined && to.placement === 'system') { await rename(targetFile, join(paths.moving, 'next.db')); }
    await progress.flush();
    return copied;
  }

  /** A whole copy of the store with the system (`VACUUM INTO`), from its file, which the keeper has closed. */
  async #vacuumLocal(dest: string): Promise<void> {
    const paths = localStorePaths(this.#parts.dataDir);
    const database = await openSqliteFile(paths.file, this.#parts.drivers);
    try {
      database.prepare('vacuum into ?').run(dest);
    } finally {
      database.close();
    }
  }

  /** Download the hub's whole copy of its store, checking its sha-256. */
  async #download(move: StoreMoveId, dest: string, progress: ProgressReporter): Promise<void> {
    const { hub, signal } = this.#parts;
    const link = await hub.ready(signal);
    const { bytes, hash } = await link.call('storeExport', { move }, { signal });
    progress.set({ step: 'transferring', bytes: { done: 0, total: bytes } });
    const handle = await openFile(dest, 'w');
    try {
      for (let offset = 0; offset < bytes; offset += STORE_MOVE_CHUNK) {
        const { chunk } = await (await hub.ready(signal)).call('storeDownload', { move, offset, length: Math.min(STORE_MOVE_CHUNK, bytes - offset) }, { signal });
        const part = Buffer.from(chunk, 'base64');
        await handle.write(part, 0, part.length, offset);
        progress.set({ bytes: { done: offset + part.length, total: bytes } });
      }
    } finally {
      await handle.close();
    }
    progress.set({ step: 'checking' });
    const got = await fileHash(dest);
    if (got !== hash) { throw new Error(`The copy from the hub didn't arrive whole (its sha-256 is ${got.slice(0, 12)}…, the hub's ${hash.slice(0, 12)}…).`); }
  }

  /** Upload a whole SQLite copy to the hub, which checks its size and sha-256. */
  async #upload(move: StoreMoveId, file: string, progress: ProgressReporter): Promise<void> {
    const { hub, signal } = this.#parts;
    const bytes = (await stat(file)).size;
    const hash = await fileHash(file);
    progress.set({ step: 'transferring', bytes: { done: 0, total: bytes } });
    const handle = await openFile(file, 'r');
    try {
      const buffer = Buffer.alloc(STORE_MOVE_CHUNK);
      for (let offset = 0; offset < bytes; offset += STORE_MOVE_CHUNK) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(STORE_MOVE_CHUNK, bytes - offset), offset);
        await (await hub.ready(signal)).call('storeUpload', { move, offset, chunk: buffer.subarray(0, bytesRead).toString('base64') }, { signal });
        progress.set({ bytes: { done: offset + bytesRead, total: bytes } });
      }
    } finally {
      await handle.close();
    }
    progress.set({ step: 'checking' });
    await (await hub.ready(signal)).call('storeUploadDone', { move, bytes, hash }, { signal });
  }

  /**
   * Copy a store's tables into an empty target: the same migrations first, then each table in pages, each vector set,
   * and the migration record; then every row count is compared.
   */
  async #copyTables(source: StoreConnection, target: StoreConnection, progress: ProgressReporter): Promise<MoveCopied> {
    const migrations = this.#parts.keeper.migrations;
    // the source is checked against the migrations (and its portable columns learned), the target given them
    await runMigrations(source, migrations);
    if (!await isEmpty(target.db, target.place)) { throw new Error('The target already holds a store (it has applied migrations): move to an empty one.'); }
    progress.set({ step: 'migrating' });
    await runMigrations(target, migrations);
    const tables = await userTables(source.db, source.place);
    const sets = await vectorSizes(source.db, source.place);
    const problems = vectorProblems(sets, target.place.engine);
    if (problems.length > 0) { throw new Error(problems.join(' ')); }
    const total = tables.length + sets.length;
    let rows = 0;
    progress.set({ step: 'copying', tables: { done: 0, total } });
    for (const [index, table] of tables.entries()) {
      progress.set({ table, tables: { done: index, total } });
      rows += await copyTable(source, target, table, (n) => { progress.set({ rows: rows + n }); });
      progress.set({ rows });
    }
    for (const [index, set] of sets.entries()) {
      progress.set({ table: `vectors ${set.name}`, tables: { done: tables.length + index, total } });
      rows += await copyVectors(source, target, set.name);
      progress.set({ rows });
    }
    await copyMigrationRecord(source, target);
    progress.set({ step: 'checking', tables: { done: total, total } });
    for (const table of [...tables, ...sets.map((set) => `_vec_${set.name}`)]) {
      const [had, has] = await Promise.all([countOf(source.db, source.place, table), countOf(target.db, target.place, table)]);
      if (had !== has) { throw new Error(`Table ${table} has ${had} rows here and ${has} in the copy, so the copy isn't whole.`); }
    }
    return { tables: total, rows, bytes: 0 };
  }

  /** Move the store's file with the system (and its write-ahead log) into its backups; `undefined` when it has none. */
  async #backUpLocal(): Promise<LocalBackup | undefined> {
    const paths = localStorePaths(this.#parts.dataDir);
    const info = await stat(paths.file).catch(() => undefined);
    if (info === undefined) { return undefined; }
    await mkdir(paths.backups, { recursive: true });
    const id = snapshotName(this.#parts.now());
    const dest = join(paths.backups, id);
    // the keeper closed it, so its log is checkpointed; any left over goes with it
    await rename(paths.file, dest);
    for (const side of ['-wal', '-shm']) { await rename(`${paths.file}${side}`, `${dest}${side}`).catch(() => undefined); }
    return { id, bytes: info.size };
  }
}

/** The backups a store with the system keeps, with their sizes (newest first). */
export async function localBackups(dataDir: string): Promise<LocalBackup[]> {
  const { backups } = localStorePaths(dataDir);
  const names = (await readdir(backups).catch(() => [])).filter((name) => name.endsWith('.db')).sort().reverse();
  return Promise.all(names.map(async (id) => ({ id, bytes: (await stat(join(backups, id))).size })));
}

// ─── Copying tables ───────────────────────────────────────────────────────────

/** Rows a page of a table on an engine, in a steady order (every column, so paging never skips or repeats a row). */
async function page(connection: StoreConnection, table: string, columns: number, offset: number): Promise<Array<Record<string, unknown>>> {
  const order = sql.raw(Array.from({ length: columns }, (_, i) => String(i + 1)).join(', '));
  const query = connection.db.selectFrom(table).selectAll().orderBy(order);
  const paged = connection.place.engine === 'sqlserver' ? query.offset(offset).fetch(STORE_MOVE_PAGE) : query.limit(STORE_MOVE_PAGE).offset(offset);
  return paged.execute();
}

/** How many columns a table has, from one of its rows; 0 when it is empty. */
async function columnsOf(connection: StoreConnection, table: string): Promise<number> {
  const query = connection.db.selectFrom(table).selectAll();
  const first = await (connection.place.engine === 'sqlserver' ? query.top(1) : query.limit(1)).executeTakeFirst();
  return first === undefined ? 0 : Object.keys(first).length;
}

/** Copy one table's rows in pages; returns how many. */
async function copyTable(source: StoreConnection, target: StoreConnection, table: string, copied: (rows: number) => void): Promise<number> {
  const columns = await columnsOf(source, table);
  if (columns === 0) { return 0; }
  // SQL Server takes 2100 parameters a statement
  const batch = Math.max(1, Math.floor(2000 / columns));
  let total = 0;
  await withExplicitKeys(target, table, async (db) => {
    for (let offset = 0; ; offset += STORE_MOVE_PAGE) {
      const rows = await page(source, table, columns, offset);
      for (let i = 0; i < rows.length; i += batch) { await db.insertInto(table).values(rows.slice(i, i + batch)).execute(); }
      total += rows.length;
      copied(total);
      if (rows.length < STORE_MOVE_PAGE) { break; }
    }
  });
  if (target.place.engine === 'postgres') { await catchUpSequences(target, table); }
  return total;
}

/**
 * Run inserts that carry a table's own keys: SQL Server refuses a value for an identity column unless
 * `identity_insert` is on for the table, on the same connection; other engines take them as they are.
 */
async function withExplicitKeys(target: StoreConnection, table: string, work: (db: AnyKysely) => Promise<void>): Promise<void> {
  if (target.place.engine !== 'sqlserver') { await work(target.db); return; }
  const name = `${target.place.schema ?? 'dbo'}.${table}`;
  const found = await sql`select objectproperty(object_id(${name}), 'TableHasIdentity') as n`.execute(target.db);
  if (CountRow.parse(found.rows[0] ?? { n: 0 }).n !== 1) { await work(target.db); return; }
  await target.db.connection().execute(async (db) => {
    await sql`set identity_insert ${storeTable(target.place, table)} on`.execute(db);
    try {
      await work(db);
    } finally {
      await sql`set identity_insert ${storeTable(target.place, table)} off`.execute(db);
    }
  });
}

/** On Postgres, move each serial or identity column's sequence past the keys copied in, so new rows don't collide. */
async function catchUpSequences(target: StoreConnection, table: string): Promise<void> {
  const schema = target.place.schema ?? 'public';
  const columns = await sql`select column_name as name from information_schema.columns
    where table_schema = ${schema} and table_name = ${table} and (column_default like 'nextval(%' or is_identity = 'YES')`.execute(target.db);
  for (const { name } of columns.rows.map((row) => NameRow.parse(row))) {
    const qualified = `"${schema}"."${table}"`;
    await sql`select setval(pg_get_serial_sequence(${qualified}, ${name}), coalesce((select max(${sql.ref(name)}) from ${storeTable(target.place, table)}), 0) + 1, false)`.execute(target.db);
  }
}

/** Every vector of a set as JSON text, in pages by key. */
async function vectorPage(connection: StoreConnection, name: string, offset: number): Promise<Array<z.infer<typeof VectorText>>> {
  const table = storeTable(connection.place, `_vec_${name}`);
  const result = connection.place.engine === 'sqlite'
    ? await sql`select key, vec_to_json(embedding) as v from ${table} order by key limit ${STORE_MOVE_PAGE} offset ${offset}`.execute(connection.db)
    : connection.place.engine === 'postgres'
      ? await sql`select key, embedding::text as v from ${table} order by key limit ${STORE_MOVE_PAGE} offset ${offset}`.execute(connection.db)
      : await sql`select [key] as [key], cast(embedding as nvarchar(max)) as v from ${table} order by [key] offset ${offset} rows fetch next ${STORE_MOVE_PAGE} rows only`.execute(connection.db);
  return result.rows.map((row) => VectorText.parse(row));
}

/** Copy a vector set's vectors, re-inserted through the target's vector set; returns how many. */
async function copyVectors(source: StoreConnection, target: StoreConnection, name: string): Promise<number> {
  const into = vectorSet(target.db, target.place, name);
  let total = 0;
  for (let offset = 0; ; offset += STORE_MOVE_PAGE) {
    const rows = await vectorPage(source, name, offset);
    for (const row of rows) { await into.upsert(row.key, z.array(z.number()).parse(JSON.parse(row.v))); }
    total += rows.length;
    if (rows.length < STORE_MOVE_PAGE) { break; }
  }
  return total;
}

/** The migration record goes with the data: the target's (made as its migrations ran) is replaced by the source's. */
async function copyMigrationRecord(source: StoreConnection, target: StoreConnection): Promise<void> {
  const rows = (await source.db.selectFrom(STORE_MIGRATIONS_TABLE).select(['name', 'timestamp', 'checksum']).execute()).map((row) => MigrationRecord.parse(row));
  await target.db.deleteFrom(STORE_MIGRATIONS_TABLE).execute();
  for (const row of rows) { await target.db.insertInto(STORE_MIGRATIONS_TABLE).values({ name: row.name, timestamp: row.timestamp, checksum: row.checksum ?? null }).execute(); }
}

// ─── Progress ─────────────────────────────────────────────────────────────────

/** How often progress is sent to the hub at most, in ms. */
const PROGRESS_EVERY = 250;

/** Keeps a move's progress and sends it to the hub now and then (and at once when its step changes). */
class ProgressReporter {
  readonly #hub: HubAccess;
  readonly #move: StoreMoveId;
  readonly #signal: AbortSignal;
  #progress: StoreMoveProgress = NO_MOVE_PROGRESS;
  #sentAt = 0;

  constructor(hub: HubAccess, move: StoreMoveId, signal: AbortSignal) {
    this.#hub = hub;
    this.#move = move;
    this.#signal = signal;
  }

  set(change: Partial<StoreMoveProgress>): void {
    const stepChanged = change.step !== undefined && change.step !== this.#progress.step;
    this.#progress = { ...this.#progress, ...change };
    if (stepChanged || Date.now() - this.#sentAt >= PROGRESS_EVERY) { void this.flush(); }
  }

  async flush(): Promise<void> {
    this.#sentAt = Date.now();
    const hub = this.#hub.now();
    if (hub === undefined || this.#signal.aborted) { return; }
    // progress is only for the admin's view: a lost report is made up for by the next
    await hub.call('storeMoveProgress', { move: this.#move, progress: this.#progress }, { signal: this.#signal }).catch(() => undefined);
  }
}
