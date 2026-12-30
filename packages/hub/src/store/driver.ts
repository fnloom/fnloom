/**
 * The store's dialect seam: what a database driver gives the hub's store so the same tables, lists, records and
 * migrations run on it. Kysely writes the ordinary queries for any database; a `StoreDriver` supplies the parts
 * Kysely doesn't translate:
 *
 * - the connection and its transaction model (`StoreConnection.root`, a `Scope`): its Kysely dialect lives here;
 * - the text index and the vector index (`TextIndex`, `VectorIndex`), and the tables they keep (`migrateIndexes`);
 * - the work queue, key/value store, pub/sub and rate store the hub runs on (`AyepiPorts`);
 * - the SQL a dialect writes its own way (`StoreSql`): a value inside a JSON column, "any element of a JSON array
 *   matches" (and, when it can say it better, "the array has any / all of these texts", `listHas`), case-insensitive "contains", how a filter value is compared, column types, a table's columns, and (when
 *   it can) indexes on values inside JSON (`jsonIndexValue`) and on a JSON list's values (`listIndex`), and its indexes'
 *   null placement (`indexColumn`), and how the hub data query reads a record's field (`queryValueText`,
 *   `queryValueJson`) so its filters and joins read those indexes.
 *
 * SQLite (`store/sqlite.ts`) is the public driver. Another (Postgres, SQL Server) is added by an extension
 * (`HubExtension.storeDrivers`) and chosen with `FNLOOM_STORE`; it needs its capability (`store.<name>`) on.
 */
import type { CapabilityName, FilterValue, Json } from '@fnloom/core';
import type { UpdateSql } from './update-sql.ts';
import type { ColumnDefinitionBuilder, CreateTableBuilder, RawBuilder, SqlBool } from 'kysely';
import type { Db, Scope, StoredRow } from './db.ts';
import type { AyepiPorts, StoreOptions, TextIndex, VectorIndex } from './index.ts';
import type { ColumnKind } from './schema.ts';

/** A filter value bound as the database compares it: a plain value, or SQL around it (a cast). */
export type FilterCell = string | number | boolean | RawBuilder<unknown>;

/** A column's declared type, as Kysely's `addColumn` takes it (`text`, `integer`, `jsonb`, `nvarchar(max)`). */
export type ColumnType = Parameters<CreateTableBuilder<string, string>['addColumn']>[1];

