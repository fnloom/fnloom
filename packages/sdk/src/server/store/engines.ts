/**
 * Opening a store on each placement, as Kysely over the right dialect with the store's portable plugin:
 * - **with the system:** SQLite (better-sqlite3 with sqlite-vec) in `<data>/store/store.db`; snapshots beside it in
 *   `<data>/store/snapshots/` (`VACUUM INTO`, the last few kept). Transactions take the write lock when they begin.
 * - **on the hub:** the link dialect (`link-driver.ts`): SQLite's compiler, statements run by the hub.
 * - **external:** Postgres (`pg`) or SQL Server (`tedious` with `tarn`, Kysely's `MssqlDialect`), every table in the
 *   admin's schema. A store that keeps vectors checks the database can hold them (pgvector, SQL Server 2025).
 *
 * The drivers are loaded only when a store opens on their engine, so a system without a store, or one on SQLite,
 * never loads `pg` or `tedious`. They are imported by a name the bundler can't follow, so they never join a system's
 * server bundle: a system with a store lists the ones it can use in its `system.json` `server.external`
 * (`STORE_DRIVER_MODULES`), and the installer fetches them beside a zip's bundle. The base package ships without
 * `pg`, `tedious` and `tarn`: a system that runs from its source folder gets them from the hub, which installs them
 * into its drivers folder when the store is placed in Postgres or SQL Server (`FNLOOM_STORE_DRIVERS`), and `load`
 * looks there when the system has none of its own. better-sqlite3 and sqlite-vec are found there the same way: a
 * built system the hub runs from a folder with no `node_modules` above it (one an extension package carries) gets the
 * hub's own copies, which the hub links into that folder (`<drivers>/sqlite`) before it starts the system, built for
 * the Node it runs.
 */
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CompiledQuery, Kysely, MssqlDialect, PostgresDialect, SqliteDialect, SqliteDriver, sql,
  type DatabaseConnection, type Driver, type KyselyPlugin, type MssqlDialectConfig, type PostgresPool,
} from 'kysely';
import { STORE_SNAPSHOTS, STORE_SQLITE_DRIVERS, STORE_SQLITE_LINKS, StoreSnapshotName, type ExternalEngine, type StoreEngine, type StoreMeasure } from '@fnloom/core';
import { measureExternal, measureSqlite } from './measure.ts';
import type { HubAccess } from '../link.ts';
import { LinkDialect } from './link-driver.ts';
import type BetterSqlite3 from 'better-sqlite3';
import type * as SqliteVecModule from 'sqlite-vec';
import { z } from 'zod';
import { PortablePlugin } from './portable.ts';
import type { AnyKysely, StorePlace } from './vectors.ts';

/**
 * The packages a store's engines load, only when a store opens on them. A server bundle leaves them out (better-sqlite3
 * and sqlite-vec carry native code), so a system with a store lists them in `system.json` `server.external`:
 * better-sqlite3 and sqlite-vec always, pg for Postgres, tedious and tarn for SQL Server.
 */
export const STORE_DRIVER_MODULES = ['better-sqlite3', 'sqlite-vec', 'pg', 'tedious', 'tarn'] as const;

/** The drivers of a store with the system (SQLite with sqlite-vec), which every system with a store lists. */
export const SQLITE_DRIVER_MODULES = STORE_SQLITE_DRIVERS;

/** An open store connection: Kysely over it, where its tables are, and what its engine can do besides. */
export interface StoreConnection {
  readonly db: AnyKysely;
  readonly place: StorePlace;
  readonly plugin: PortablePlugin;
  /** Set on a store held in memory (a test's): it has no file, so it is measured but can't be moved. */
  readonly memory?: true;
  /** Copy the store aside before migrations (SQLite only); returns the snapshot's name. */
  snapshot?(): Promise<string>;
  /** Count its tables' rows (and size a SQLite file) for the Storage panel; absent on the hub, which measures it itself. */
  measure?(now: number): Promise<StoreMeasure>;
  /**
   * Fold a SQLite file's write-ahead log into the file itself and empty the log (`wal_checkpoint(TRUNCATE)`), so a
   * copy of the data folder taken now has the whole store in `store.db`, with or without its `-wal`. Only a store with
   * the system has one: the hub's file is the hub's, and an external database isn't in the folder.
   */
  checkpoint?(): Promise<void>;
  /** Put a snapshot back in place of the store; the connection is closed by then and must not be used again. */
  restore?(snapshot: string): Promise<void>;
  close(): Promise<void>;
}

