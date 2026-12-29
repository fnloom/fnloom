/**
 * System stores: a system's own SQL database, declared in its contract (`Manifest.store`) and placed by the admin
 * when the system is installed. A store is the system's working tables (a timer's queue, a snapshot index, vectors it
 * manages itself); data that people see, search and share stays in hub records (`data.ts`).
 *
 * Where a store lives (`StorePlacement`, kept on the instance's row):
 * - **with the system** (the default): SQLite with sqlite-vec in the instance's data folder, run by the system itself;
 * - **on the hub**: SQLite with sqlite-vec, one file per instance in the hub's data folder. The system's statements
 *   travel over its link as compiled SQL and parameters (`storeRun`), and the hub runs them on that file only;
 * - **external**: Postgres or SQL Server, in a schema of the admin's choosing. The connection is kept as a sealed
 *   secret and handed to the system in its welcome (`StoreOpen`), like a config secret field.
 *
 * Every instance has its own store, and a store state (`StoreState`) the hub holds calls on: until a store is `ready`,
 * the hub keeps fn calls, hooks, firings and authoring waiting (up to `STORE_HOLD`), then refuses them. What the
 * system's migrations did is recorded inside the store and reported to the hub (`StoreStatusReport`).
 */
import { z } from 'zod';
import { SealedConfigSecret } from './config-secrets.ts';
import { Json, Timestamp } from './primitives.ts';

// ─── Declaring a store ────────────────────────────────────────────────────────

/** The engines a store can run on. SQLite (with sqlite-vec) serves both the `system` and the `hub` placement. */
export const StoreEngine = z.enum(['sqlite', 'postgres', 'sqlserver']);
export type StoreEngine = z.infer<typeof StoreEngine>;

/** Every engine, the default a store accepts. */
export const STORE_ENGINES: readonly StoreEngine[] = StoreEngine.options;

/**
 * A system's store, as its contract declares it (`store({ description, vectors, engines })`): what it holds, whether
 * it keeps vectors (`ctx.store.vectors(name)`), and which engines it may run on. Installing refuses a placement on an
 * engine the store does not accept.
 */
export const StoreDecl = z.object({
  /** What the store holds, in a sentence; shown on the install step and the system's Storage panel. */
  description: z.string().min(1).max(500),
  /** Whether the store keeps vectors: then an external database must be able to hold them (pgvector, SQL Server 2025). */
  vectors: z.boolean().default(false),
  /** The engines it may run on; default every one. `['sqlite']` keeps it on the hub or with the system. */
  engines: z.array(StoreEngine).min(1).default([...STORE_ENGINES]),
});
export type StoreDecl = z.infer<typeof StoreDecl>;

/** A migration's id: what it is known by forever once shipped (`001-notes`). Sorted as text, so they apply in order. */
export const MigrationId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/, 'A migration id is letters, digits, dots, dashes and underscores, starting with a letter or digit.');
export type MigrationId = z.infer<typeof MigrationId>;

/** A schema name an external store lives in: a plain SQL identifier, so it never needs quoting rules of its own. */
export const StoreSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/, 'A schema name is letters, digits and underscores, starting with a letter or underscore.');
export type StoreSchema = z.infer<typeof StoreSchema>;

/**
 * The most numbers a vector may have on each engine: sqlite-vec's `vec0` takes 8192, pgvector's `vector` 16000, and
 * SQL Server 2025's `VECTOR` 1998. A vector set larger than its engine takes is refused as a migration makes it, and
 * a move to an engine that can't hold a store's vector sets is refused before it starts.
 */
export const VECTOR_DIMENSIONS_MAX: { readonly [E in StoreEngine]: number } = { sqlite: 8192, postgres: 16_000, sqlserver: 1998 };

/** The engines an external store can be on. */
export const ExternalEngine = z.enum(['postgres', 'sqlserver']);
export type ExternalEngine = z.infer<typeof ExternalEngine>;

/**
 * The npm packages each external engine's driver is: `pg` for Postgres, `tedious` and `tarn` (its pool) for SQL Server.
 * They don't ship with the hub; a system loads them only when its store opens on that engine.
 */
export const STORE_ENGINE_DRIVERS = { postgres: ['pg'], sqlserver: ['tedious', 'tarn'] } as const satisfies Readonly<Record<ExternalEngine, readonly string[]>>;

/** A driver package's name. */
export type StoreDriverModule = (typeof STORE_ENGINE_DRIVERS)[ExternalEngine][number];

