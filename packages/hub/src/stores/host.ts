/**
 * The store host: the stores the hub keeps for systems whose admin put them "on the hub". Each instance has its own
 * SQLite file (sqlite-vec loaded) at `<stores>/<system>/<instance>.db`, opened when the system asks (`storeOpen`,
 * on each connect) and closed when it goes. The system's statements arrive compiled (SQL and parameters) and run on
 * that file alone, after the statement guard (`guard.ts`).
 *
 * One connection per file, so its statements are serialized: a plain statement waits for the one before it, and a
 * transaction takes the file for itself under a lease (`begin`). While the lease is held only statements carrying
 * it run; every other statement waits for it to end. Each statement of the transaction renews the lease; a lease
 * left quiet for its length (`FNLOOM_STORE_LEASE`, 30 s), or held longer than `STORE_LEASE_MAX` (5 minutes) in all,
 * is rolled back and its next statement refused. A connection replaced mid-transaction has its lease ended at once.
 *
 * Snapshots (`VACUUM INTO`) go in `<stores>/<system>/snapshots/<instance>/`, the newest few kept; restoring one
 * closes the file, puts the copy in its place and opens it again.
 */
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { reject } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import {
  STORE_LEASE_MAX, STORE_SNAPSHOTS, STORE_TABLES_SHOWN, StoreBackupId, StoreLeaseId, StoreSnapshotName, cellValue, instanceLabel, storeCell, userTables,
  type InstanceRef, type StoreLease, type StoreResult, type StoreStatement, type StoreTableCount,
} from '@fnloom/core';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { z } from 'zod';
import { during } from '../metrics/loop.ts';
import { VectorReader } from '../store/vector-thread.ts';
import { statementProblem } from './guard.ts';

