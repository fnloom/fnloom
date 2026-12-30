/**
 * The store module: the hub's one database behind a port. SQLite (better-sqlite3 + sqlite-vec, typed with Kysely) is
 * the implementation now; Postgres + pgvector can replace it behind the same port. The same database file backs the
 * ayepi ports the hub uses (work queue/store/pubsub and the rate store, from `@ayepi/sqlite`), so one file holds
 * everything. Every row read is parsed with its table's schema from core's `HUB_TABLES`.
 *
 * The implementation is `SqliteStore` (`store/sqlite.ts`, opened with `openSqliteStore`); `HybridSearch`
 * (`store/hybrid.ts`) merges the vector and text indexes by reciprocal rank on any `HubStore`.
 */
import type { IndexedKind, KeyOf, Page, QualifiedName, RowOf, TableName } from '@fnloom/core';
import type { Logger } from '@ayepi/log';
import type { RateLimitResult, RateLimitRule, RateLimitStore } from '@ayepi/rate';
import type { SqliteDeadLetter } from '@ayepi/sqlite';
import type { PubSub, PulledWork, PushOptions, Queue, Store } from '@ayepi/work';
import type { StoreTuning } from './env.ts';
import type { ScalarKey } from './schema.ts';
import type { RecordQueries } from './records.ts';
import type { RecordIndex, RecordIndexChange } from './record-indexes.ts';
import type { ListQueries } from './lists.ts';
import type { HubMetaPort } from './hub-meta.ts';
import type { UpdateSql } from './update-sql.ts';
import type { DataQueryPort, StoreSql } from './driver.ts';
import type { ExtensionTable, ExtensionTableInfo } from './extension-tables.ts';

export type { RecordCount, RecordFind, RecordFound, RecordQueries } from './records.ts';
export type { ListColumn, ListCondition, ListFind, ListFound, ListQueries, ListValue, ListValues } from './lists.ts';

export type { JsonIndex, ScalarKey } from './schema.ts';
export type { ExtensionTable, ExtensionTableInfo, ExtensionTableSpec, KeyField, KeyOfFields } from './extension-tables.ts';

/**
 * A filter on one column: equal to a value, one of some values, a bound (`gt`, `gte`, `lt`, `lte`), or whether the
 * field is set at all (`exists`, for optional fields).
 */
export type ColumnFilter<V> =
  | V
  | { in: readonly V[] }
  | { gt: V }
  | { gte: V }
  | { lt: V }
  | { lte: V }
  | { exists: boolean }
  | { inSelect: SubSelect }
  /** The anti-join: a value that none of the sub-select's rows has (an absent value never matches): rows whose chat is gone. */
  | { notInSelect: SubSelect }
  /** Both ends of a range at once (`{ gte: 'ab', lt: 'ac' }`: a prefix's rows on an index). */
  | { readonly gt?: V; readonly gte?: V; readonly lt?: V; readonly lte?: V };

/**
 * The values of one column of another table's rows, as the database reads them inside the same statement
 * (`column in (select …)`, a semi-join): a group's members, a person's own sessions, without reading them into the hub
 * first. Make one with `selectOf`, which checks the table, the column and the where at compile time.
 */
export interface SubSelect {
  readonly from: TableName;
  readonly select: string;
  readonly where?: Readonly<Record<string, unknown>> | undefined;
}

/** A semi-join filter (`SubSelect`): the `select` column of the `from` rows that `where` matches. */
export function selectOf<K extends TableName>(from: K, select: ScalarKey<RowOf<K>>, where?: Where<RowOf<K>>): { inSelect: SubSelect } {
  return { inSelect: { from, select, ...(where === undefined ? {} : { where }) } };
}

/**
 * A filter comparing a column with another column of the same row, in the database: true where the column differs from
 * `differsFrom`'s value (absent differs from a value; two absent values don't), with `prefix`, a constant text, put
 * before that value first (a text column only). For "is this row's derived field out of date", without reading rows.
 */
