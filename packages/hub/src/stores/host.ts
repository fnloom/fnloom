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
 * Reads (a statement SQLite marks read-only, outside a transaction) run on a read-only connection in a thread of the
 * store's own (`store/read-thread.ts`, `FNLOOM_READ_THREAD`), still in their turn, so a big scan never holds the hub's
 * event loop, and one past `STORE_READ_TIMEOUT` is refused then (`STATEMENT_TIMEOUT`). Every read is capped: at most
 * `STORE_READ_ROWS` rows and about `STORE_READ_BYTES` (`STORE_TOO_MANY_ROWS`). A statement asked with `page` gets its
 * rows a page at a time (`STORE_PAGE_BYTES`): the rest wait here under `more` for `storeMore`, for `STORE_ROWS_KEEP`
 * after each page. One asked without it (an SDK from before pages) gets every row in one answer, or `STORE_RESULT_TOO_BIG`
 * when they wouldn't fit in one link frame, rather than a frame that drops the link. Prepared statements are kept
 * (the last 200 per file), so a statement a system repeats isn't parsed each time.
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
  STORE_LEASE_MAX, STORE_PAGE_BYTES, STORE_READ_BYTES, STORE_READ_ROWS, STORE_READ_TIMEOUT, STORE_ROWS_KEEP, STORE_SNAPSHOTS, STORE_TABLES_SHOWN, StoreBackupId, StoreLeaseId,
  StoreRowsToken, StoreSnapshotName, cellValue, instanceLabel, storeCell, userTables,
  type InstanceRef, type StoreLease, type StoreResult, type StoreStatement, type StoreTableCount,
} from '@fnloom/core';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { z } from 'zod';
import { during } from '../metrics/loop.ts';
import { ReadThread, ReadThreadError, cellBytes } from '../store/read-thread.ts';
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
  /**
   * Run every plain read of a store (outside a transaction) on that thread too (`FNLOOM_READ_THREAD`), so a big scan
   * never holds the hub and its time limit can stop it. Default on.
   */
  readonly readThread?: boolean;
  /** How long one read on the thread may run (default `STORE_READ_TIMEOUT`). */
  readonly readTimeout?: number;
  /** The largest frame the system link carries (`FNLOOM_MAX_FRAME`): an answer read whole must fit in one (default 4 MiB). */
  readonly maxFrame?: number;
}

/** The rows of a statement a link answer can't carry yet: the rest of its pages, for `storeMore`. */
interface KeptRows {
  /** The store they came from (`instanceLabel`). */
  readonly store: string;
  rows: StoreResult['rows'];
  timer: ReturnType<typeof setTimeout>;
}

/** How many statements' unread pages one store keeps at once; past it the oldest are let go. */
const KEPT_PER_STORE = 16;

/** How many prepared statements each connection keeps. */
const STATEMENTS_KEPT = 200;

/** About how many bytes a row takes in a link frame (JSON): its column names, quotes and cells. */
export function rowBytes(row: StoreResult['rows'][number]): number {
  let bytes = 2;
  for (const [column, cell] of Object.entries(row)) {
    bytes += column.length + 4;
    if (typeof cell === 'string') bytes += cell.length + 2;
    else if (typeof cell === 'number') bytes += 24;
    else if (cell === null) bytes += 4;
    else bytes += cell.$bytes.length + 14;
  }
  return bytes;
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
  /** Its reads' thread, once one ran. */
  reader: ReadThread | undefined;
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
  tooMany: () => reject(413, 'STORE_TOO_MANY_ROWS', `The statement would read more than ${String(STORE_READ_ROWS)} rows (or about ${String(STORE_READ_BYTES / 1024 / 1024)} MB): read fewer at once, with a where or a limit and offset.`),
  tooBig: () => reject(413, 'STORE_RESULT_TOO_BIG', 'The statement\'s rows are too big for one answer on the link: read fewer at once (a where, or a limit), or update the SDK so it reads them a page at a time.'),
  timeout: (ms: number) => reject(408, 'STATEMENT_TIMEOUT', `The statement ran past ${String(Math.round(ms / 1000))} s and was stopped: read less at once, or add an index for its where.`),
  rowsGone: () => reject(410, 'ROWS_GONE', 'Those rows are no longer kept: they were all read, left unread too long, or the store closed. Run the statement again.'),
  notOpen: (ref: InstanceRef) => reject(409, 'STORE_NOT_OPEN', `${instanceLabel(ref)}'s store isn't open on the hub: ask storeOpen first`),
  statement: (problem: string) => reject(422, 'STATEMENT_REFUSED', `The store refused the statement: ${problem}.`),
  lease: (lease: string) => reject(409, 'LEASE_LAPSED', `Transaction ${lease} is no longer open: it was rolled back after going quiet, or it ended.`),
};

