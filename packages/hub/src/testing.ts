/**
 * The hub's shared test doubles, used by every module's tests: a logger that keeps its records, a real store
 * (`SqliteStore` on `:memory:`, migrated, so tests see the same filter, order, cursor and transaction semantics as the
 * hub), a store decorator that fails a chosen write on purpose, and a bus that is the production `MemoryEventBus` and
 * also records what was published. Tests only.
 */
import { createLogger, type Logger, type LogRecord } from '@ayepi/log';
import type { LinkSession, Page, TableName } from '@fnloom/core';
import type { HubEventName, HubEvents } from './bus.ts';
import { MemoryEventBus } from './bus/memory.ts';
import type { AyepiPorts, ExtensionTable, HubStore, ListQueries, RecordQueries, HubTable, NumberPatch, ScalarPatch, StoreOptions, Table, TableQuery, TextIndex, Totals, TotalsQuery, VectorIndex, Where } from './store/index.ts';
import { SqliteStore } from './store/sqlite.ts';
import { DriverStore } from './store/driver-store.ts';
import { testDriver, testDriverBusy } from './store/fixtures.ts';

/** A logger at debug level that keeps every record it writes. */
export function memoryLog(): { log: Logger; records: LogRecord[] } {
  const records: LogRecord[] = [];
  const log = createLogger({ level: 'debug', transports: [{ name: 'memory', write: (record) => { records.push(record); } }] });
  return { log, records };
}

/** How long `settle` waits at most for a networked test database to answer what was set off. */
const SETTLE_STORE_LIMIT = 5_000;

/**
 * Let queued microtasks and timers run: one wait of `ms`, then a few turns of the event loop. On a test database over
 * the network (`registerTestDriver`'s `busy`), also wait until it has answered every statement and stayed quiet for a
 * few turns, so what SQLite finishes within those turns has finished there too.
 */
export async function settle(ms = 0): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
  for (let i = 0; i < 4; i++) { await new Promise((resolve) => setTimeout(resolve, 0)); }
  const busy = testDriverBusy();
  if (busy === undefined) return;
  const until = Date.now() + SETTLE_STORE_LIMIT;
  for (let quiet = 0; quiet < 4 && Date.now() < until;) {
    const working = busy();
    await new Promise((resolve) => setTimeout(resolve, working ? 1 : 0));
    quiet = working || busy() ? 0 : quiet + 1;
  }
}

/**
 * How big a load test (`*.load.test.ts`) makes its fixture: `full` in the `load` project (`npm run test:load`, which sets
 * `FNLOOM_LOAD_TESTS=1`), `smoke` in the `unit` project, which runs the same file small so the code path keeps its
 * coverage without the minutes a full fixture takes.
 */
export function loadSize(full: number, smoke: number): number {
  return process.env['FNLOOM_LOAD_TESTS'] === '1' ? full : smoke;
}

/**
 * A migrated store on the test driver (`store/fixtures.ts`: SQLite's `:memory:` unless `FNLOOM_TEST_STORE_DRIVER`
 * names another a driver package registered), with no embedder tables unless `dimensions` names some.
 */
export async function testStore(options: Partial<StoreOptions> = {}): Promise<SqliteStore> {
  const full: StoreOptions = { file: ':memory:', dimensions: {}, log: memoryLog().log, ...options };
  const driver = testDriver();
  const store = driver.name === 'sqlite' ? SqliteStore.open(full) : DriverStore.on(await driver.connect(full), driver.sql, full);
  await store.migrate();
  return store;
}

/** A table whose `update` fails once when its store says so. Everything else goes to the real table. */
class FaultyTable<Row, Key> implements Table<Row, Key> {
  readonly #table: Table<Row, Key>;
  readonly #fail: () => boolean;

  constructor(table: Table<Row, Key>, fail: () => boolean) {
    this.#table = table;
    this.#fail = fail;
  }