export interface ColumnCompare<Row> {
  readonly differsFrom: ScalarKey<Row>;
  readonly prefix?: string;
}

/**
 * A filter on columns. All given columns must match. Only scalar fields (strings, numbers, booleans, enums) are
 * columns that can be filtered; objects, arrays and JSON fields can't, and naming one doesn't compile.
 */
export type Where<Row> = { [K in ScalarKey<Row>]?: ColumnFilter<Exclude<Row[K], undefined>> | ColumnCompare<Row> } & {
  /** Any one of these must match too (an or), beside the columns given: a person's own chats or those shared with them. */
  readonly $or?: ReadonlyArray<Where<Row>> | undefined;
};

/** An order: scalar fields, each ascending or descending. Absent fields sort first ascending, last descending. */
export type Order<Row> = ReadonlyArray<readonly [ScalarKey<Row>, 'asc' | 'desc']>;

/** A bounded, ordered read. Nothing reads a whole table. Rows with equal order values are ordered by key. */
export interface TableQuery<Row> {
  where?: Where<Row> | undefined;
  order?: Order<Row> | undefined;
  /** The most rows to return: a whole number of at least 1. */
  limit: number;
  /** The cursor of the previous page. */
  cursor?: string | undefined;
  /**
   * Fields not read: their columns are left out of the read (a large JSON field a list never shows, such as a model
   * call's whole request), and each row gets the value given here instead (`undefined` for an optional field), checked
   * by the row's schema like any value read.
   */
  unread?: Readonly<Record<string, unknown>> | undefined;
}

/** The scalar fields of a row whose values are numbers: the ones `Table.totals` can add up. */
export type NumberKey<Row> = { [K in ScalarKey<Row>]-?: Exclude<Row[K], undefined> extends number ? K : never }[ScalarKey<Row>];

/** What to add up (`Table.totals`): number columns over the rows a where matches, grouped by one column when `by` says. */
export interface TotalsQuery<Row> {
  where?: Where<Row> | undefined;
  /** The columns to sum (an absent value counts as 0). */
  sum: ReadonlyArray<NumberKey<Row>>;
  /** Group by this column: one total per value (an absent value is its own group, `undefined`). */
  by?: ScalarKey<Row> | undefined;
}

/** One group's totals: how many rows, and each summed column's sum (by column name). */
export interface Totals {
  /** The group's value of `by` (absent without `by`, and for the rows that have none). */
  readonly group?: string | number | boolean | undefined;
  readonly count: number;
  readonly sums: Readonly<Record<string, number>>;
}

/**
 * One table, typed by its row and by the key its readers pass (core's `KeyOf`: the key field's branded value, or
 * the parts of a composite key by name), so a key of another table, or a hand-joined string, doesn't compile.
 */
export interface Table<Row, Key> {
  get(key: Key): Promise<Row | undefined>;
  find(query: TableQuery<Row>): Promise<Page<Row>>;
  count(where?: Where<Row>): Promise<number>;
  /**
   * Sums and counts in the database, never by reading rows: one group without `by` (a count of 0 and sums of 0 when
   * nothing matches), else one per value of `by` that has rows, in no set order.
   */
  totals(query: TotalsQuery<Row>): Promise<Totals[]>;
  /** Insert; refused when the key exists. */
  insert(row: Row): Promise<Row>;
  /** Insert or replace by key. */
  put(row: Row): Promise<Row>;
  /** Insert or replace many rows by key, in as few statements as the database allows. */
  putAll(rows: readonly Row[]): Promise<void>;
  /** Change some fields; refused when the key doesn't exist. The result is parsed with the row schema. */
  update(key: Key, patch: Partial<Row>): Promise<Row>;
  remove(key: Key): Promise<boolean>;
  /**
   * Remove every row a where matches in one statement, never reading them into the hub (retention, a chat's rows). With
   * `limit`, at most that many (the first by key), so a large backlog can go in bounded steps. Answers how many went.
   */
  removeWhere(where: Where<Row>, options?: { readonly limit?: number }): Promise<number>;
  /**
   * Set scalar columns of every row a where matches in one statement (`undefined` clears an optional one), never reading
   * them into the hub. Only scalar columns: a JSON field is changed row by row (`update`). Answers how many rows changed.
   */
  updateWhere(where: Where<Row>, set: ScalarPatch<Row>): Promise<number>;
  /**
   * Add to number columns of every row a where matches, in one statement in the database (`column = column + by`, an
   * absent value counting as 0), never reading them into the hub: a total that two writers add to at once keeps both
   * (a run's cost, and its parents' roll-ups). Answers how many rows changed.
   */
  incrementWhere(where: Where<Row>, by: NumberPatch<Row>): Promise<number>;
}