/** SQLite's drivers (sqlite-vec loaded into better-sqlite3), which a store with the system loads. */
export const STORE_SQLITE_DRIVERS = ['better-sqlite3', 'sqlite-vec'] as const;

/**
 * The folder, inside the hub's drivers folder (`FNLOOM_STORE_DRIVERS`), where the hub links its own SQLite drivers for
 * a system that has none of its own (`<drivers>/sqlite/node_modules/<name>`). It is apart from the Postgres and SQL
 * Server drivers npm installs into the drivers folder itself, so an install there never touches the links.
 */
export const STORE_SQLITE_LINKS = 'sqlite';

/** The versions of the drivers the hub installs when a system's `system.json` doesn't name its own. */
export const STORE_DRIVER_RANGES: Readonly<Record<StoreDriverModule, string>> = { pg: '^8.23.1', tedious: '^20.0.0', tarn: '^3.0.2' };

// ─── Where a store lives ──────────────────────────────────────────────────────

/** How placements are named: with the system (default), on the hub, or in an external database. */
export const StorePlacementKind = z.enum(['system', 'hub', 'external']);
export type StorePlacementKind = z.infer<typeof StorePlacementKind>;

/** The placement an instance gets when the admin chose none: with the system. */
export const DEFAULT_STORE_PLACEMENT: StorePlacementKind = 'system';

/**
 * Where an instance's store lives, as the hub keeps it on the instance's row: an external database's connection is
 * a sealed secret (its id in place of the value), never the plain text.
 */
export const StorePlacement = z.discriminatedUnion('placement', [
  z.object({ placement: z.literal('system') }),
  z.object({ placement: z.literal('hub') }),
  z.object({ placement: z.literal('external'), engine: ExternalEngine, connection: SealedConfigSecret, schema: StoreSchema }),
]);
export type StorePlacement = z.infer<typeof StorePlacement>;

/**
 * A placement as the admin gives it at install (`installSystem`, `--store`): an external database's connection in plain
 * text (a URL: `postgres://user:pass@host:5432/db`, `sqlserver://user:pass@host:1433/db?encrypt=true`), which the hub
 * seals before keeping it.
 */
export const StorePlacementInput = z.discriminatedUnion('placement', [
  z.object({ placement: z.literal('system') }),
  z.object({ placement: z.literal('hub') }),
  z.object({ placement: z.literal('external'), engine: ExternalEngine, connection: z.string().min(1).max(4000), schema: StoreSchema }),
]);
export type StorePlacementInput = z.infer<typeof StorePlacementInput>;

/**
 * Where to open the store, as the hub tells the system in its welcome. The system never chooses: an external
 * database's connection comes revealed here, as config secrets do in `configure`.
 */
export const StoreOpen = z.discriminatedUnion('placement', [
  z.object({ placement: z.literal('system') }),
  z.object({ placement: z.literal('hub') }),
  z.object({ placement: z.literal('external'), engine: ExternalEngine, connection: z.string().min(1), schema: StoreSchema }),
]);
export type StoreOpen = z.infer<typeof StoreOpen>;

/**
 * The engines that can hold a store's vectors: sqlite-vec (in every SQLite file), Postgres with the pgvector extension,
 * and SQL Server 2025 (its VECTOR type). A store that declares vectors is refused on any other.
 */
export const VECTOR_ENGINES: readonly StoreEngine[] = ['sqlite', 'postgres', 'sqlserver'];

/** What an external engine needs before it can hold a store's vectors, in plain words for the admin. */
export const VECTOR_NEEDS: Readonly<Record<ExternalEngine, string>> = {
  postgres: 'Postgres with the pgvector extension installed (CREATE EXTENSION vector)',
  sqlserver: 'SQL Server 2025 or newer, which has the VECTOR type',
};

/** The engine a placement runs on. */
export function storeEngineOf(placement: Pick<StorePlacement, 'placement'> & { readonly engine?: ExternalEngine }): StoreEngine {
  return placement.placement === 'external' && placement.engine !== undefined ? placement.engine : 'sqlite';
}

/**
 * What is wrong with putting a store on a placement, in plain words: an engine the store doesn't accept. Vectors are
 * held by every engine here (sqlite-vec, pgvector, SQL Server 2025's VECTOR); whether the database itself can (the
 * extension is there, the server is new enough) is checked when the store opens. Empty when it fits.
 */