/** What a SQL Server connection is opened with: the part of tedious' `ConnectionConfiguration` the store sets. */
interface TediousConnectionConfig {
  readonly server: string;
  readonly authentication: { readonly type: 'default'; readonly options: { readonly userName: string; readonly password: string } };
  readonly options: { readonly port: number; readonly database: string; readonly encrypt: boolean; readonly trustServerCertificate: boolean };
}

/** A tedious connection, as Kysely's SQL Server dialect uses it. */
type TediousConnection = Awaited<ReturnType<MssqlDialectConfig['tedious']['connectionFactory']>>;

/**
 * What each driver package is, as `import()` gives it. pg, tedious and tarn are described by what Kysely's dialects take
 * of them (Kysely's own types), not by their packages' types: the base package ships without them, and a system that
 * compiles the SDK from `node_modules` (one built outside a fnloom checkout) has them only when it uses them.
 */
interface DriverModules {
  'better-sqlite3': { readonly default: typeof BetterSqlite3 };
  'sqlite-vec': typeof SqliteVecModule;
  pg: { readonly default: { readonly Pool: new (config: { connectionString: string; max: number }) => PostgresPool } };
  tedious: Omit<MssqlDialectConfig['tedious'], 'connectionFactory'> & { readonly Connection: new (config: TediousConnectionConfig) => TediousConnection };
  tarn: Pick<MssqlDialectConfig['tarn'], 'Pool'>;
}

/** Imports a module by a name held in a variable, which a bundler leaves for Node to resolve when it runs. */
const importByName = (name: string): Promise<unknown> => import(/* @vite-ignore */ name);

/** A package as Node resolves it for code in `dir` (the hub's drivers folder), as a URL to import. */
function resolvedIn(dir: string, name: string): string | undefined {
  try {
    return pathToFileURL(createRequire(join(dir, 'package.json')).resolve(name)).href;
  } catch {
    return undefined;
  }
}

/**
 * Load one of the store's driver packages: the system's own (beside its bundle, or the repository's), else the one
 * the hub keeps in its drivers folder (`drivers`), saying what to do when neither is there. SQLite's are looked for
 * where the hub links its own (`<drivers>/sqlite`, `STORE_SQLITE_LINKS`), which finds the drivers folder's own
 * `node_modules` next. `importer` is a test's.
 */
export async function loadStoreDriver<N extends (typeof STORE_DRIVER_MODULES)[number]>(name: N, drivers?: string, importer: (name: string) => Promise<unknown> = importByName): Promise<DriverModules[N]> {
  let missing: unknown;
  try {
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the package named is the one `DriverModules` describes
    return await importer(name) as DriverModules[N];
  } catch (error) {
    missing = error;
  }
  const sqlite = STORE_SQLITE_DRIVERS.some((driver) => driver === name);
  const there = drivers === undefined ? undefined : resolvedIn(sqlite ? join(drivers, STORE_SQLITE_LINKS) : drivers, name);
  if (there !== undefined) {
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- as above, from the hub's drivers folder
    return await importer(there) as DriverModules[N];
  }
  const where = drivers === undefined
    ? "list it in system.json's server.external"
    : sqlite
      ? `the hub links its own copy into ${join(drivers, STORE_SQLITE_LINKS)} when it starts a system whose system.json lists it in server.external, so restart the system from the hub`
      : `the hub installs it into ${drivers} when the store is placed in that database, so place it again, or run npm install --prefix "${drivers}" ${name}`;
  throw new Error(`The store needs the ${name} package, which isn't installed: ${where} (${missing instanceof Error ? missing.message : String(missing)}).`, { cause: missing });
}

/** Kysely over a dialect with the store's plugins: portable types first, then the schema an external store lives in. */
function storeKysely(dialect: ConstructorParameters<typeof Kysely>[0]['dialect'], engine: StoreEngine, schema?: string): { db: AnyKysely; plugin: PortablePlugin } {
  const plugin = new PortablePlugin(engine);
  const plugins: KyselyPlugin[] = [plugin];
  const base = new Kysely<Record<string, Record<string, unknown>>>({ dialect, plugins });
  return { db: schema === undefined ? base : base.withSchema(schema), plugin };
}