/** Amounts to add to a row's number columns (`Table.incrementWhere`). */
export type NumberPatch<Row> = { readonly [K in NumberKey<Row>]?: number | undefined };

/** Values for a row's scalar columns (`Table.updateWhere`); `undefined` clears an optional one. */
export type ScalarPatch<Row> = { readonly [K in ScalarKey<Row>]?: Row[K] | undefined };

/** The table of one hub table name. */
export type HubTable<K extends TableName> = Table<RowOf<K>, KeyOf<K>>;

/** One indexed item: its kind and its key within that kind. */
export interface IndexedItem {
  readonly kind: IndexedKind;
  readonly key: string;
}

/** The most items a `within` filter sends to the database in one statement; longer lists go in several. */
export const WITHIN_CHUNK = 500;

/**
 * A vector index per embedder (sqlite-vec now, pgvector later). An embedder's dimensions come from its declaration
 * (`EmbedderDecl.dimensions`): `ensure` makes its table at that size, and remakes it (dropping vectors of another
 * size, which can't be compared) when the size changed.
 */
export interface VectorIndex {
  /** Make the embedder's table at this size if needed; true when vectors of another size were dropped. */
  ensure(embedder: QualifiedName, dimensions: number): Promise<boolean>;
  /** Store vectors; refused (`unknown-embedder`) until the embedder's size is ensured, and for a vector of another size. */
  upsert(embedder: QualifiedName, entries: ReadonlyArray<{ kind: IndexedKind; key: string; vector: readonly number[] }>): Promise<void>;
  /** Remove vectors by key; nothing to do for an embedder with no table yet. */
  remove(embedder: QualifiedName, kind: IndexedKind, keys: readonly string[]): Promise<void>;
  /**
   * Nearest by cosine distance; `score` is similarity in [0, 1]. An embedder with no table yet has no vectors, so none.
   * What `where` keeps to (`IndexWhere`) the database applies in the nearest-neighbour search, so `limit` hits still come.
   */
  nearest(embedder: QualifiedName, vector: readonly number[], limit: number, where?: IndexWhere): Promise<Array<{ kind: IndexedKind; key: string; score: number }>>;
}

/**
 * What an index search keeps to, each applied by the database itself: these `kinds`, only the items `within`, only keys
 * starting with `prefix`, and never a key in `excludeKeys` (of any kind: what a chat was suggested before, say).
 */
export interface IndexWhere {
  readonly kinds?: readonly IndexedKind[] | undefined;
  readonly within?: ReadonlyArray<IndexedItem> | undefined;
  readonly prefix?: string | undefined;
  readonly excludeKeys?: readonly string[] | undefined;
}

/** Full-text search over indexed text (SQLite FTS5 now). `score` is higher for better matches. */
export interface TextIndex {
  upsert(entries: ReadonlyArray<{ kind: IndexedKind; key: string; text: string }>): Promise<void>;
  remove(kind: IndexedKind, keys: readonly string[]): Promise<void>;
  /** What the query keeps to (`within`, `prefix`, `excludeKeys`) is applied inside the database's search. */
  search(query: TextQuery): Promise<Array<{ kind: IndexedKind; key: string; score: number }>>;
}