/** A read that searches vectors: a `vec0` KNN (`match` on an embedding) or a distance function, and nothing that writes. */
export function isVectorSearch(sql: string): boolean {
  const text = sql.trim().toLowerCase();
  const reads = text.startsWith('select') || text.startsWith('with');
  const searches = /\bmatch\b/.test(text) || /\bvec_distance_(l2|cosine|hamming)\s*\(/.test(text);
  return reads && searches && !/\b(insert|update|delete|replace|create|drop|alter|attach|pragma)\b/.test(text);
}

/** What the host is built with. */
export interface StoreHostOptions {
  /** The folder the stores live in (`FNLOOM_STORES_DIR`). */
  readonly dir: string;
  readonly log: Logger;
  readonly clock: () => number;
  /** How long a lease lasts between statements (`FNLOOM_STORE_LEASE`). */
  readonly lease: number;
  /**
   * The longest a lease lasts in all, however busy (`STORE_LEASE_MAX`, 5 minutes): a transaction kept alive by a
   * statement every few seconds still lets the file go then.
   */
  readonly leaseMax?: number;
  /** How many snapshots of each store are kept. */
  readonly snapshots?: number;
  /**
   * Run a store's vector searches (KNN over its `vec0` tables) on a read-only connection in a thread of their own
   * (`FNLOOM_VECTOR_THREAD`), so a big search never holds the hub. Default on.
   */
  readonly vectorThread?: boolean;
}

/** A store's file and its snapshots, for the Storage panel. */
export interface StoreFileInfo {
  readonly bytes: number;
  readonly snapshots: ReadonlyArray<{ readonly name: string; readonly bytes: number; readonly at: number }>;
}

/** An open transaction: its lease, when it lapses, and how to let the file go. */
interface Lease {
  readonly id: StoreLeaseId;
  expiresAt: number;
  /** When it lapses however busy it is: set as it begins. */
  readonly deadline: number;
  timer: ReturnType<typeof setTimeout>;
  readonly release: () => void;
}

/** One open store. */
interface OpenStore {
  readonly ref: InstanceRef;
  database: Database.Database;
  /** The statement or lease that has the file now, which the next one waits for. */
  turn: Promise<void>;
  lease: Lease | undefined;
  /** Its vector searches' thread, once one ran. */
  reader: VectorReader | undefined;
  /**
   * A connection opened read-only, for a worker replica's statements, once one came: SQLite itself refuses any write
   * on it (an `INSERT ... RETURNING` or a `PRAGMA user_version = 1` reads like a query, but can't change the file here).
   */
  replica: Database.Database | undefined;
}

/** The time as a snapshot's name (sorts oldest first), with a few random letters to keep it unique. */
function snapshotName(now: number): string {
  return StoreSnapshotName.parse(`${new Date(now).toISOString().replace(/[:.]/g, '-').toLowerCase()}-${randomBytes(3).toString('hex')}.db`);
}

/** Refusals, each with a code the SDK can tell apart. */
const refused = {
  readOnly: () => reject(403, 'STORE_READ_ONLY', 'A worker replica only reads its instance\'s store: this statement would change it.'),
  notOpen: (ref: InstanceRef) => reject(409, 'STORE_NOT_OPEN', `${instanceLabel(ref)}'s store isn't open on the hub: ask storeOpen first`),
  statement: (problem: string) => reject(422, 'STATEMENT_REFUSED', `The store refused the statement: ${problem}.`),
  lease: (lease: string) => reject(409, 'LEASE_LAPSED', `Transaction ${lease} is no longer open: it was rolled back after going quiet, or it ended.`),
};

/** Keeps the stores the hub holds for systems. */
export class SystemStoreHost {
  readonly #options: StoreHostOptions;
  readonly #open = new Map<string, OpenStore>();

  constructor(options: StoreHostOptions) {
    this.#options = options;
  }

  /** Where an instance's store file is. */
  fileOf(ref: InstanceRef): string {
    return join(this.#options.dir, ref.system, `${ref.instance}.db`);
  }

  /** Where an instance's snapshots are. */
  snapshotsOf(ref: InstanceRef): string {
    return join(this.#options.dir, ref.system, 'snapshots', ref.instance);
  }

  /** Whether the instance's store is open now. */
  isOpen(ref: InstanceRef): boolean {
    return this.#open.has(instanceLabel(ref));
  }

  /** Open the instance's store (made the first time); open already, nothing changes. Returns its size. */
  async open(ref: InstanceRef): Promise<{ bytes: number }> {
    const key = instanceLabel(ref);
    if (!this.#open.has(key)) {
      const file = this.fileOf(ref);
      await mkdir(join(this.#options.dir, ref.system), { recursive: true });
      this.#open.set(key, { ref, database: this.#connect(file), turn: Promise.resolve(), lease: undefined, reader: undefined, replica: undefined });
      this.#options.log.info('stores.opened', { system: ref.system, instance: ref.instance });
    }
    return { bytes: await this.#bytes(this.fileOf(ref)) };
  }

  /** Close the instance's store (it disconnected): an open transaction is rolled back. */
  async close(ref: InstanceRef): Promise<void> {
    const key = instanceLabel(ref);
    const store = this.#open.get(key);
    if (store === undefined) { return; }
    this.#open.delete(key);
    if (store.lease !== undefined) { this.#lapse(store, store.lease, 'closed'); }
    await store.turn.catch(() => undefined);
    await store.reader?.close();
    store.replica?.close();
    store.database.close();
    this.#options.log.info('stores.closed', { system: ref.system, instance: ref.instance });
  }

  /**
   * Roll back the open transaction of an instance whose connection was replaced (it reconnected mid-transaction):
   * the old connection's statements are gone, so the file is let go at once rather than when the lease lapses.
   */
  endLease(ref: InstanceRef): void {
    const store = this.#open.get(instanceLabel(ref));
    if (store?.lease !== undefined) { this.#lapse(store, store.lease, 'replaced'); }
  }

  // ─── Moves and backups ──────────────────────────────────────────────────────

  /** Where an instance's backups are (old copies a move left, kept until the admin deletes them). */
  backupsOf(ref: InstanceRef): string {
    return join(this.#options.dir, ref.system, 'backups', ref.instance);
  }

  /** Where a move to or from the hub keeps the copy crossing the link: `<stores>/<system>/moving/<instance>.<what>.db`. */
  movingOf(ref: InstanceRef, what: 'export' | 'upload'): string {
    return join(this.#options.dir, ref.system, 'moving', `${ref.instance}.${what}.db`);
  }

  /**
   * A whole copy of the instance's store (`VACUUM INTO`) at `dest`, for a move away from the hub: on the open file once
   * it is free, else on the file opened for the copy alone. Returns its size.
   */
  async exportCopy(ref: InstanceRef, dest: string): Promise<number> {
    await mkdir(join(dest, '..'), { recursive: true });
    await rm(dest, { force: true });
    const store = this.#open.get(instanceLabel(ref));
    if (store !== undefined) {
      await this.#exclusive(store, () => { store.database.prepare('vacuum into ?').run(dest); return Promise.resolve(); });
    } else {
      const database = this.#connect(this.fileOf(ref));
      try {
        database.prepare('vacuum into ?').run(dest);
      } finally {
        database.close();
      }
    }
    return (await stat(dest)).size;
  }

  /**
   * Put a copy that arrived for a move to the hub (`staged`) in place as the instance's store. A file already there (a
   * store kept when the instance was removed, or one left from before) is moved into the backups first and returned.
   */
  async adopt(ref: InstanceRef, staged: string): Promise<{ id: string; bytes: number } | undefined> {
    await this.close(ref);
    const kept = await this.retire(ref);
    await mkdir(join(this.#options.dir, ref.system), { recursive: true });
    await rename(staged, this.fileOf(ref));
    this.#options.log.info('stores.adopted', { system: ref.system, instance: ref.instance });
    return kept;
  }

  /**
   * Move the instance's store file (closed first) into its backups, for a move away from the hub; `undefined` when
   * there is no file. Returns the backup's id and size.
   */
  async retire(ref: InstanceRef): Promise<{ id: string; bytes: number } | undefined> {
    await this.close(ref);
    const file = this.fileOf(ref);
    const info = await stat(file).catch(() => undefined);
    if (info === undefined) { return undefined; }
    const dir = this.backupsOf(ref);
    await mkdir(dir, { recursive: true });
    const id = snapshotName(this.#options.clock());
    await rename(file, join(dir, id));
    for (const side of ['-wal', '-shm']) { await rename(`${file}${side}`, join(dir, `${id}${side}`)).catch(() => undefined); }
    this.#options.log.info('stores.retired', { system: ref.system, instance: ref.instance, backup: id });
    return { id, bytes: info.size };
  }

  /** Delete one backup of the instance's. */
  async deleteBackup(ref: InstanceRef, id: StoreBackupId): Promise<void> {
    const file = join(this.backupsOf(ref), StoreBackupId.parse(id));
    for (const side of ['', '-wal', '-shm']) { await rm(`${file}${side}`, { force: true }); }
  }

  /** Delete the instance's store from the hub: its file, its snapshots and its backups (closed first). */
  async removeStore(ref: InstanceRef): Promise<void> {
    await this.close(ref);
    const file = this.fileOf(ref);
    for (const side of ['', '-wal', '-shm']) { await rm(`${file}${side}`, { force: true }); }
    await rm(this.snapshotsOf(ref), { recursive: true, force: true });
    await rm(this.backupsOf(ref), { recursive: true, force: true });
    this.#options.log.warn('stores.removed', { system: ref.system, instance: ref.instance });
  }

  /** Close every open store (the hub is stopping). */
  async closeAll(): Promise<void> {
    for (const store of [...this.#open.values()]) { await this.close(store.ref); }
  }

  /**
   * Run one statement: inside its lease's transaction when it carries one (renewing it), else on its own once the
   * file is free. Refused by the guard, or when its lease is gone.
   */
  async run(ref: InstanceRef, statement: StoreStatement, options: { readonly readOnly?: boolean } = {}): Promise<StoreResult> {
    const store = this.#store(ref);
    const problem = statementProblem(statement.sql);
    if (problem !== undefined) { throw refused.statement(problem); }
    // a worker replica's statement: reads only, outside any transaction, on the read-only connection
    if (options.readOnly === true) {
      if (statement.lease !== undefined) throw refused.readOnly();
      return this.#exclusive(store, () => {
        const replica = this.#replicaOf(store);
        if (!this.#reads(replica, statement.sql)) return Promise.reject(refused.readOnly());
        return this.#execute(replica, statement, true);
      });
    }
    if (statement.lease !== undefined) {
      const lease = store.lease;
      if (lease?.id !== statement.lease) { throw refused.lease(statement.lease); }
      if (this.#options.clock() >= lease.deadline) {
        this.#lapse(store, lease, 'lapsed');
        throw refused.lease(statement.lease);
      }
      this.#renew(store, lease);
      return this.#execute(store.database, statement);
    }
    // a vector search outside a transaction reads what is committed, on its own thread, beside the file's writer
    if (this.#options.vectorThread !== false && isVectorSearch(statement.sql) && store.lease === undefined) {
      const reader = store.reader ?? new VectorReader({ file: this.fileOf(ref), log: this.#options.log });
      store.reader = reader;
      if (reader.working()) {
        try {
          const rows = await during('store vector search', () => reader.all({ sql: statement.sql, parameters: statement.params.map(cellValue) }));
          return { rows: rows.map(encodeRow) };
        } catch (error) {
          if (!reader.working()) this.#options.log.warn('stores.vectors.thread.off', { system: ref.system, instance: ref.instance });
          else throw reject(400, 'STATEMENT_FAILED', error instanceof Error ? error.message : String(error));
        }
      }
    }
    return this.#exclusive(store, () => this.#execute(store.database, statement));
  }

  /** Begin a transaction: waits for the file, then holds it under a new lease. */
  async begin(ref: InstanceRef): Promise<StoreLease> {
    const store = this.#store(ref);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const before = store.turn;
    store.turn = before.then(() => held);
    await before.catch(() => undefined);
    if (this.#open.get(instanceLabel(ref)) !== store) {
      release();
      throw refused.notOpen(ref);
    }
    try {
      store.database.exec('begin immediate');
    } catch (error) {
      release();
      throw error;
    }
    const id = StoreLeaseId.parse(`lease_${randomBytes(12).toString('hex')}`);
    const lease: Lease = { id, expiresAt: 0, deadline: this.#options.clock() + (this.#options.leaseMax ?? STORE_LEASE_MAX), timer: setTimeout(() => undefined, 0), release };
    store.lease = lease;
    this.#renew(store, lease);
    return { lease: id, expiresAt: lease.expiresAt };
  }

  /** Commit a transaction and let the file go. */
  commit(ref: InstanceRef, id: StoreLeaseId): Promise<void> {
    return Promise.resolve().then(() => { this.#end(ref, id, 'commit'); });
  }

  /** Roll a transaction back and let the file go. */
  rollback(ref: InstanceRef, id: StoreLeaseId): Promise<void> {
    return Promise.resolve().then(() => { this.#end(ref, id, 'rollback'); });
  }

  /** Copy the store aside (`VACUUM INTO`) once the file is free; the newest few snapshots are kept. */
  async snapshot(ref: InstanceRef): Promise<StoreSnapshotName> {
    const store = this.#store(ref);
    const dir = this.snapshotsOf(ref);
    await mkdir(dir, { recursive: true });
    const name = snapshotName(this.#options.clock());
    await this.#exclusive(store, () => { store.database.prepare('vacuum into ?').run(join(dir, name)); return Promise.resolve(); });
    const names = (await readdir(dir)).filter((file) => file.endsWith('.db')).sort();
    for (const old of names.slice(0, Math.max(0, names.length - (this.#options.snapshots ?? STORE_SNAPSHOTS)))) { await rm(join(dir, old), { force: true }); }
    this.#options.log.info('stores.snapshot', { system: ref.system, instance: ref.instance, snapshot: name });
    return name;
  }

  /** Put a snapshot back in place of the store, once the file is free (an open transaction is rolled back first). */
  async restore(ref: InstanceRef, snapshot: StoreSnapshotName): Promise<void> {
    const store = this.#store(ref);
    const from = join(this.snapshotsOf(ref), StoreSnapshotName.parse(snapshot));
    if (await stat(from).catch(() => undefined) === undefined) { throw reject(404, 'NO_SNAPSHOT', `${instanceLabel(ref)} has no snapshot ${snapshot}`); }
    if (store.lease !== undefined) { this.#lapse(store, store.lease, 'restored'); }
    await this.#exclusive(store, async () => {
      const file = this.fileOf(ref);
      // the copy is made beside the file first, so a failed copy leaves the live file as it was, and open
      const staged = `${file}.restoring`;
      await copyFile(from, staged);
      // the search thread reads the old file: it goes too (the next search starts another)
      await store.reader?.close();
      store.reader = undefined;
      store.replica?.close();
      store.replica = undefined;
      store.database.close();
      try {
        await rm(`${file}-wal`, { force: true });
        await rm(`${file}-shm`, { force: true });
        await rename(staged, file);
      } finally {
        // open again whatever happened: the snapshot in place, or the file as it was
        await rm(staged, { force: true }).catch(() => undefined);
        store.database = this.#connect(file);
      }
    });
    this.#options.log.warn('stores.restored', { system: ref.system, instance: ref.instance, snapshot });
  }

  /** The store's file size and its snapshots (newest first), whether or not it is open. */
  async info(ref: InstanceRef): Promise<StoreFileInfo> {
    const dir = this.snapshotsOf(ref);
    const names = (await readdir(dir).catch(() => [])).filter((file) => file.endsWith('.db')).sort().reverse();
    const snapshots = await Promise.all(names.map(async (name) => {
      const info = await stat(join(dir, name));
      return { name, bytes: info.size, at: info.mtimeMs };
    }));
    return { bytes: await this.#bytes(this.fileOf(ref)), snapshots };
  }

  /**
   * Count the rows of each of the store's tables (`userTables`: its own, not SQLite's, a vector table's shadow tables
   * or the migrations' record), at most `STORE_TABLES_SHOWN`. It reads on a connection of its own, so it
   * never waits for the system's transaction (WAL lets it read beside one). It only reads. No file yet: no tables.
   */
  async tables(ref: InstanceRef): Promise<{ tables: StoreTableCount[]; more: boolean }> {
    const file = this.fileOf(ref);
    if (await stat(file).catch(() => undefined) === undefined) { return { tables: [], more: false }; }
    const database = new Database(file, { fileMustExist: true });
    database.pragma('busy_timeout = 5000');
    try {
      sqliteVec.load(database);
      const master = z.array(z.object({ name: z.string(), type: z.string(), sql: z.string().nullable() })).parse(database.prepare('select name, type, sql from sqlite_master').all());
      const names = userTables(master);
      const counted = names.slice(0, STORE_TABLES_SHOWN).map((name) => {
        const row = z.object({ rows: z.number() }).parse(database.prepare(`select count(*) as rows from "${name.replaceAll('"', '""')}"`).get());
        return { name, rows: row.rows };
      });
      return { tables: counted, more: names.length > STORE_TABLES_SHOWN };
    } finally {
      database.close();
    }
  }

  // ─── Inside ─────────────────────────────────────────────────────────────────

  #connect(file: string): Database.Database {
    const database = new Database(file);
    sqliteVec.load(database);
    database.pragma('busy_timeout = 5000');
    database.pragma('journal_mode = WAL');
    database.pragma('synchronous = NORMAL');
    return database;
  }

  /** The store's read-only connection for worker replicas, opened the first time one asks. */
  #replicaOf(store: OpenStore): Database.Database {
    if (store.replica === undefined) {
      const database = new Database(this.fileOf(store.ref), { readonly: true, fileMustExist: true });
      sqliteVec.load(database);
      database.pragma('busy_timeout = 5000');
      store.replica = database;
    }
    return store.replica;
  }

  /**
   * Whether a statement leaves the file as it is (SQLite says so as it prepares it). Not `reader`, which only says
   * the statement returns rows: an `INSERT ... RETURNING` does, and still writes.
   */
  #reads(database: Database.Database, sql: string): boolean {
    try {
      return database.prepare(sql).readonly;
    } catch {
      return false;
    }
  }

  #store(ref: InstanceRef): OpenStore {
    const store = this.#open.get(instanceLabel(ref));
    if (store === undefined) { throw refused.notOpen(ref); }
    return store;
  }

  async #bytes(file: string): Promise<number> {
    let total = 0;
    for (const part of [file, `${file}-wal`]) { total += (await stat(part).catch(() => undefined))?.size ?? 0; }
    return total;
  }

  /** Run `work` once the file is free (no statement before it, no lease), holding it until `work` ends. */
  async #exclusive<T>(store: OpenStore, work: () => Promise<T>): Promise<T> {
    const before = store.turn;
    let done: () => void = () => undefined;
    store.turn = before.then(() => new Promise<void>((resolve) => { done = resolve; }));
    await before.catch(() => undefined);
    try {
      return await work();
    } finally {
      done();
    }
  }

  /** Run a statement on the file, its parameters decoded and its cells encoded for the link. */
  #execute(database: Database.Database, statement: StoreStatement, replica = false): Promise<StoreResult> {
    try {
      const prepared = database.prepare(statement.sql);
      const params = statement.params.map(cellValue);
      if (prepared.reader) {
        const rows: unknown[] = prepared.all(...params);
        return Promise.resolve({ rows: rows.map(encodeRow) });
      }
      const info = prepared.run(...params);
      return Promise.resolve({ rows: [], changes: info.changes, insertId: Number(info.lastInsertRowid) });
    } catch (error) {
      if (replica && error instanceof Database.SqliteError && error.code.startsWith('SQLITE_READONLY')) return Promise.reject(refused.readOnly());
      return Promise.reject(reject(400, 'STATEMENT_FAILED', error instanceof Error ? error.message : String(error)));
    }
  }

  #renew(store: OpenStore, lease: Lease): void {
    clearTimeout(lease.timer);
    const now = this.#options.clock();
    lease.expiresAt = Math.min(now + this.#options.lease, lease.deadline);
    lease.timer = setTimeout(() => {
      if (store.lease === lease) { this.#lapse(store, lease, 'lapsed'); }
    }, Math.max(0, lease.expiresAt - now));
    lease.timer.unref();
  }

  /** Roll a lease's transaction back and let the file go: it went quiet, the store closed, or a snapshot is put back. */
  #lapse(store: OpenStore, lease: Lease, why: 'lapsed' | 'closed' | 'restored' | 'replaced'): void {
    clearTimeout(lease.timer);
    store.lease = undefined;
    try {
      if (store.database.inTransaction) { store.database.exec('rollback'); }
    } catch (error) {
      this.#options.log.warn('stores.rollback-failed', { system: store.ref.system, instance: store.ref.instance, error: error instanceof Error ? error.message : String(error) });
    }
    lease.release();
    this.#options.log.warn('stores.lease-ended', { system: store.ref.system, instance: store.ref.instance, lease: lease.id, why });
  }

  #end(ref: InstanceRef, id: StoreLeaseId, how: 'commit' | 'rollback'): void {
    const store = this.#store(ref);
    const lease = store.lease;
    if (lease?.id !== id) { throw refused.lease(id); }
    clearTimeout(lease.timer);
    store.lease = undefined;
    try {
      store.database.exec(how);
    } catch (error) {
      // a commit SQLite refused (a deferred foreign key still broken) leaves the transaction open: roll it back, so
      // the file is never handed on mid-transaction
      try {
        if (store.database.inTransaction) { store.database.exec('rollback'); }
      } catch (rollbackError) {
        this.#options.log.warn('stores.rollback-failed', { system: store.ref.system, instance: store.ref.instance, error: rollbackError instanceof Error ? rollbackError.message : String(rollbackError) });
      }
      throw reject(409, 'COMMIT_FAILED', `The transaction couldn't ${how} and was rolled back: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      lease.release();
    }
  }
}

/** A row's cells for the link. */
function encodeRow(row: unknown): Record<string, ReturnType<typeof storeCell>> {
  const out: Record<string, ReturnType<typeof storeCell>> = {};
  if (typeof row !== 'object' || row === null) { return out; }
  for (const [column, value] of Object.entries(row)) { out[column] = storeCell(value); }
  return out;
}