  get(key: Key): Promise<Row | undefined> { return this.#table.get(key); }
  find(query: TableQuery<Row>): Promise<Page<Row>> { return this.#table.find(query); }
  count(where?: Where<Row>): Promise<number> { return this.#table.count(where); }
  totals(query: TotalsQuery<Row>): Promise<Totals[]> { return this.#table.totals(query); }
  insert(row: Row): Promise<Row> { return this.#table.insert(row); }
  put(row: Row): Promise<Row> { return this.#table.put(row); }
  putAll(rows: readonly Row[]): Promise<void> { return this.#table.putAll(rows); }
  remove(key: Key): Promise<boolean> { return this.#table.remove(key); }
  removeWhere(where: Where<Row>, options?: { readonly limit?: number }): Promise<number> { return this.#table.removeWhere(where, options); }
  updateWhere(where: Where<Row>, set: ScalarPatch<Row>): Promise<number> { return this.#table.updateWhere(where, set); }
  incrementWhere(where: Where<Row>, by: NumberPatch<Row>): Promise<number> { return this.#table.incrementWhere(where, by); }

  update(key: Key, patch: Partial<Row>): Promise<Row> {
    return this.#fail() ? Promise.reject(new Error('The update failed (on purpose).')) : this.#table.update(key, patch);
  }
}

/**
 * A store that fails the next `update` of a chosen table, to test what a transaction puts back. Transactions run on
 * the real store and their store is wrapped the same way, so the failure is seen inside them too.
 */
export class FaultyStore implements HubStore {
  readonly #store: HubStore;
  readonly #failing: Set<TableName>;

  constructor(store: HubStore, failing: Set<TableName> = new Set()) {
    this.#store = store;
    this.#failing = failing;
  }

  /** Make the next update of `table` fail. */
  failNextUpdate(table: TableName): void {
    this.#failing.add(table);
  }

  get vectors(): VectorIndex { return this.#store.vectors; }
  get text(): TextIndex { return this.#store.text; }
  get recordQueries(): RecordQueries { return this.#store.recordQueries; }
  get lists(): ListQueries { return this.#store.lists; }
  get ports(): AyepiPorts { return this.#store.ports; }
  get meta(): HubStore['meta'] { return this.#store.meta; }

  table<K extends TableName>(name: K): HubTable<K> {
    return new FaultyTable(this.#store.table(name), () => this.#failing.delete(name));
  }

  extensionTable<Row, Key>(table: ExtensionTable<Row, Key>): Table<Row, Key> {
    return this.#store.extensionTable(table);
  }

  tx<T>(fn: (store: HubStore) => Promise<T>): Promise<T> {
    return this.#store.tx((inner) => fn(new FaultyStore(inner, this.#failing)));
  }

  migrate(): Promise<void> { return this.#store.migrate(); }
  close(): Promise<void> { return this.#store.close(); }
}

/** A table that counts the rows its reads return into its store's tally. Everything else goes to the real table. */
class CountingTable<Row, Key> implements Table<Row, Key> {
  readonly #table: Table<Row, Key>;
  readonly #read: (rows: number, query?: TableQuery<Row>) => void;

  constructor(table: Table<Row, Key>, read: (rows: number, query?: TableQuery<Row>) => void) {
    this.#table = table;
    this.#read = read;
  }

  async get(key: Key): Promise<Row | undefined> {
    const row = await this.#table.get(key);
    this.#read(row === undefined ? 0 : 1);
    return row;
  }

  async find(query: TableQuery<Row>): Promise<Page<Row>> {
    const page = await this.#table.find(query);
    this.#read(page.items.length, query);
    return page;
  }

  count(where?: Where<Row>): Promise<number> { return this.#table.count(where); }
  totals(query: TotalsQuery<Row>): Promise<Totals[]> { return this.#table.totals(query); }
  insert(row: Row): Promise<Row> { return this.#table.insert(row); }
  put(row: Row): Promise<Row> { return this.#table.put(row); }
  putAll(rows: readonly Row[]): Promise<void> { return this.#table.putAll(rows); }
  update(key: Key, patch: Partial<Row>): Promise<Row> { return this.#table.update(key, patch); }
  remove(key: Key): Promise<boolean> { return this.#table.remove(key); }
  removeWhere(where: Where<Row>, options?: { readonly limit?: number }): Promise<number> { return this.#table.removeWhere(where, options); }
  updateWhere(where: Where<Row>, set: ScalarPatch<Row>): Promise<number> { return this.#table.updateWhere(where, set); }
  incrementWhere(where: Where<Row>, by: NumberPatch<Row>): Promise<number> { return this.#table.incrementWhere(where, by); }
}

/** One table `find` a `ReadCountingStore` saw: its table, its limit, and the fields it left unread. */
export interface ReadFind {
  /** A hub table, or an extension's (by its name in the database). */
  readonly table: string;
  readonly limit: number;
  readonly unread: readonly string[];
}

/**
 * A store that counts the rows each table's reads bring into the hub (`get`, `find`, and the list queries'
 * `lists.find`), by table: a test that a read is done by the database (a sum, a filter, a page) and doesn't load
 * every row to do it in code. Counts and sums the database answers bring no rows.
 */
export class ReadCountingStore implements HubStore {
  readonly #store: HubStore;
  /** Rows read so far, by table. */
  readonly reads: Map<string, number>;
  /** Each table `find` asked, in order. */
  readonly finds: Array<ReadFind>;

  constructor(store: HubStore, reads: Map<string, number> = new Map(), finds: Array<ReadFind> = []) {
    this.#store = store;
    this.reads = reads;
    this.finds = finds;
  }

  /** Rows read from a table so far. */
  read(table: string): number {
    return this.reads.get(table) ?? 0;
  }

  /** Start counting again. */
  reset(): void {
    this.reads.clear();
    this.finds.length = 0;
  }

  #add(table: string, rows: number): void {
    this.reads.set(table, this.read(table) + rows);
  }

  get vectors(): VectorIndex { return this.#store.vectors; }
  get text(): TextIndex { return this.#store.text; }
  get recordQueries(): RecordQueries { return this.#store.recordQueries; }
  get lists(): ListQueries {
    const lists = this.#store.lists;
    return {
      find: async (query) => {
        const found = await lists.find(query);
        this.#add(query.table, found.items.length);
        this.finds.push({ table: query.table, limit: query.limit, unread: query.unread === undefined ? [] : Object.keys(query.unread) });
        return found;
      },
      // counted by the database: no rows come into the hub
      values: (query) => lists.values(query),
    };
  }
  get ports(): AyepiPorts { return this.#store.ports; }
  get meta(): HubStore['meta'] { return this.#store.meta; }

  table<K extends TableName>(name: K): HubTable<K> {
    return this.#counting(name, this.#store.table(name));
  }

  /** An extension's table, its reads counted under its name in the database (`x_<extension>_<table>`). */
  extensionTable<Row, Key>(table: ExtensionTable<Row, Key>): Table<Row, Key> {
    return this.#counting(table.name, this.#store.extensionTable(table));
  }

  #counting<Row, Key>(name: string, table: Table<Row, Key>): Table<Row, Key> {
    return new CountingTable(table, (rows, query) => {
      this.#add(name, rows);
      if (query !== undefined) this.finds.push({ table: name, limit: query.limit, unread: query.unread === undefined ? [] : Object.keys(query.unread) });
    });
  }

  tx<T>(fn: (store: HubStore) => Promise<T>): Promise<T> {
    return this.#store.tx((inner) => fn(new ReadCountingStore(inner, this.reads, this.finds)));
  }

  migrate(): Promise<void> { return this.#store.migrate(); }
  close(): Promise<void> { return this.#store.close(); }
}

/** Every event published so far, by name. */
type Published = { [E in HubEventName]?: Array<HubEvents[E]> };

/**
 * The production `MemoryEventBus` (listeners on a microtask, failures caught) that also records every publish. A
 * listener failure is kept in `errors` rather than logged.
 */
export class RecordingBus extends MemoryEventBus {
  readonly errors: ReadonlyArray<{ event: HubEventName; error: unknown }>;
  readonly #published: Published = {};

  constructor() {
    const errors: Array<{ event: HubEventName; error: unknown }> = [];
    super((event, error) => { errors.push({ event, error }); });
    this.errors = errors;
  }

  override publish<E extends HubEventName>(event: E, data: HubEvents[E]): void {
    // a view of the record keyed by E alone, so TypeScript pairs the event with its data on write
    const published: { [K in E]?: Array<HubEvents[K]> } = this.#published;
    const list: Array<HubEvents[E]> = published[event] ?? [];
    list.push(data);
    published[event] = list;
    super.publish(event, data);
  }

  /** The data of every published event of one name, in order. */
  of<E extends HubEventName>(event: E): ReadonlyArray<HubEvents[E]> {
    return this.#published[event] ?? [];
  }
}

/** A link handler's payload as the link server builds it, with the parts handlers read: the body and the asking system's session. */
export function linkPayload<D>(data: D, link: LinkSession) {
  return { data, link, signal: new AbortController().signal, req: new Request('http://hub/link'), emit: () => undefined, status: () => undefined, header: () => undefined, cookie: () => undefined };
}