/** Keeps the stores the hub holds for systems. */
export class SystemStoreHost {
  readonly #options: StoreHostOptions;
  readonly #open = new Map<string, OpenStore>();
  /** Statements' unread pages, by token. */
  readonly #kept = new Map<StoreRowsToken, KeptRows>();
  /** Each connection's prepared statements, the most recently used last. */
  readonly #statements = new WeakMap<Database.Database, Map<string, Database.Statement>>();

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
    this.#forget(key);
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
      return this.#exclusive(store, async () => {
        const replica = this.#replicaOf(store);
        if (!this.#reads(replica, statement.sql)) throw refused.readOnly();
        return this.#answer(store, await this.#execute(store, replica, statement, true), statement);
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
      return this.#answer(store, await this.#execute(store, store.database, statement), statement);
    }
    return this.#exclusive(store, async () => this.#answer(store, await this.#execute(store, store.database, statement), statement));
  }

  /** The next page of a statement's rows (`more` from `run`), with `more` again while rows are left. */
  more(ref: InstanceRef, token: StoreRowsToken): Promise<StoreResult> {
    const kept = this.#kept.get(token);
    if (kept?.store !== instanceLabel(ref)) return Promise.reject(refused.rowsGone());
    this.#kept.delete(token);
    clearTimeout(kept.timer);
    return Promise.resolve(this.#page(kept.store, kept.rows));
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
      return this.#prepared(database, sql).readonly;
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

  /** A statement prepared on a connection: kept (the last `STATEMENTS_KEPT`), so one a system repeats is parsed once. */
  #prepared(database: Database.Database, sql: string): Database.Statement {
    let kept = this.#statements.get(database);
    if (kept === undefined) {
      kept = new Map();
      this.#statements.set(database, kept);
    }
    let statement = kept.get(sql);
    if (statement === undefined) {
      statement = database.prepare(sql);
      if (kept.size >= STATEMENTS_KEPT) kept.delete(kept.keys().next().value as string); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a full map has a first key
    } else {
      kept.delete(sql);
    }
    kept.set(sql, statement);
    return statement;
  }

  /** The most bytes of rows one answer read whole may carry: well inside one link frame. */
  #wholeBytes(): number {
    return Math.floor((this.#options.maxFrame ?? 4_194_304) / 2);
  }

  /**
   * Run a statement on the file, its parameters decoded and its cells encoded for the link. A read outside a
   * transaction runs on the store's read thread (when on); any read is capped (`STORE_READ_ROWS`, `STORE_READ_BYTES`).
   */
  async #execute(store: OpenStore, database: Database.Database, statement: StoreStatement, replica = false): Promise<StoreResult> {
    const params = statement.params.map(cellValue);
    const maxBytes = statement.page === true ? STORE_READ_BYTES : this.#wholeBytes();
    let prepared: Database.Statement;
    try {
      prepared = this.#prepared(database, statement.sql);
    } catch (error) {
      throw reject(400, 'STATEMENT_FAILED', error instanceof Error ? error.message : String(error));
    }
    if (prepared.reader && prepared.readonly && statement.lease === undefined && store.lease === undefined && this.#threaded(statement.sql)) {
      const threaded = await this.#onThread(store, statement, params, maxBytes);
      if (threaded !== undefined) return threaded;
    }
    let result: StoreResult | 'rows' | 'bytes';
    try {
      if (prepared.reader) {
        const rows = during('store read', () => readCapped(prepared, params, maxBytes));
        result = typeof rows === 'string' ? rows : { rows: rows.map(encodeRow) };
      } else {
        const info = prepared.run(...params);
        result = { rows: [], changes: info.changes, insertId: Number(info.lastInsertRowid) };
      }
    } catch (error) {
      if (replica && error instanceof Database.SqliteError && error.code.startsWith('SQLITE_READONLY')) throw refused.readOnly();
      throw reject(400, 'STATEMENT_FAILED', error instanceof Error ? error.message : String(error));
    }
    if (typeof result === 'string') throw this.#overCap(statement, result === 'rows');
    return result;
  }

  /** The refusal of a read past a cap: too many rows (or bytes, paged), or too big for one answer (read whole). */
  #overCap(statement: StoreStatement, rows: boolean): Error {
    return rows || statement.page === true ? refused.tooMany() : refused.tooBig();
  }

  /** Whether a read goes to the store's thread: every plain read (`readThread`), else vector searches (`vectorThread`). */
  #threaded(sql: string): boolean {
    if (this.#options.readThread !== false) return true;
    return this.#options.vectorThread !== false && isVectorSearch(sql);
  }

  /** A read on the store's thread; `undefined` when the thread is off (the caller reads on the file's connection). */
  async #onThread(store: OpenStore, statement: StoreStatement, params: unknown[], maxBytes: number): Promise<StoreResult | undefined> {
    const reader = store.reader ?? new ReadThread({ file: this.fileOf(store.ref), log: this.#options.log, name: 'stores.reads.thread' });
    store.reader = reader;
    if (!reader.working()) return undefined;
    const timeout = this.#options.readTimeout ?? STORE_READ_TIMEOUT;
    try {
      const read = await reader.read({ sql: statement.sql, parameters: params, maxRows: STORE_READ_ROWS, maxBytes, timeout });
      if (read.more) throw this.#overCap(statement, read.rows.length >= STORE_READ_ROWS);
      return { rows: read.rows.map(encodeRow) };
    } catch (error) {
      if (!(error instanceof ReadThreadError)) throw error;
      if (error.code === 'off') {
        this.#options.log.warn('stores.reads.thread.off', { system: store.ref.system, instance: store.ref.instance });
        return undefined;
      }
      if (error.code === 'timeout') throw refused.timeout(timeout);
      throw reject(400, 'STATEMENT_FAILED', error.message);
    }
  }

  /** A statement's answer: whole, or (asked with `page`) its first page, the rest kept for `more`. */
  #answer(store: OpenStore, result: StoreResult, statement: StoreStatement): StoreResult {
    if (statement.page !== true || result.rows.length === 0) {
      if (statement.page !== true && result.rows.reduce((sum, row) => sum + rowBytes(row), 0) > this.#wholeBytes()) throw refused.tooBig();
      return result;
    }
    return { ...result, ...this.#page(instanceLabel(store.ref), result.rows) };
  }

  /** The first page of `rows` (at least one row, about `STORE_PAGE_BYTES`), and the rest kept under `more`. */
  #page(key: string, rows: StoreResult['rows']): StoreResult {
    let bytes = 0;
    let end = 0;
    while (end < rows.length) {
      bytes += rowBytes(rows[end] as StoreResult['rows'][number]); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- within the rows
      if (end > 0 && bytes > STORE_PAGE_BYTES) break;
      end += 1;
    }
    if (end >= rows.length) return { rows };
    const token = StoreRowsToken.parse(`rows_${randomBytes(12).toString('hex')}`);
    const timer = setTimeout(() => { this.#kept.delete(token); }, STORE_ROWS_KEEP);
    timer.unref();
    this.#kept.set(token, { store: key, rows: rows.slice(end), timer });
    // a store keeps only so many statements' pages: the oldest go
    const own = [...this.#kept].filter(([, kept]) => kept.store === key);
    for (const [old, kept] of own.slice(0, Math.max(0, own.length - KEPT_PER_STORE))) { clearTimeout(kept.timer); this.#kept.delete(old); }
    return { rows: rows.slice(0, end), more: token };
  }

  /** Let go of every page a store's statements left unread (it closed). */
  #forget(key: string): void {
    for (const [token, kept] of this.#kept) {
      if (kept.store !== key) continue;
      clearTimeout(kept.timer);
      this.#kept.delete(token);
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

/**
 * A read's rows on a connection, one at a time: which cap it passed instead, once more than `STORE_READ_ROWS` rows
 * (`rows`) or about `maxBytes` of cells (`bytes`) would be read.
 */
function readCapped(prepared: Database.Statement, params: readonly unknown[], maxBytes: number): unknown[] | 'rows' | 'bytes' {
  const rows: unknown[] = [];
  let bytes = 0;
  for (const row of prepared.iterate(...params)) {
    if (rows.length >= STORE_READ_ROWS) return 'rows';
    if (bytes >= maxBytes) return 'bytes';
    rows.push(row);
    if (typeof row === 'object' && row !== null) for (const cell of Object.values(row)) bytes += cellBytes(cell);
  }
  return rows;
}

/** A row's cells for the link. */
function encodeRow(row: unknown): Record<string, ReturnType<typeof storeCell>> {
  const out: Record<string, ReturnType<typeof storeCell>> = {};
  if (typeof row !== 'object' || row === null) { return out; }
  for (const [column, value] of Object.entries(row)) { out[column] = storeCell(value); }
  return out;
}