/** The SQL a dialect writes its own way. Every value is bound, never spliced into SQL text. */
export interface StoreSql {
  /** How each column kind is declared (`text`, `integer`, `real`, `bool`, `json`). */
  readonly columnTypes: Readonly<Record<ColumnKind, ColumnType>>;
  /**
   * A filter value as the database compares it with a plain column (`json` false), or with a value read from inside a
   * JSON column (`jsonValue`, an element of `anyElement`; `json` true). SQLite compares both alike, reading booleans
   * back as 1 and 0; Postgres compares a JSON value as `jsonb`, so it answers the value as `jsonb` there.
   */
  cell(value: FilterValue, json: boolean): FilterCell;
  /** The value inside a JSON column at a path (`$.type`, checked to be plain dotted names): SQLite's `json_extract`. */
  jsonValue(column: RawBuilder<unknown>, path: string): RawBuilder<unknown>;
  /**
   * True when any element of the JSON array at `path` in `column` matches (`match` is given the element's value):
   * SQLite's `exists (select 1 from json_each(column, path) …)`.
   */
  anyElement(column: RawBuilder<unknown>, path: string, match: (element: RawBuilder<unknown>) => RawBuilder<SqlBool>): RawBuilder<SqlBool>;
  /**
   * True when the JSON array at `path` in `column` holds any (`any`) or every (`all`) one of `values`, all text: the list
   * filters (`has`, `hasAny`, `hasAll`, `hasNone`) on a list of texts, such as a record's `categories: text[]`, written
   * the way the database answers them from an index (Postgres: `(column #> path) ?| array[…]` and `?&`, which a GIN
   * index on the value serves). May answer null for a missing array. Absent (SQLite): the store writes them with
   * `anyElement`, one `exists` per value.
   */
  listHas?(column: RawBuilder<unknown>, path: string, values: readonly string[], how: 'any' | 'all'): RawBuilder<SqlBool>;
  /**
   * The value inside a JSON column at a path as plain text (a JSON string unquoted), for comparing with text columns and
   * text prefixes (SQLite's `json_extract` already is; Postgres' `#>>`). Absent on a driver that doesn't say: the store
   * then reads the JSON value cast to text, which keeps a string's quotes (`jsonTextOf`).
   */
  jsonText?(column: RawBuilder<unknown>, path: string): RawBuilder<unknown>;
  /**
   * What ends a `create table` so its rows are stored in key order with no separate row id (SQLite: `without rowid`),
   * for tables that ask (`TablePlan.byKey`). Absent: tables are made plainly (Postgres keeps no row id to save).
   */
  readonly clusterByKey?: RawBuilder<unknown>;
  /** True when the value, as text, holds `needle` in any case (`json`: the value was read from inside a JSON column). */
  containsText(value: RawBuilder<unknown>, needle: string, json: boolean): RawBuilder<SqlBool>;
  /** The columns a table has in the database (empty when the table doesn't exist). */
  columns(db: Db, table: string): Promise<Set<string>>;
  /**
   * One `order by` item with the store's null placement: absent values first ascending, last descending (SQLite and
   * Postgres: `nulls first` / `nulls last`; SQL Server already orders nulls that way).
   */
  order(value: RawBuilder<unknown>, direction: 'asc' | 'desc'): RawBuilder<unknown>;
  /**
   * A value as a list sorts it without regard to case (`sortSql`): text compared with its ASCII letters folded to lower
   * case, any other value (a number, a flag) as it is, so the value may be of any type (`json`: read from inside a JSON
   * column, whose type each row decides). SQLite: `value collate nocase`. Absent: a plain text column sorts by
   * `lower(value)` and a value inside JSON as it is (case and all).
   */
  caseless?(value: RawBuilder<unknown>, json: boolean): RawBuilder<unknown>;
  /** Two text values joined (`a || b`; SQL Server `a + b` or `concat`). */
  concat(a: RawBuilder<unknown>, b: RawBuilder<unknown>): RawBuilder<unknown>;
  /**
   * Write rows keyed by `key`: `nothing` keeps a row whose key exists, `update` replaces the `columns` of one that does
   * (SQLite and Postgres: `on conflict`; SQL Server: `merge`). Answers how many rows were inserted or updated.
   */
  upsert(db: Db, write: { readonly table: string; readonly key: string; readonly rows: readonly StoredRow[]; readonly conflict: 'nothing' | { readonly update: readonly string[] } }): Promise<bigint>;
  /** A generated integer key column: SQLite's `integer primary key`, Postgres' identity column. */
  generatedKey(column: ColumnDefinitionBuilder): ColumnDefinitionBuilder;
  /**
   * The value inside a JSON column at a path, as an index's expression (`JsonIndex`, made by `migrate`): the same value
   * `jsonValue` reads, written so the database's planner matches the two (SQLite: `json_extract("col", '$.path')` with
   * the path a constant in both). Only constants, never bound values (an index's definition can't hold one). Absent:
   * the driver makes no JSON indexes, and lists filter on those fields by reading every row.
   */
  jsonIndexValue?(column: string, path: string): RawBuilder<unknown>;
  /**
   * An index over the values of the JSON list of texts at a path in a column (a stored type's `many` ref,
   * `record-indexes.ts`): its access method and expression, written so the planner matches it with the list filters
   * (`listHas`; Postgres: `gin` over the list as `jsonb`). Only constants. Absent (SQLite): lists of ids get no index.
   */
  listIndex?(column: string, path: string): { readonly method: string; readonly value: RawBuilder<unknown> };
  /**
   * One column (or expression) of an index, as the database should order it so the store's `order` walks it (Postgres:
   * `nulls first`, since its indexes put nulls last by default). Absent: as it is (SQLite's indexes already order
   * nulls first).
   */
  indexColumn?(value: RawBuilder<unknown>): RawBuilder<unknown>;
  /**
   * The value inside a JSON column at a path as the hub data query reads a text field (`data/query/engine.ts`), when
   * that isn't `jsonIndexValue`'s SQL: the record indexes (`record-indexes.ts`) then index it too, so the data query's
   * filters and joins on declared refs and listed fields find their rows through it (Postgres: `(value::jsonb #>>
   * '{field}')`, the engine's text read). Only constants. Absent (SQLite): the data query reads `jsonIndexValue`'s SQL.
   */
  queryIndexValue?(column: string, path: readonly string[]): RawBuilder<unknown>;
  /**
   * A field inside a record's JSON value read as text, the way the hub data query reads it (`data/query/engine.ts`):
   * SQL text with its constants written in, on `column` given as SQL text (a qualified `"t"."value"`, as a query's
   * alias names it). It is the expression the record indexes are made on, so the data query's filters, ref joins and
   * groups on a declared ref or a listed field find their rows through them: SQLite's `json_extract(<column>, '$.field')`
   * (`jsonIndexValue`'s SQL), Postgres' `queryIndexValue`'s (NUL-safe, `collate "C"`). The engine casts it for a number,
   * bool, date or timestamp field. Absent: the engine writes its own read (Postgres: `((<column>)::jsonb #>> '{field}')`).
   */
  queryValueText?(column: string, path: readonly string[]): string;
  /**
   * The same field read as JSON (`queryValueText`'s column and path), for the data query's comparisons of a number or
   * bool field with a bound value and its reads of a JSON or list field: on Postgres `jsonIndexValue`'s expression (a
   * NUL-safe `jsonb`, JSON null as SQL null), which the record index on a listed field serves, since `jsonb` compares
   * numbers as numbers whatever other types share the field's name (a cast index would fail on their text); SQLite's
   * `json_extract` already reads numbers and bools natively. Absent: the engine writes its own.
   */
  queryValueJson?(column: string, path: readonly string[]): string;
}

/** One SQL statement a hub data query emitted (`@aeye/query`'s SQL in the driver's dialect), its values in placeholder order. */
export interface DataQueryStatement {
  readonly sql: string;
  readonly params: readonly Json[];
}