/** One text search: the words, the kinds of item, how many hits, and what else to keep to (`IndexWhere`). */
export interface TextQuery extends Omit<IndexWhere, 'kinds'> {
  readonly text: string;
  readonly kinds: readonly IndexedKind[];
  readonly limit: number;
}

/**
 * A work queue on the hub's database: an `@ayepi/work` `Queue` whose every operation is a promise (it waits for the
 * connection), that also reports its size and dead letters.
 */
export interface HubQueue extends Queue {
  push(body: string, opts?: PushOptions): Promise<void>;
  pop(max: number, visibility: number): Promise<PulledWork[]>;
  heartbeat(pulled: PulledWork, visibility: number): Promise<void>;
  ack(pulled: PulledWork): Promise<void>;
  fail(pulled: PulledWork, delay?: number): Promise<void>;
  deadLetter(body: string, error: string): Promise<void>;
  /** Items in the queue, leased or not. */
  size(): Promise<number>;
  /** Items that ran out of retries, oldest first (default 100). */
  dead(limit?: number): Promise<SqliteDeadLetter[]>;
  /** How many items ran out of retries, counted by the database. Absent on a backend that can't count them. */
  deadCount?(): Promise<number>;
  /**
   * Bring items queued before tags up to date (their priority, and tags from `classify`); returns how many it
   * classified. Absent on a backend that keeps no tags or has no items from before them.
   */
  adoptUntagged?(classify: (body: string) => readonly string[]): Promise<number>;
}

/** The `@ayepi/work` key/value store on the hub's database, every operation a promise, with delete and increment. */
export interface HubKeyValue extends Store {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string, ttl?: number): Promise<void>;
  delete(key: string): Promise<void>;
  setIfNotExists(key: string, value: string, ttl?: number): Promise<boolean>;
  increment(key: string, by: number, ttl?: number): Promise<number>;
}

/** The `@ayepi/rate` store on the hub's database, every operation a promise. */
export interface HubRateStore extends RateLimitStore {
  consume(key: string, rule: RateLimitRule, now: number, cost: number): Promise<RateLimitResult>;
  reset(key: string): Promise<void>;
}

/**
 * The work engine's pub/sub (its wake-ups). SQLite's is in process: a publish reaches every subscriber before it returns.
 * A database's (Postgres, `HubExtension.storeDrivers`) reaches this process's subscribers once the message is stored,
 * when the promise settles, and other processes' after that.
 */
export interface HubPubSub extends PubSub {
  publish(message: string): void | Promise<void>;
}

/**
 * The ayepi ports on the hub's database. On the store they wait for the connection, so they never land inside an
 * open transaction; on a transaction's store (`tx`) they run as part of it, so work enqueued in a transaction is
 * only queued if it commits.
 */
export interface AyepiPorts {
  /** The default work queue, the key/value store and pub/sub, to spread into `createWork`. */
  readonly work: { queue: HubQueue; store: HubKeyValue; pubsub: HubPubSub };
  /**
   * The channel the hub's live events cross processes on (`bus/relay.ts`): its own, so the work engine never parses
   * them. Absent when this database has one process (SQLite with polling off): the relay then stays off.
   */
  readonly bus?: HubPubSub | undefined;
  /**
   * Tell the ports whether other hub processes share this database now (they are told as hubs come and go): SQLite
   * then writes its pub/sub messages for them and reads theirs, and alone writes and polls nothing. Absent on ports that
   * always reach every process (a networked database's).
   */
  readonly shareProcesses?: ((on: boolean) => void) | undefined;
  /** A named queue in the same table, for a work type that should not share the default one. */
  queue(name: string): HubQueue;
  readonly rate: HubRateStore;
}

