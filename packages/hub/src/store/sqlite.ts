/**
 * The SQLite store driver, the public one (`driver.ts`): one better-sqlite3 connection (sqlite-vec loaded, WAL for
 * files) holding the hub's tables, the FTS5 text index, the sqlite-vec vector index and every ayepi port, behind one
 * gate (`sqlite-connection.ts`); its SQL is `SQLITE_SQL` (`sqlite-sql.ts`). `sqliteDriver` is the `StoreDriver`; `openSqliteStore` its `StoreFactory`; `SqliteStore.open` opens
 * a store at once (tests). Call `migrate()` once on start before using a store.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { type Logger, logger as defaultLogger } from '@ayepi/log';
import { type SqliteOptions, type SqliteQueue, sqliteQueue, sqliteStore } from '@ayepi/sqlite';
import { sqliteChannel } from './pubsub.ts';
import { sqliteRateStore } from '@ayepi/sqlite/rate';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { RootScope, openKysely } from './sqlite-connection.ts';
import { SQLITE_SQL } from './sqlite-sql.ts';
import type { DataQueryLimits, DataQueryStatement, StoreConnection, StoreDriver } from './driver.ts';
import { StoreError } from './errors.ts';
import type { Json } from '@fnloom/core';
import { DriverStore, storeOn } from './driver-store.ts';
import { type StoreTuning, storeEnv } from './env.ts';
import type { StoreFactory, StoreOptions } from './index.ts';
import { PORT_PREFIX, type RawPorts, ScopedPorts } from './ports.ts';
import { SqliteTextIndex, createTextTables } from './text.ts';
import { SqliteVectorIndex, createVectorTables } from './vectors.ts';
import { VectorReader } from './vector-thread.ts';
import { sqliteUpdateSql } from './update-sql.ts';

export { SQLITE_SQL };

/** How many entries of each index `PRAGMA optimize` samples (SQLite's `analysis_limit`). */
const ANALYSIS_LIMIT = 1000;

/** Open a SQLite connection on a file (`:memory:` for tests), making its folder if needed, with the ayepi ports' tables. */
export function connectSqlite(options: StoreOptions): StoreConnection {
  const tuning: StoreTuning = { ...storeEnv.parse(), ...options.tuning };
  const log: Logger = options.log ?? defaultLogger;
  const onDisk = options.file !== ':memory:' && options.file !== '';
  if (onDisk) mkdirSync(dirname(options.file), { recursive: true });
  const database = new Database(options.file);
  sqliteVec.load(database);
  database.pragma(`busy_timeout = ${tuning.FNLOOM_DB_BUSY_TIMEOUT}`);
  if (onDisk) database.pragma('journal_mode = WAL');
  database.pragma('synchronous = NORMAL');
  const poll = tuning.FNLOOM_PUBSUB_POLL === 0 || !onDisk ? false : tuning.FNLOOM_PUBSUB_POLL;
  const portOptions: SqliteOptions = options.now === undefined ? { prefix: PORT_PREFIX } : { prefix: PORT_PREFIX, now: options.now };
  const raw: RawPorts = {
    database,
    options: portOptions,
    queue: sqliteQueue(database, portOptions),
    store: sqliteStore(database, { ...portOptions, sweepEvery: tuning.FNLOOM_KV_SWEEP_EVERY }),
    // while another hub shares the file (`shareProcesses`), the queue's wake-ups and cancels, and the bus relay's own
    // channel, are written for it and its are read; alone (or with polling off), messages stay in memory
    pubsub: sqliteChannel(database, { table: `${PORT_PREFIX}pubsub`, poll: poll === false ? 0 : poll, log, ...(options.now === undefined ? {} : { now: options.now }) }),
    ...(poll === false ? {} : { bus: sqliteChannel(database, { table: `${PORT_PREFIX}bus_pubsub`, poll, log, ...(options.now === undefined ? {} : { now: options.now }) }) }),
    shareable: poll !== false,
    rate: sqliteRateStore(database, { prefix: PORT_PREFIX, sweepEvery: tuning.FNLOOM_KV_SWEEP_EVERY }),
  };
  const root = openKysely(database);
  const rootScope = new RootScope(root);
  /** Named queues, shared by every scope of the store so each is made once. */
  const named = new Map<string, SqliteQueue>();
  /** Each embedder's table size, as made in the database (grows as `vectors.ensure` makes tables). */
  const dimensions = new Map(Object.entries(options.dimensions ?? {}));
  // vector searches on a database file run on a read-only connection in a thread of their own (FNLOOM_VECTOR_THREAD)
  const reader = onDisk && tuning.FNLOOM_VECTOR_THREAD ? new VectorReader({ file: options.file, log, busy: tuning.FNLOOM_DB_BUSY_TIMEOUT }) : undefined;
  return {
    root: rootScope,
    text: (scope) => new SqliteTextIndex(scope),
    vectors: (scope) => new SqliteVectorIndex(scope, dimensions, log, reader),
    ports: (scope) => new ScopedPorts(raw, scope, named),
    migrateIndexes: async (scope) => {
      await createTextTables(scope);
      const rebuiltVectors = await createVectorTables(scope, dimensions, log);
      return { embedders: [...dimensions.keys()], rebuiltVectors };
    },
    // statistics for the planner once the tables and indexes are made: the tables never analyzed, or grown or shrunk
    // a lot since, each from a bounded sample of its indexes (about 0.3 s for a million rows with five indexes the
    // first time; nothing when they are current)
    optimize: () => rootScope.exclusive(() => { database.exec(`PRAGMA analysis_limit = ${ANALYSIS_LIMIT}; PRAGMA optimize = 0x10002;`); }),
    // a consistent copy while the hub runs: `VACUUM INTO` reads one snapshot and never blocks readers (an in-memory
    // database has none to keep)
    ...(onDisk ? {
      backup: async (file: string) => {
        mkdirSync(dirname(file), { recursive: true });
        await rootScope.exclusive(() => { database.prepare('VACUUM INTO ?').run(file); });
      },
    } : {}),
    ...(onDisk ? {
      updateSql: sqliteUpdateSql(options.file, (sql, params) => rootScope.exclusive(() => {
        // one statement, in a transaction, with everything else the hub writes waiting
        const statement = database.prepare(sql);
        return { changes: database.transaction(() => statement.run(...params).changes)() };
      })),
    } : {}),
    // the database's size: its pages (the file less what the WAL has yet to write back)
    size: () => rootScope.exclusive(() => {
      const pages = database.pragma('page_count', { simple: true });
      const size = database.pragma('page_size', { simple: true });
      return typeof pages === 'number' && typeof size === 'number' ? pages * size : 0;
    }),
    // the hub data query: one statement SQLite marks read-only, its rows read one at a time against the deadline
    dataQuery: {
      dialect: 'sqlite',
      read: (statement, limits) => rootScope.exclusive(() => readDataQuery(database, statement, limits)),
    },
    close: async () => {
      // what this connection's reads showed would gain from fresh statistics, as SQLite advises before closing
      try { database.pragma('optimize'); } catch (error) { log.warn('store.optimize.failed', {}, error); }
      await reader?.close();
      raw.pubsub.close();
      raw.bus?.close();
      await root.destroy();
    },
  };
}