/** How long a hub data query may read, and how many rows it may keep. */
export interface DataQueryLimits {
  /** When it must stop, as `now` tells time (ms). */
  readonly deadline: number;
  readonly now: () => number;
  /** The most rows to read; the rest are never fetched. */
  readonly maxRows: number;
}

/**
 * The hub data query's way into the records (`data/query`): runs one statement `@aeye/query` emitted, read only, within
 * a time limit. The driver refuses a statement that would change anything (`not-a-read`) and stops one that runs past
 * its deadline (`timeout`). A read made inside `actingAs` runs as that person, so a database that keeps rows apart by
 * person (Postgres row-level security) applies its own rules too.
 *
 * SQLite: a statement the database marks read-only, its rows read one at a time against the deadline. Postgres (the
 * Enterprise store driver, which adds it): a `READ ONLY` transaction with `statement_timeout`, as the acting person.
 */
export interface DataQueryPort {
  /** The `@aeye/query` dialect its SQL is written in. */
  readonly dialect: 'sqlite' | 'postgres';
  read(statement: DataQueryStatement, limits: DataQueryLimits): Promise<{ readonly columns: string[]; readonly rows: Json[][] }>;
}

/** An open connection to a driver's database: what the store is built on. */
export interface StoreConnection {
  /** The whole store's scope: atomic work opens a transaction, exclusive work waits for the connection. */
  readonly root: Scope;
  /** The text index, in a scope (the store's or a transaction's). */
  text(scope: Scope): TextIndex;
  /** The vector index, in a scope. */
  vectors(scope: Scope): VectorIndex;
  /** The ayepi ports, in a scope: on a transaction's store they run as part of it. */
  ports(scope: Scope): AyepiPorts;
  /** Make the indexes' own tables (inside `migrate`'s transaction); the embedders whose vectors were dropped and remade. */
  migrateIndexes(scope: Scope): Promise<{ readonly embedders: readonly string[]; readonly rebuiltVectors: readonly string[] }>;
  /**
   * The scope `migrate` makes and changes tables in, when that isn't `root`'s connection (Postgres with row-level
   * security: the tables' owner, while the hub reads and writes as a role that owns nothing). Absent: `root`.
   */
  readonly migrationRoot?: Scope;
  /**
   * Checks once `migrate` has committed, on the hub's own connection (Postgres: that the hub's role is kept apart by
   * row-level security as set up). A rejection stops the hub's start. Absent: none.
   */
  afterMigrate?(): Promise<void>;
  /**
   * Bring the planner's statistics up to date after `migrate` (SQLite: `PRAGMA optimize`, which analyzes the tables
   * that never were or have grown much since, a bounded sample of each). Without them SQLite guesses every index alike,
   * and prefers walking the key to reading a small index of the few rows a filter wants. Absent for a database that
   * keeps its own (Postgres' autovacuum analyzes).
   */
  optimize?(): Promise<void>;
  /**
   * Copy the whole database to a new file, consistently, while it runs (SQLite: `VACUUM INTO`). Absent for a driver
   * whose database the hub can't copy itself (Postgres: the deployment's own backup does it, before an update).
   */
  backup?(file: string): Promise<void>;
  /** The database's size in bytes (SQLite: its page count times its page size; Postgres: its schema's tables). Absent: not known. */
  size?(): Promise<number>;
  /** SQL an update's installer may send (`update-sql.ts`), when the driver serves it. */
  readonly updateSql?: UpdateSql;
  /**
   * Hub data query reads over the `records` table (`DataQueryPort`). Absent on a driver that doesn't serve them yet:
   * the hub data query then says this store can't run queries (the Enterprise Postgres driver adds it, running as the
   * person so row-level security applies).
   */
  readonly dataQuery?: DataQueryPort;
  close(): Promise<void>;
}

/** A database driver for the hub's store. */
export interface StoreDriver {
  /** Its name, what `FNLOOM_STORE` names: `sqlite`, `postgres`. */
  readonly name: string;
  /** The capability that must be on to use it (`store.<name>`). */
  readonly capability: CapabilityName;
  readonly sql: StoreSql;
  /** Open a connection. Tables are made by the store's `migrate()`. */
  connect(options: StoreOptions): Promise<StoreConnection>;
}

/** The store drivers the hub knows, by name. */
export class StoreDrivers {
  readonly #drivers = new Map<string, StoreDriver>();

  constructor(drivers: readonly StoreDriver[] = []) {
    for (const driver of drivers) this.add(driver);
  }

  /** Add a driver; refused for a name already taken. */
  add(driver: StoreDriver): void {
    if (this.#drivers.has(driver.name)) throw new Error(`a store driver named ${driver.name} is already registered`);
    this.#drivers.set(driver.name, driver);
  }

  get(name: string): StoreDriver | undefined {
    return this.#drivers.get(name);
  }

  names(): readonly string[] {
    return [...this.#drivers.keys()];
  }
}

/** What the store is built from: a driver's SQL and an open connection. */
export interface DriverParts {
  readonly sql: StoreSql;
  readonly connection: StoreConnection;
}