export function storePlacementProblems(decl: StoreDecl, placement: Pick<StorePlacement, 'placement'> & { readonly engine?: ExternalEngine }): string[] {
  const engine = storeEngineOf(placement);
  const where = placement.placement === 'external' ? `an external ${engine} database` : `the ${placement.placement === 'hub' ? 'hub' : 'system'} (SQLite)`;
  if (!decl.engines.includes(engine)) { return [`This store runs only on ${decl.engines.join(', ')}, so it can't be kept in ${where}.`]; }
  if (decl.vectors && !VECTOR_ENGINES.includes(engine)) { return [`This store keeps vectors, which ${where} can't hold.`]; }
  return [];
}

// ─── A store's state and migrations ──────────────────────────────────────────

/**
 * Where an instance's store is: `preparing` (being opened), `migrating` (its pending migrations running), `ready`,
 * `moving` (being copied to another placement) or `failed` (the error says why; the system stays down).
 */
export const StoreState = z.enum(['preparing', 'migrating', 'ready', 'moving', 'failed']);
export type StoreState = z.infer<typeof StoreState>;

/** A migration that ran: its id, the checksum of its code when it ran, and when. */
export const AppliedMigration = z.object({ id: MigrationId, checksum: z.string().min(1), at: Timestamp });
export type AppliedMigration = z.infer<typeof AppliedMigration>;

/** What a store's migrations have done: applied (oldest first) and still pending (in the order they will run). */
export const StoreMigrations = z.object({ applied: z.array(AppliedMigration), pending: z.array(MigrationId) });
export type StoreMigrations = z.infer<typeof StoreMigrations>;

/** One of a store's tables and how many rows it has (the migrations' own record left out). */
export const StoreTableCount = z.object({ name: z.string().min(1).max(200), rows: z.number().int().min(0) });
export type StoreTableCount = z.infer<typeof StoreTableCount>;

/** At most this many tables are counted and reported; a store with more says so (`StoreMeasure.more`). */
export const STORE_TABLES_SHOWN = 200;

/**
 * How big a store is, as measured when it was last counted: its size in bytes (SQLite files only: an external
 * database's size isn't measured), and each table's row count.
 */
export const StoreMeasure = z.object({
  bytes: z.number().int().min(0).optional(),
  tables: z.array(StoreTableCount).max(STORE_TABLES_SHOWN),
  /** When it was counted. */
  at: Timestamp,
  /** It has more tables than `STORE_TABLES_SHOWN`; the rest weren't counted. */
  more: z.boolean().optional(),
});
export type StoreMeasure = z.infer<typeof StoreMeasure>;

/** What a system reports about its store (`storeStatus` on the link), each time its state changes. */
export const StoreStatusReport = z.object({
  state: StoreState,
  engine: StoreEngine,
  migrations: StoreMigrations,
  /** Why it failed, in plain words, when `state` is `failed`. */
  error: z.string().max(4000).optional(),
  /** Its size and tables, counted once it is ready (and again every few minutes while it stays ready). */
  measure: StoreMeasure.optional(),
});
export type StoreStatusReport = z.infer<typeof StoreStatusReport>;

/** A store's status as the hub keeps it: the last report, and when it came. */
export const StoreStatus = StoreStatusReport.extend({ at: Timestamp });
export type StoreStatus = z.infer<typeof StoreStatus>;

/** A placement as the admin pages show it: an external database's engine and schema, never its connection. */
export const ShownPlacement = z.discriminatedUnion('placement', [
  z.object({ placement: z.literal('system') }),
  z.object({ placement: z.literal('hub') }),
  z.object({ placement: z.literal('external'), engine: ExternalEngine, schema: StoreSchema }),
]);
export type ShownPlacement = z.infer<typeof ShownPlacement>;

// ─── Backups ──────────────────────────────────────────────────────────────────

/** A backup's id: a file's name for a SQLite copy (`2026-11-28t10-00-00-000z-1a2b3c.db`), else a name the hub gave it. */
export const StoreBackupId = z.string().regex(/^[0-9a-z][0-9a-z_.-]{0,120}$/);
export type StoreBackupId = z.infer<typeof StoreBackupId>;

/**
 * A copy of an instance's store the hub keeps track of, until the admin deletes it:
 * - `move`: the old copy a move left behind (the hub's file, the system's file, or the tables in the external
 *   database it moved from);
 * - `removed`: the store of an instance removed with "keep it", left where it was (`orphaned`). Installing the same
 *   system and instance again picks it up as its store again (reattach), and it leaves the list.
 *
 * Where it is: on the hub (`<stores>/<system>/backups/<instance>/<id>`, or the store's own file when orphaned), with
 * the system (`<data>/store/backups/<id>` on the system's machine, or its `store` folder when orphaned), or in an
 * external database's schema, which the hub never drops: deleting one of those only takes it off the list.
 */