/** A cell as JSON: big integers as numbers (or text past the safe range), bytes as base64. */
function cellJson(value: unknown): Json {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  return JSON.stringify(value);
}

/**
 * One hub data query statement, read only: refused unless SQLite says it only reads, its rows read one at a time and
 * stopped once the deadline passes (`timeout`) or `maxRows` are kept. SQLite can't be interrupted mid-step here, so
 * a statement that works long before its first row is bounded by the query's cost limit, checked before it runs.
 */
export function readDataQuery(database: Database.Database, statement: DataQueryStatement, limits: DataQueryLimits): { columns: string[]; rows: Json[][] } {
  const prepared = database.prepare(statement.sql);
  if (!prepared.reader || !prepared.readonly) throw new StoreError('not-a-read', 'a hub data query only reads: this statement would change data');
  prepared.raw(true);
  const columns = prepared.columns().map((column) => column.name);
  const rows: Json[][] = [];
  if (limits.now() > limits.deadline) throw new StoreError('timeout', 'the query ran past its time limit');
  for (const row of prepared.iterate(...statement.params)) {
    if (limits.now() > limits.deadline) throw new StoreError('timeout', 'the query ran past its time limit');
    rows.push(Array.isArray(row) ? row.map(cellJson) : []);
    if (rows.length >= limits.maxRows) break;
  }
  return { columns, rows };
}

/** The SQLite store driver. */
export const sqliteDriver: StoreDriver = {
  name: 'sqlite',
  capability: 'store.sqlite',
  sql: SQLITE_SQL,
  connect: (options) => Promise.resolve(connectSqlite(options)),
};

/** A hub store on SQLite. */
export type SqliteStore = DriverStore;

/** Open a SQLite store at once (tests and tools); the hub opens it through `openSqliteStore`. */
export const SqliteStore = {
  open(options: StoreOptions): DriverStore {
    return DriverStore.on(connectSqlite(options), SQLITE_SQL, options);
  },
};

/** The default `StoreFactory`. */
export const openSqliteStore: StoreFactory = storeOn(sqliteDriver);
