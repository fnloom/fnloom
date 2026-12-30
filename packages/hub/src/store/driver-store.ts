/**
 * The hub's store on any `StoreDriver` (`driver.ts`): the tables (`table.ts`), list and record queries (`lists.ts`,
 * `records.ts`) and migrations (`migrate.ts`) are Kysely over the driver's connection, with the dialect's own SQL from
 * `StoreSql`; the text and vector indexes and the ayepi ports are the driver's. `storeOn` is the `StoreFactory` of a
 * driver; call `migrate()` once on start before using the store. The extensions' own tables (`extension-tables.ts`,
 * given in `StoreOptions.tables`) are migrated with the hub's and read through the same `DriverTable`.
 */
import { type KeyOf, type Page, type RowOf, type TableName } from '@fnloom/core';
import { type Logger, logger as defaultLogger } from '@ayepi/log';
import { RowCodec } from './codec.ts';
import { derivedOf } from './derived.ts';
import type { Scope } from './db.ts';
import type { DataQueryPort, StoreConnection, StoreDriver, StoreSql } from './driver.ts';
import { type StoreTuning, storeEnv } from './env.ts';
import { StoreError } from './errors.ts';
import { HybridSearch } from './hybrid.ts';
import type { AyepiPorts, HubStore, StoreFactory, StoreOptions, HubTable, NumberPatch, ScalarPatch, Table, TableQuery, TextIndex, Totals, TotalsQuery, VectorIndex, Where } from './index.ts';
import { EXTENSION_TABLE_PREFIX, type ExtensionTable, type ExtensionTableInfo } from './extension-tables.ts';
import { type TableChange, ensureMeta, isChange, migrateTable } from './migrate.ts';
import { syncRecordIndexes, type RecordIndex, type RecordIndexChange } from './record-indexes.ts';
import { TABLE_DEFS, TABLE_NAMES, tableIndexes, tableJsonIndexes, tableLayout } from './schema.ts';
import { DriverTable } from './table.ts';
import { bumpAccessGeneration, rebuildGroupTree, syncGroupTree } from './context-tree.ts';
import { syncGroupsOff, syncItemsOff } from './group-off.ts';
import { SqlRecordQueries, type RecordQueries } from './records.ts';
import { SqlListQueries, type ListQueries } from './lists.ts';
import { createAuxTable } from './auxTables.ts';
import { BUDGETS_GENERATION, type HubMetaPort } from './hub-meta.ts';
import { randomUUID } from 'node:crypto';
import type { UpdateSql } from './update-sql.ts';

/** The `_hub` rows on a driver's connection: reads never make the table (a missing one reads as empty); the first write does. */
class DriverHubMeta implements HubMetaPort {
  readonly #scope: Scope;
  readonly #sql: StoreSql;
  #ready: Promise<void> | undefined;

  constructor(scope: Scope, sql: StoreSql) {
    this.#scope = scope;
    this.#sql = sql;
  }

  /** Whether the table exists, without making it: a start that is refused (data too new) changes nothing. */
  async #exists(): Promise<boolean> {
    if (this.#ready !== undefined) return true;
    return (await this.#sql.columns(this.#scope.db, '_hub')).size > 0;
  }

  #ensure(): Promise<void> {
    this.#ready ??= createAuxTable(this.#scope.db, '_hub', this.#sql).catch((error: unknown) => { this.#ready = undefined; throw error; });
    return this.#ready;
  }