// ─── SQLite with the system ───────────────────────────────────────────────────

/** Kysely's SQLite driver, but transactions take the write lock when they begin (as the hub's own store does). */
class ImmediateDriver extends SqliteDriver {
  override async beginTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw('begin immediate'));
  }
}

/** Kysely's SQLite dialect with the immediate-transaction driver. */
class ImmediateDialect extends SqliteDialect {
  readonly #database: BetterSqlite3.Database;

  constructor(database: BetterSqlite3.Database) {
    super({ database });
    this.#database = database;
  }

  override createDriver(): Driver {
    return new ImmediateDriver({ database: this.#database });
  }
}

/**
 * Open a SQLite file with sqlite-vec loaded, WAL, and a busy timeout. better-sqlite3 and sqlite-vec are the system's
 * own, else the hub's in its drivers folder (`drivers`, `FNLOOM_STORE_DRIVERS`).
 */
export async function openSqliteFile(file: string, drivers?: string): Promise<BetterSqlite3.Database> {
  const { default: Database } = await loadStoreDriver('better-sqlite3', drivers);
  const vec = await loadStoreDriver('sqlite-vec', drivers);
  const database = new Database(file);
  vec.load(database);
  database.pragma('busy_timeout = 5000');
  if (file !== ':memory:') { database.pragma('journal_mode = WAL'); }
  database.pragma('synchronous = NORMAL');
  return database;
}

/** The row `wal_checkpoint` gives: whether it was blocked, the log's frames, and how many went into the file. */
const CheckpointRow = z.object({ busy: z.number(), log: z.number(), checkpointed: z.number() });

/**
 * Fold the write-ahead log into the file and empty it. A reader or writer still holding the log (the busy timeout
 * passed) leaves it part-way, which is refused: the copy would then need the log beside the file.
 */
export function checkpointWal(database: BetterSqlite3.Database): Promise<void> {
  const row = CheckpointRow.parse(z.array(z.unknown()).parse(database.pragma('wal_checkpoint(TRUNCATE)'))[0]);
  if (row.busy !== 0) { return Promise.reject(new Error(`The store's write-ahead log is in use (${row.checkpointed} of ${row.log} pages folded in), so it couldn't be folded into store.db.`)); }
  return Promise.resolve();
}

/** A snapshot's file name: when it was made (so names sort oldest first), and a few random letters to keep it unique. */
export function snapshotName(now: number): string {
  return `${new Date(now).toISOString().replace(/[:.]/g, '-').toLowerCase()}-${randomBytes(3).toString('hex')}.db`;
}

/** Remove all but the newest `keep` snapshots in a folder. */
export async function pruneSnapshots(dir: string, keep: number = STORE_SNAPSHOTS): Promise<void> {
  const names = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith('.db')).sort();
  for (const old of names.slice(0, Math.max(0, names.length - keep))) { await rm(join(dir, old), { force: true }); }
}

/** Copy a SQLite file aside with `VACUUM INTO` (a whole, consistent copy, even while it is open). */
export async function vacuumInto(database: BetterSqlite3.Database, dir: string, now: number): Promise<string> {
  await mkdir(dir, { recursive: true });
  const name = snapshotName(now);
  database.prepare('vacuum into ?').run(join(dir, name));
  await pruneSnapshots(dir);
  return name;
}

/**
 * Put a snapshot back as a SQLite file (closed), dropping its write-ahead log. The copy is made beside the file and
 * renamed over it, so a copy that fails part-way leaves the file as it was.
 */
export async function restoreSnapshot(file: string, dir: string, snapshot: string): Promise<void> {
  const staged = `${file}.restoring`;
  try {
    await copyFile(join(dir, snapshot), staged);
    await rm(`${file}-wal`, { force: true });
    await rm(`${file}-shm`, { force: true });
    await rename(staged, file);
  } finally {
    await rm(staged, { force: true }).catch(() => undefined);
  }
}

/** Where a store with the system keeps its files, in the instance's data folder. */
export interface LocalStorePaths {
  /** `<data>/store`: everything of the store's, so deleting the store is deleting this folder. */
  readonly dir: string;
  /** The store's file. */
  readonly file: string;
  /** Copies made before migrations run. */
  readonly snapshots: string;
  /** Old copies a move left behind, kept until the admin deletes them. */
  readonly backups: string;
  /** Where a move builds and receives copies; emptied when it ends. */
  readonly moving: string;
}

/** Where a store with the system keeps its files, in the instance's data folder. */
export function localStorePaths(dataDir: string): LocalStorePaths {
  const dir = join(dataDir, 'store');
  return { dir, file: join(dir, 'store.db'), snapshots: join(dir, 'snapshots'), backups: join(dir, 'backups'), moving: join(dir, 'moving') };
}

/** Open any SQLite file as a store connection (a move's copy), without snapshots; `drivers` as `openSqliteFile`'s. */
export async function openSqliteStore(file: string, drivers?: string): Promise<StoreConnection> {
  const database = await openSqliteFile(file, drivers);
  const { db, plugin } = storeKysely(new ImmediateDialect(database), 'sqlite');
  return {
    db, plugin, place: { engine: 'sqlite' },
    close: async () => {
      await db.destroy();
      if (database.open) { database.close(); }
    },
  };
}

/** Open the store with the system: SQLite in the data folder; `drivers` as `openSqliteFile`'s. */
export async function openLocalStore(dataDir: string, now: () => number, drivers?: string): Promise<StoreConnection> {
  const paths = localStorePaths(dataDir);
  await mkdir(paths.dir, { recursive: true });
  const database = await openSqliteFile(paths.file, drivers);
  const { db, plugin } = storeKysely(new ImmediateDialect(database), 'sqlite');
  // Kysely closes the file only once it has used it; a store opened and closed unused is closed here
  const closeLocal = async (): Promise<void> => {
    await db.destroy();
    if (database.open) { database.close(); }
  };
  return {
    db, plugin, place: { engine: 'sqlite' },
    snapshot: () => vacuumInto(database, paths.snapshots, now()),
    checkpoint: () => checkpointWal(database),
    measure: (at) => measureSqlite(db, async () => await fileBytes(paths.file) + await fileBytes(`${paths.file}-wal`), at),
    async restore(snapshot) {
      await closeLocal();
      await restoreSnapshot(paths.file, paths.snapshots, snapshot);
    },
    close: closeLocal,
  };
}

/**
 * A store with the system held in memory (SQLite `:memory:` with sqlite-vec), for tests: gone once it closes. It is
 * measured like a file (its size is its pages), but a move refuses it: there is no file to copy, and closing it for the
 * copy would lose it.
 */
export async function openMemoryStore(): Promise<StoreConnection> {
  const database = await openSqliteFile(':memory:');
  const { db, plugin } = storeKysely(new ImmediateDialect(database), 'sqlite');
  const pages = (): Promise<number> => {
    const count = z.number().parse(database.pragma('page_count', { simple: true }));
    const size = z.number().parse(database.pragma('page_size', { simple: true }));
    return Promise.resolve(count * size);
  };
  return {
    db, plugin, place: { engine: 'sqlite' }, memory: true,
    measure: (at) => measureSqlite(db, pages, at),
    async close() {
      await db.destroy();
      if (database.open) { database.close(); }
    },
  };
}

/** The size of a store's file, for the Storage panel (0 when there is none yet). */
export async function fileBytes(file: string): Promise<number> {
  return (await stat(file).catch(() => undefined))?.size ?? 0;
}

// ─── SQLite on the hub ────────────────────────────────────────────────────────

/** Open the store the hub keeps for this instance (`storeOpen` answers once the hub has it open). */
export async function openHubStore(hub: HubAccess, signal: AbortSignal): Promise<StoreConnection> {
  const link = await hub.ready(signal);
  await link.call('storeOpen', {}, { signal });
  const { db, plugin } = storeKysely(new LinkDialect(hub, signal), 'sqlite');
  return {
    db, plugin, place: { engine: 'sqlite' },
    snapshot: async () => (await (await hub.ready(signal)).call('storeSnapshot', {}, { signal })).snapshot,
    async restore(snapshot) {
      await (await hub.ready(signal)).call('storeRestore', { snapshot: StoreSnapshotName.parse(snapshot) }, { signal });
    },
    close: () => db.destroy(),
  };
}

// ─── External: Postgres and SQL Server ────────────────────────────────────────

/** A SQL Server connection URL's parts: `sqlserver://user:password@host:1433/database?encrypt=true&trustServerCertificate=false`. */
export const SqlServerUrl = z.string().transform((text, ctx) => {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    ctx.addIssue({ code: 'custom', message: 'A SQL Server connection is a URL: sqlserver://user:password@host:1433/database' });
    return z.NEVER;
  }
  if (url.protocol !== 'sqlserver:' && url.protocol !== 'mssql:') {
    ctx.addIssue({ code: 'custom', message: 'A SQL Server connection URL starts with sqlserver://' });
    return z.NEVER;
  }
  const flag = (name: string, fallback: boolean): boolean => {
    const value = url.searchParams.get(name);
    return value === null ? fallback : value === 'true' || value === '1' || value === 'yes';
  };
  return {
    server: url.hostname,
    port: url.port === '' ? 1433 : Number(url.port),
    database: decodeURIComponent(url.pathname.replace(/^\//, '')) || 'master',
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    encrypt: flag('encrypt', true),
    trustServerCertificate: flag('trustServerCertificate', false),
  };
});
export type SqlServerUrl = z.output<typeof SqlServerUrl>;

/** The schema an external store lives in, made if it isn't there. */
async function ensureSchema(db: AnyKysely, engine: ExternalEngine, schema: string): Promise<void> {
  if (engine === 'postgres') {
    await sql`create schema if not exists ${sql.id(schema)}`.execute(db);
    return;
  }
  await sql`if schema_id(${schema}) is null exec(${`create schema [${schema}]`})`.execute(db);
}

const Row = z.record(z.string(), z.unknown());

/** Refuse a database that can't hold the store's vectors: Postgres without pgvector, SQL Server before 2025. */
async function checkVectors(db: AnyKysely, engine: ExternalEngine): Promise<void> {
  if (engine === 'postgres') {
    const found = await sql`select 1 as ok from pg_available_extensions where name = 'vector'`.execute(db);
    if (found.rows.length === 0) { throw new Error('This store keeps vectors, and this Postgres database has no pgvector extension: install pgvector, or keep the store on the hub or with the system.'); }
    await sql`create extension if not exists vector`.execute(db);
    return;
  }
  const version = await sql`select cast(serverproperty('ProductMajorVersion') as int) as major`.execute(db);
  const major = Number(Row.parse(version.rows[0] ?? {})['major'] ?? 0);
  if (major < 17) { throw new Error(`This store keeps vectors, which need SQL Server 2025 (version 17) or later; this server is version ${major}. Keep the store on the hub or with the system.`); }
}

/**
 * Open an external store: Postgres or SQL Server, its tables in `schema`. Its driver is the system's own, else the
 * one in the hub's drivers folder (`drivers`, `FNLOOM_STORE_DRIVERS`).
 */
export async function openExternalStore(engine: ExternalEngine, connection: string, schema: string, vectors: boolean, drivers?: string): Promise<StoreConnection> {
  const dialect = engine === 'postgres' ? await postgresDialect(connection, drivers) : await sqlServerDialect(connection, drivers);
  const { db, plugin } = storeKysely(dialect, engine, schema);
  try {
    await ensureSchema(db, engine, schema);
    if (vectors) { await checkVectors(db, engine); }
  } catch (error) {
    await db.destroy();
    throw error;
  }
  return { db, plugin, place: { engine, schema }, measure: (at) => measureExternal(db, { engine, schema }, at), close: () => db.destroy() };
}

/** Kysely's Postgres dialect over a `pg` pool. */
async function postgresDialect(connection: string, drivers?: string): Promise<PostgresDialect> {
  const pg = await loadStoreDriver('pg', drivers);
  return new PostgresDialect({ pool: new pg.default.Pool({ connectionString: connection, max: 10 }) });
}

/** Kysely's SQL Server dialect over `tedious` connections pooled by `tarn`. */
async function sqlServerDialect(connection: string, drivers?: string): Promise<MssqlDialect> {
  const parts = SqlServerUrl.parse(connection);
  const tedious = await loadStoreDriver('tedious', drivers);
  const tarn = await loadStoreDriver('tarn', drivers);
  return new MssqlDialect({
    tarn: { ...tarn, options: { min: 0, max: 10 } },
    tedious: {
      ...tedious,
      connectionFactory: () => new tedious.Connection({
        server: parts.server,
        authentication: { type: 'default', options: { userName: parts.user, password: parts.password } },
        options: { port: parts.port, database: parts.database, encrypt: parts.encrypt, trustServerCertificate: parts.trustServerCertificate },
      }),
    },
  });
}