export const StoreBackup = z.object({
  id: StoreBackupId,
  system: z.string(),
  instance: z.string(),
  where: ShownPlacement,
  /** Its size, for a SQLite copy whose size is known. */
  bytes: z.number().int().min(0).optional(),
  at: Timestamp,
  reason: z.enum(['move', 'removed']),
  /** Its instance was removed and it was kept: the store left behind, not a copy. */
  orphaned: z.boolean().default(false),
});
export type StoreBackup = z.infer<typeof StoreBackup>;

// ─── Moving a store ───────────────────────────────────────────────────────────

/** A move's id. */
export const StoreMoveId = z.string().regex(/^move_[0-9a-z]{8,40}$/);
export type StoreMoveId = z.infer<typeof StoreMoveId>;

/**
 * Where a move is:
 * - `draining`: new calls are held, and the runs still going get up to `STORE_MOVE_DRAIN` (60 s) to finish;
 * - `waiting`: runs are still going after that, and the move waits for the admin to answer (`systemStoreMoveAnswer`):
 *   cancel them, or keep waiting;
 * - `copying`: the system closed its store and copies it to the new placement;
 * - `switching`: the copy is checked, the placement switches, and the store opens on the new side;
 * - `done`: the store is ready on its new placement, the old copy kept as a backup;
 * - `failed`: the move stopped part-way (`error` says why); the old placement stays live.
 */
export const StoreMovePhase = z.enum(['draining', 'waiting', 'copying', 'switching', 'done', 'failed']);
export type StoreMovePhase = z.infer<typeof StoreMovePhase>;

/**
 * What a move does with runs still going once the 60 seconds are up: ask the admin (the default), cancel them, or
 * keep waiting for them without asking.
 */
export const StoreMoveRuns = z.enum(['ask', 'cancel', 'wait']);
export type StoreMoveRuns = z.infer<typeof StoreMoveRuns>;

/** The admin's answer to a move waiting on runs: cancel them, or keep waiting until they finish. */
export const StoreMoveAnswer = z.enum(['cancel', 'wait']);
export type StoreMoveAnswer = z.infer<typeof StoreMoveAnswer>;

/**
 * What the copy is doing: `exporting` (a whole copy of a SQLite store, `VACUUM INTO`), `transferring` (that copy
 * crossing the link in chunks), `migrating` (the empty target getting the store's migrations), `copying` (tables
 * copied in pages), `checking` (hashes or row counts compared).
 */
export const StoreMoveStep = z.enum(['exporting', 'transferring', 'migrating', 'copying', 'checking']);
export type StoreMoveStep = z.infer<typeof StoreMoveStep>;

/** How far a copy has got: its step, tables done of all (vector sets count as tables), rows copied and bytes moved. */
export const StoreMoveProgress = z.object({
  step: StoreMoveStep.optional(),
  tables: z.object({ done: z.number().int().min(0), total: z.number().int().min(0) }),
  /** The table being copied now. */
  table: z.string().max(200).optional(),
  rows: z.number().int().min(0),
  bytes: z.object({ done: z.number().int().min(0), total: z.number().int().min(0) }),
});
export type StoreMoveProgress = z.infer<typeof StoreMoveProgress>;

/** No progress yet. */
export const NO_MOVE_PROGRESS: StoreMoveProgress = { tables: { done: 0, total: 0 }, rows: 0, bytes: { done: 0, total: 0 } };

/** A store move, as the admin pages see it (`systemStoreMoveState`): the instance's current move, or its last one. */
export const StoreMove = z.object({
  move: StoreMoveId,
  system: z.string(),
  instance: z.string(),
  from: ShownPlacement,
  to: ShownPlacement,
  phase: StoreMovePhase,
  /** What it does with runs still going after 60 seconds. */
  runs: StoreMoveRuns,
  /** The runs on the instance still going (while `draining` or `waiting`). */
  running: z.array(z.string()),
  /** Set while the move waits for the admin's answer about the runs still going: since when. */
  asking: Timestamp.optional(),
  progress: StoreMoveProgress,
  startedAt: Timestamp,
  endedAt: Timestamp.optional(),
  /** Who started it. */
  by: z.string(),
  /** The backups it left (the old copy), once `done`. */
  backups: z.array(StoreBackup),
  /** Why it failed, in plain words, when `failed`. */
  error: z.string().max(4000).optional(),
});
export type StoreMove = z.infer<typeof StoreMove>;