  async get(key: string): Promise<string | undefined> {
    if (!await this.#exists()) return undefined;
    const row = await this.#scope.db.selectFrom('_hub').select('value').where('key', '=', key).executeTakeFirst();
    return row?.value;
  }

  async set(key: string, value: string): Promise<void> {
    await this.#ensure();
    await this.#sql.upsert(this.#scope.db, { table: '_hub', key: 'key', rows: [{ key, value }], conflict: { update: ['value'] } });
  }

  async list(prefix: string): Promise<ReadonlyArray<{ key: string; value: string }>> {
    if (!await this.#exists()) return [];
    // a range on the key, not `like` (a prefix may hold `_` or `%`)
    const rows = await this.#scope.db.selectFrom('_hub').select(['key', 'value']).where('key', '>=', prefix).where('key', '<', `${prefix}￿`).orderBy('key').execute();
    return rows.filter((row) => row.key.startsWith(prefix));
  }
}

/** What every scope of one store shares. */
interface Shared {
  readonly connection: StoreConnection;
  readonly sql: StoreSql;
  readonly tuning: StoreTuning;
  readonly log: Logger;
  /** The extensions' own tables, by their name in the database. */
  readonly tables: ReadonlyMap<string, ExtensionTableInfo>;
}

/** The extensions' tables by name, each once (two declarations of one name are refused). */
function declaredTables(tables: readonly ExtensionTableInfo[]): ReadonlyMap<string, ExtensionTableInfo> {
  const byName = new Map<string, ExtensionTableInfo>();
  for (const table of tables) {
    if (!table.name.startsWith(EXTENSION_TABLE_PREFIX)) throw new StoreError('migration', `an extension table's name starts with ${EXTENSION_TABLE_PREFIX}, not ${table.name}`);
    if (byName.has(table.name)) throw new StoreError('migration', `the extension table ${table.name} is declared twice`);
    byName.set(table.name, table);
  }
  return byName;
}

/** The codec of a table, typed by its row schema. */
function codecOf<K extends TableName>(name: K): RowCodec<RowOf<K>, KeyOf<K>> {
  return new RowCodec(name, TABLE_DEFS[name], tableLayout(name), derivedOf(name));
}

/**
 * What a write of a table keeps up to date in other tables, in the write's transaction: given the stored keys written
 * or removed, or `all` when a bulk removal doesn't say which.
 */
type WriteHook = (store: HubStore, keys: readonly string[] | 'all') => Promise<unknown>;

/**
 * The tables whose writes keep others up to date: a group's tree and grants (`context-tree.ts`), the items of groups
 * turned off (`group-off.ts`), and the generations kept reads follow.
 */
const WRITE_HOOKS: { readonly [K in TableName]?: WriteHook } = {
  contextGroups: async (store, keys) => {
    await (keys === 'all' ? rebuildGroupTree(store) : syncGroupTree(store, keys));
    await syncGroupsOff(store, keys);
  },
  context: (store, keys) => syncItemsOff(store, keys),
  // who sees what may have changed: a person's kept scope is read again (`AccessService.scope`)
  memberships: (store) => bumpAccessGeneration(store),
  access: (store) => bumpAccessGeneration(store),
  // the ledger's kept budgets are read again (`execution/ledger.ts`)
  budgets: async (store) => { await store.meta?.set(BUDGETS_GENERATION, randomUUID()); },
};

/** A table whose writes run a hook in the same transaction; reads go straight to the table. */
class HookedTable<Row, Key> implements Table<Row, Key> {
  readonly #scope: Scope;
  readonly #codec: RowCodec<Row, Key>;
  readonly #sql: StoreSql;
  readonly #hook: (scope: Scope, keys: readonly string[] | 'all') => Promise<unknown>;
  readonly #table: DriverTable<Row, Key>;

  constructor(scope: Scope, codec: RowCodec<Row, Key>, dialect: StoreSql, hook: (scope: Scope, keys: readonly string[] | 'all') => Promise<unknown>) {
    this.#scope = scope;
    this.#codec = codec;
    this.#sql = dialect;
    this.#hook = hook;
    this.#table = new DriverTable(scope, codec, dialect);
  }

  get(key: Key): Promise<Row | undefined> { return this.#table.get(key); }
  find(query: TableQuery<Row>): Promise<Page<Row>> { return this.#table.find(query); }
  count(where?: Where<Row>): Promise<number> { return this.#table.count(where); }
  totals(query: TotalsQuery<Row>): Promise<Totals[]> { return this.#table.totals(query); }

  #write<T>(keys: readonly string[] | 'all', write: (table: DriverTable<Row, Key>) => Promise<T>): Promise<T> {
    return this.#scope.atomic(async (scope) => {
      const result = await write(new DriverTable(scope, this.#codec, this.#sql));
      await this.#hook(scope, keys);
      return result;
    });
  }

  insert(row: Row): Promise<Row> { return this.#write([this.#codec.encode(row).key], (t) => t.insert(row)); }
  put(row: Row): Promise<Row> { return this.#write([this.#codec.encode(row).key], (t) => t.put(row)); }
  putAll(rows: readonly Row[]): Promise<void> { return this.#write(rows.map((row) => this.#codec.encode(row).key), (t) => t.putAll(rows)); }
  update(key: Key, patch: Partial<Row>): Promise<Row> { return this.#write([this.#codec.storedKey(key)], (t) => t.update(key, patch)); }
  remove(key: Key): Promise<boolean> { return this.#write([this.#codec.storedKey(key)], (t) => t.remove(key)); }
  removeWhere(where: Where<Row>, options?: { readonly limit?: number }): Promise<number> { return this.#write('all', (t) => t.removeWhere(where, options)); }
  updateWhere(where: Where<Row>, set: ScalarPatch<Row>): Promise<number> { return this.#write('all', (t) => t.updateWhere(where, set)); }
  incrementWhere(where: Where<Row>, by: NumberPatch<Row>): Promise<number> { return this.#write('all', (t) => t.incrementWhere(where, by)); }
}

/** The hub's store on a driver's connection, in a scope: the whole store, or one transaction (see `tx`). */
export class DriverStore implements HubStore {
  readonly vectors: VectorIndex;
  readonly text: TextIndex;
  readonly recordQueries: RecordQueries;
  readonly lists: ListQueries;
  readonly ports: AyepiPorts;
  readonly meta: HubMetaPort;
  /** Hybrid (vector + text) search over this store's indexes. */
  readonly search: HybridSearch;
  readonly #shared: Shared;
  readonly #scope: Scope;

  private constructor(shared: Shared, scope: Scope) {
    this.#shared = shared;
    this.#scope = scope;
    this.vectors = shared.connection.vectors(scope);
    this.text = shared.connection.text(scope);
    this.recordQueries = new SqlRecordQueries(scope, shared.sql);
    this.lists = new SqlListQueries(scope, shared.sql);
    this.ports = shared.connection.ports(scope);
    this.meta = new DriverHubMeta(scope, shared.sql);
    this.search = new HybridSearch(this, shared.tuning);
  }

  /** The store on an open connection. Tables are made by `migrate()`. */
  static on(connection: StoreConnection, sql: StoreSql, options: Pick<StoreOptions, 'log' | 'tuning' | 'tables'> = {}): DriverStore {
    const tuning: StoreTuning = { ...storeEnv.parse(), ...options.tuning };
    return new DriverStore({ connection, sql, tuning, log: options.log ?? defaultLogger, tables: declaredTables(options.tables ?? []) }, connection.root);
  }

  /** Whether this is a transaction's store. */
  get inTransaction(): boolean {
    return this.#scope.inTransaction;
  }

  table<K extends TableName>(name: K): HubTable<K> {
    const hook = WRITE_HOOKS[name];
    if (hook === undefined) return new DriverTable(this.#scope, codecOf(name), this.#shared.sql);
    return new HookedTable(this.#scope, codecOf(name), this.#shared.sql, (scope, keys) => hook(new DriverStore(this.#shared, scope), keys));
  }

  extensionTable<Row, Key>(table: ExtensionTable<Row, Key>): Table<Row, Key> {
    if (this.#shared.tables.get(table.name) === undefined) {
      throw new StoreError('bad-query', `the extension table ${table.name} isn't declared: list it in ${table.extension}'s \`tables\` so the store makes it`);
    }
    return new DriverTable(this.#scope, new RowCodec(table.name, table.def, table.layout), this.#shared.sql);
  }

  async tx<T>(fn: (store: HubStore) => Promise<T>): Promise<T> {
    return this.#scope.atomic((scope) => fn(new DriverStore(this.#shared, scope)));
  }

  async migrate(): Promise<void> {
    const { log, sql, connection, tables } = this.#shared;
    // the tables' owner when the driver has one apart from the hub's own connection (a transaction's store migrates in it)
    const root = this.#scope.inTransaction ? this.#scope : connection.migrationRoot ?? this.#scope;
    const { changes, indexes } = await root.atomic(async (scope) => {
      await ensureMeta(scope.db, sql);
      const changes: TableChange[] = [];
      for (const name of TABLE_NAMES) {
        changes.push(await migrateTable(scope.db, { name, layout: tableLayout(name), indexes: tableIndexes(name), jsonIndexes: tableJsonIndexes(name) }, sql));
      }
      for (const table of tables.values()) {
        changes.push(await migrateTable(scope.db, { name: table.name, layout: table.layout, indexes: table.indexes, jsonIndexes: table.jsonIndexes, byKey: true }, sql));
      }
      return { changes: changes.filter(isChange), indexes: await connection.migrateIndexes(scope) };
    });
    await connection.optimize?.();
    await connection.afterMigrate?.();
    for (const change of changes) {
      log.info('store.table.migrated', {
        table: change.table, created: change.created, rebuilt: change.rebuilt, added: change.added, retired: change.retired,
        indexesCreated: change.indexesCreated, indexesDropped: change.indexesDropped,
      });
    }
    log.info('store.migrated', { tables: TABLE_NAMES.length, extensionTables: tables.size, changed: changes.length, embedders: indexes.embedders, rebuiltVectors: indexes.rebuiltVectors });
  }

  async recordIndexes(wanted: readonly RecordIndex[]): Promise<RecordIndexChange> {
    const { log, sql, connection } = this.#shared;
    // made by the tables' owner, as `migrate` makes the tables' own indexes
    const root = this.#scope.inTransaction ? this.#scope : connection.migrationRoot ?? this.#scope;
    const change = await root.atomic((scope) => syncRecordIndexes(scope.db, sql, wanted));
    if (change.created.length > 0 || change.dropped.length > 0) log.info('store.record-indexes', { created: change.created, dropped: change.dropped });
    return change;
  }

  /** Copy the whole database to a file while it runs, when the driver can (SQLite's `VACUUM INTO`); false when it can't. */
  get dataQuery(): DataQueryPort | undefined {
    return this.#shared.connection.dataQuery;
  }

  get sql(): StoreSql {
    return this.#shared.sql;
  }

  get updateSql(): UpdateSql | undefined {
    return this.#shared.connection.updateSql;
  }

  async backup(file: string): Promise<boolean> {
    const { connection } = this.#shared;
    if (connection.backup === undefined) return false;
    await connection.backup(file);
    return true;
  }

  async size(): Promise<number | undefined> {
    return this.#shared.connection.size?.();
  }

  async close(): Promise<void> {
    if (this.#scope.inTransaction) throw new StoreError('in-transaction', "a transaction's store can't close the store");
    await this.#shared.connection.close();
  }
}

/** The `StoreFactory` of a driver: connect, then the store on the connection. */
export function storeOn(driver: StoreDriver): StoreFactory {
  return async (options) => DriverStore.on(await driver.connect(options), driver.sql, options);
}