/** The storage port. */
export interface HubStore {
  table<K extends TableName>(name: K): HubTable<K>;
  /**
   * One of an extension's own tables (`extensionTable`), in this store's scope (inside `tx`, the transaction's). It must
   * be declared (`StoreOptions.tables`, from the extensions' `tables`) so `migrate` made it; refused (`bad-query`) if not.
   */
  extensionTable<Row, Key>(table: ExtensionTable<Row, Key>): Table<Row, Key>;
  /**
   * Run `fn` in one transaction; everything it does through `store` (tables, indexes and ports) commits or rolls back
   * together. Nested `tx` on that store is a savepoint. Inside `fn`, use only `store`: the outer store waits for the
   * transaction to finish, so awaiting it there never returns.
   */
  tx<T>(fn: (store: HubStore) => Promise<T>): Promise<T>;
  readonly vectors: VectorIndex;
  readonly text: TextIndex;
  /** Build 8: queries on the data system's records by the fields inside their values. */
  readonly recordQueries: RecordQueries;
  /** A list's filters, sort and page run in SQL over one table (`lists.ts`). */
  readonly lists: ListQueries;
  readonly ports: AyepiPorts;
  /**
   * The hub's bookkeeping about its data (`_hub`: its generation, the versions that ran on it, the data steps that
   * ran). Absent on a store that keeps none (a test double), which then runs every data step at every start.
   */
  readonly meta?: HubMetaPort | undefined;
  /**
   * Copy the whole database to a file while the hub runs, when the driver can (SQLite); false when it can't (the
   * deployment backs it up itself). Absent on a store that can't.
   */
  backup?(file: string): Promise<boolean>;
  /** The database's size in bytes, as its driver measures it (SQLite: its pages; Postgres: its schema). Absent on a store that can't. */
  size?(): Promise<number | undefined>;
  /** SQL an update's installer may send with `db.read`/`db.write` (`update-sql.ts`); absent when the driver doesn't serve it. */
  readonly updateSql?: UpdateSql | undefined;
  /** The hub data query's reads (`DataQueryPort`); absent when the driver doesn't serve them. */
  readonly dataQuery?: DataQueryPort | undefined;
  /**
   * The driver's SQL (`StoreSql`), for what writes SQL over the store's tables besides the store: the hub data query's
   * engine reads a record's fields with it (`queryValueText`), as the record indexes are made. Absent on a test double.
   */
  readonly sql?: StoreSql | undefined;
  /** Create or upgrade tables. Safe to run on every start. */
  migrate(): Promise<void>;
  /**
   * Make the expression indexes stored types ask for on their records (declared refs and listed fields,
   * `record-indexes.ts`) and drop the ones none asks for any more. Absent on a store that makes none (a test double).
   */
  recordIndexes?(wanted: readonly RecordIndex[]): Promise<RecordIndexChange>;
  close(): Promise<void>;
}

/** How to open a store: a SQLite file (`:memory:` for tests). */
export interface StoreOptions {
  file: string;
  /**
   * Embedders whose vector tables `migrate` makes at once (tests); any other embedder's table is made when the
   * index learns its declared size (`vectors.ensure`).
   */
  dimensions?: Readonly<Record<string, number>>;
  /** The clock of the key/value store's expiries and the queue's leases (default `Date.now`). */
  now?: () => number;
  /** Where the store logs migrations (default `@ayepi/log`'s logger). */
  log?: Logger;
  /** Tunables; the defaults come from the `storeEnv` slice. */
  tuning?: Partial<StoreTuning>;
  /** The extensions' own tables (`HubExtension.tables`): `migrate` makes and upgrades them with the hub's. */
  tables?: readonly ExtensionTableInfo[];
}

/** Opens a store. The SQLite implementation is the default; tests use `:memory:`. */
export type StoreFactory = (options: StoreOptions) => Promise<HubStore>;