/** How long a move gives running runs to finish before it asks the admin (`FNLOOM_STORE_MOVE_DRAIN`). */
export const STORE_MOVE_DRAIN = 60_000;

/** How many bytes of a SQLite copy cross the link in one chunk (before base64). */
export const STORE_MOVE_CHUNK = 192 * 1024;

/** How many rows a copy reads from a table at a time. */
export const STORE_MOVE_PAGE = 500;

/** An instance's store, on its row: where it lives, the last status the system reported, and its backups. */
export const InstanceStore = z.object({ placement: StorePlacement, status: StoreStatus.optional(), backups: z.array(StoreBackup).optional() });
export type InstanceStore = z.infer<typeof InstanceStore>;

/**
 * An instance's store as the admin pages see it (`systemStore`): what the contract declares, where it lives (an
 * external connection as `SECRET_KEPT`), its status, for a store the hub holds the file's size and snapshots, its
 * backups, and its current or last move.
 */
export const StoreView = z.object({
  system: z.string(),
  instance: z.string(),
  decl: StoreDecl,
  placement: ShownPlacement,
  /** The last status the system reported; absent until it first opened its store. */
  status: StoreStatus.optional(),
  /** Whether the hub holds calls to it now (its store isn't ready while it is connected, or it is moving). */
  holding: z.boolean(),
  /**
   * Its size and each table's rows: counted by the hub for a store it holds (as of the view), else as the system last
   * reported them.
   */
  measure: StoreMeasure.optional(),
  /** For a store on the hub: its file's size in bytes, and its snapshots, newest first. */
  file: z.object({ bytes: z.number().int().min(0), snapshots: z.array(z.object({ name: z.string(), bytes: z.number().int().min(0), at: Timestamp })) }).optional(),
  /** Its backups, newest first (`systemStoreBackups`). */
  backups: z.array(StoreBackup).default([]),
  /** The move going on now, or the last one since the hub started. */
  move: StoreMove.optional(),
});
export type StoreView = z.infer<typeof StoreView>;

// ─── Statements over the link (a store on the hub) ───────────────────────────

/** A transaction lease's id, from `storeBegin`. */
export const StoreLeaseId = z.string().regex(/^lease_[0-9a-z]{8,40}$/);
export type StoreLeaseId = z.infer<typeof StoreLeaseId>;

/** The rest of a statement's rows the hub keeps for a while (`StoreResult.more`), read a page at a time with `storeMore`. */
export const StoreRowsToken = z.string().regex(/^rows_[0-9a-z]{8,40}$/);
export type StoreRowsToken = z.infer<typeof StoreRowsToken>;

/** Bytes in a cell, base64: JSON has no bytes of its own. */
export const StoreBytes = z.object({ $bytes: z.string() });
export type StoreBytes = z.infer<typeof StoreBytes>;

/** One cell of a statement's parameters or results, as it rides the link: text, a number, null or bytes. */
export const StoreCell = z.union([z.string(), z.number(), z.null(), StoreBytes]);
export type StoreCell = z.infer<typeof StoreCell>;

/** One compiled statement (the SQL text and its parameters), run alone or inside the lease's transaction. */
export const StoreStatement = z.object({
  sql: z.string().min(1).max(1_000_000),
  params: z.array(StoreCell).max(32_766),
  lease: StoreLeaseId.optional(),
  /**
   * The asker reads rows a page at a time: rows past `STORE_PAGE_BYTES` stay on the hub and the answer's `more` names
   * them (`storeMore`). Without it the hub answers every row in one frame, or refuses a result too big for one.
   */
  page: z.boolean().optional(),
});
export type StoreStatement = z.infer<typeof StoreStatement>;

/** What a statement gave: its rows (for a statement that reads), how many rows it changed, and the last rowid it made. */
export const StoreResult = z.object({
  rows: z.array(z.record(z.string(), StoreCell)),
  changes: z.number().int().min(0).optional(),
  insertId: z.number().int().optional(),
  /** More rows wait on the hub (a statement asked with `page`): read them with `storeMore`, before `STORE_ROWS_KEEP` passes. */
  more: StoreRowsToken.optional(),
});
export type StoreResult = z.infer<typeof StoreResult>;

/** A transaction the hub opened for the system: its lease, and when it lapses unless a statement renews it. */
export const StoreLease = z.object({ lease: StoreLeaseId, expiresAt: Timestamp });
export type StoreLease = z.infer<typeof StoreLease>;

/** A snapshot of a store the hub holds (`VACUUM INTO`), named so it can be restored. */
export const StoreSnapshotName = z.string().regex(/^[0-9a-z][0-9a-z_.-]{0,120}\.db$/);
export type StoreSnapshotName = z.infer<typeof StoreSnapshotName>;

// ─── Defaults ─────────────────────────────────────────────────────────────────

/** How long a transaction lease lasts without a statement before the hub rolls it back. */
export const STORE_LEASE = 30_000;

/** The longest a transaction lease on a hub store lasts in all, however busy it is, before the hub rolls it back. */
export const STORE_LEASE_MAX = 300_000;

/** How long the hub holds a call to a system whose store isn't ready before refusing it. */
export const STORE_HOLD = 120_000;

/** The most rows one statement on a hub store may read; a statement that would read more is refused (`STORE_TOO_MANY_ROWS`). */
export const STORE_READ_ROWS = 100_000;

/** About the most bytes of cells one statement on a hub store may read, across its pages; more is refused too. */
export const STORE_READ_BYTES = 64 * 1024 * 1024;

/** About the most bytes of rows one answer of a hub store carries when the asker reads a page at a time. */
export const STORE_PAGE_BYTES = 512 * 1024;

/** How long the hub keeps a statement's unread pages after the last one was read. */
export const STORE_ROWS_KEEP = 60_000;

/** How long one read of a hub store may run before the hub stops it (`STATEMENT_TIMEOUT`). */
export const STORE_READ_TIMEOUT = 60_000;

/** How many snapshots of a SQLite store are kept (made before pending migrations run). */
export const STORE_SNAPSHOTS = 3;

/** The code a held call is refused with once its wait runs out. */
export const STORE_NOT_READY = 'STORE_NOT_READY';

/** What a held call is refused with once its wait runs out. */
export function storeNotReadyMessage(system: string): string {
  return `${system} is getting its storage ready`;
}

/** The table inside every store that records its applied migrations (with each one's checksum). */
export const STORE_MIGRATIONS_TABLE = '_store_migrations';

/**
 * Whether a table is the store's own bookkeeping, which the SDK keeps beside the system's tables (`_store_migrations`,
 * its lock, the portable column types, the vector sets), and the Storage panel leaves out.
 */
export function isStoreBookkeeping(table: string): boolean {
  return table.startsWith('_store_');
}

/** A row of SQLite's `sqlite_master`: what `userTables` reads. */
export interface SqliteMasterRow {
  readonly name: string;
  readonly type: string;
  readonly sql: string | null;
}

/**
 * The tables of a SQLite store worth showing the admin: its own tables and virtual tables (sqlite-vec's `vec0`), not
 * SQLite's own, not a virtual table's shadow tables (`<name>_chunks`, `<name>_rowids`, …), and not the store's own
 * bookkeeping (`isStoreBookkeeping`). Sorted by name.
 */
export function userTables(rows: readonly SqliteMasterRow[]): string[] {
  const tables = rows.filter((row) => row.type === 'table' && !row.name.startsWith('sqlite_') && !isStoreBookkeeping(row.name));
  const virtual = tables.filter((row) => /^\s*create\s+virtual\s+table/i.test(row.sql ?? '')).map((row) => `${row.name}_`);
  return tables.map((row) => row.name).filter((name) => !virtual.some((prefix) => name.startsWith(prefix))).sort();
}

/** Bytes as base64, in plain JavaScript (core runs in the browser too). */
function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) { text += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); }
  return btoa(text);
}

/**
 * Encode a value for a store cell on the wire: text and numbers as they are, a boolean as 1 or 0, bytes as base64,
 * anything else (a parsed JSON value) as JSON text.
 */
export function storeCell(value: unknown): StoreCell {
  if (value === null || value === undefined) { return null; }
  if (typeof value === 'string' || typeof value === 'number') { return value; }
  if (typeof value === 'bigint') { return Number(value); }
  if (typeof value === 'boolean') { return value ? 1 : 0; }
  if (value instanceof Uint8Array) { return { $bytes: toBase64(value) }; }
  return JSON.stringify(Json.parse(value));
}

/** Decode a store cell from the wire; base64 bytes become a `Uint8Array`. */
export function cellValue(cell: StoreCell): string | number | null | Uint8Array {
  return typeof cell === 'object' && cell !== null ? Uint8Array.from(atob(cell.$bytes), (char) => char.charCodeAt(0)) : cell;
}
