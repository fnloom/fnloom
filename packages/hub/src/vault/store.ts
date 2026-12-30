/**
 * The store the hub's modules write through, with the vault's guard in front of every write: a secret value the vault
 * holds is masked into its placeholder in every row of every table (a run's args, outcome and progress, a model call's
 * request and response, a chat message, a transcript, a notification, a refusal, a fn's examples…), in the text index
 * and in queued work, before it reaches the database. It is the backstop behind the checks each module makes itself,
 * so a value that slips past them still never rests in the database in plain text.
 *
 * Left alone: `secrets` (sealed already: its ciphertext is what keeps them) and `connections` (credential envelopes
 * the connection module seals itself). Reads are untouched.
 */
import type { TableName } from '@fnloom/core';
import type { AyepiPorts, HubPubSub, HubQueue, HubStore, HubTable, Table, TextIndex } from '../store/index.ts';
import type { VaultGuard } from './guard.ts';

/** Tables whose rows are never masked. */
const EXEMPT: ReadonlySet<TableName> = new Set<TableName>(['secrets', 'connections']);

/** A table that masks every row it writes. */
function guardedTable<Row, Key>(table: Table<Row, Key>, guard: VaultGuard, name: string): Table<Row, Key> {
  const mask = (row: Row): Row => guard.maskValue(row, `store:${name}`).value;
  return {
    get: (key) => table.get(key),
    find: (query) => table.find(query),
    count: (where) => table.count(where),
    totals: (query) => table.totals(query),
    insert: (row) => table.insert(mask(row)),
    put: (row) => table.put(mask(row)),
    putAll: (rows) => table.putAll(rows.map(mask)),
    update: (key, patch) => table.update(key, guard.maskValue(patch, `store:${name}`).value),
    remove: (key) => table.remove(key),
    removeWhere: (where, options) => table.removeWhere(where, options),
    // scalar columns only: a secret is never in one of them
    updateWhere: (where, set) => table.updateWhere(where, set),
    incrementWhere: (where, by) => table.incrementWhere(where, by),
  };
}

/** A queue that masks every body it takes. */
function guardedQueue(queue: HubQueue, guard: VaultGuard): HubQueue {
  return new Proxy(queue, {
    get(target, key, receiver) {
      if (key === 'push') return (body: string, opts?: Parameters<HubQueue['push']>[1]) => target.push(guard.maskText(body, 'store:queue'), opts);
      if (key === 'deadLetter') return (body: string, error: string) => target.deadLetter(guard.maskText(body, 'store:queue'), guard.maskText(error, 'store:queue'));
      const value: unknown = Reflect.get(target, key, receiver);
      const bound: unknown = typeof value === 'function' ? value.bind(target) : value;
      return bound;
    },
  });
}

/** The text index, masking what it indexes. */
function guardedText(text: TextIndex, guard: VaultGuard): TextIndex {
  return {
    upsert: (entries) => text.upsert(entries.map((entry) => ({ ...entry, text: guard.maskText(entry.text, 'store:text') }))),
    remove: (kind, keys) => text.remove(kind, keys),
    search: (query) => text.search(query),
  };
}

/** The ayepi ports with the guard in front of every job a queue takes (a job queue backend's as well as the store's). */
/** A pub/sub whose messages are masked before they are published (they may be written to the database). */
function guardedPubSub(pubsub: HubPubSub, guard: VaultGuard): HubPubSub {
  return {
    publish: (message) => pubsub.publish(guard.maskText(message, 'bus')),
    subscribe: (listener) => pubsub.subscribe(listener),
  };
}

export function guardedPorts(ports: AyepiPorts, guard: VaultGuard): AyepiPorts {
  const queues = new Map<string, HubQueue>();
  const queueOf = (name: string): HubQueue => {
    let queue = queues.get(name);
    if (queue === undefined) { queue = guardedQueue(ports.queue(name), guard); queues.set(name, queue); }
    return queue;
  };
  return {
    work: { ...ports.work, queue: guardedQueue(ports.work.queue, guard) },
    queue: queueOf,
    rate: ports.rate,
    // live events written for other processes on the same database: a vault value in one is masked before it is stored
    ...(ports.bus === undefined ? {} : { bus: guardedPubSub(ports.bus, guard) }),
    ...(ports.shareProcesses === undefined ? {} : { shareProcesses: ports.shareProcesses }),
  };
}

/** The store with the guard in front of every write (and of every transaction's). */
export function guardedStore(store: HubStore, guard: VaultGuard): HubStore {
  const tables = new Map<TableName, unknown>();
  const text = guardedText(store.text, guard);
  const ports = guardedPorts(store.ports, guard);
  const guarded: HubStore = {
    table<K extends TableName>(name: K): HubTable<K> {
      if (EXEMPT.has(name)) return store.table(name);
      const known = tables.get(name);
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- kept per name: the entry for `name` is a HubTable<K>
      if (known !== undefined) return known as HubTable<K>;
      const made = guardedTable(store.table(name), guard, name);
      tables.set(name, made);
      return made;
    },
    // an extension's own table is masked like the hub's (its rows are as likely to hold what a run wrote)
    extensionTable: (table) => guardedTable(store.extensionTable(table), guard, table.name),
    tx: (fn) => store.tx((inner) => fn(guardedStore(inner, guard))),
    get vectors() { return store.vectors; },
    text,
    get recordQueries() { return store.recordQueries; },
    get lists() { return store.lists; },
    ports,
    // bookkeeping and backups hold no secrets a run wrote
    meta: store.meta,
    ...(store.backup === undefined ? {} : { backup: (file: string) => store.backup?.(file) ?? Promise.resolve(false) }),
    ...(store.size === undefined ? {} : { size: () => store.size?.() ?? Promise.resolve(undefined) }),
    // what the driver serves beyond the tables, passed through as the store has it: an update installer's SQL (its own,
    // never a run's output) and the hub data query (reads only). Every optional member of `HubStore` has to be named
    // here: one left out is silently absent on the real hub, whose store is always this one
    get updateSql() { return store.updateSql; },
    get dataQuery() { return store.dataQuery; },
    // the driver's SQL, which the hub data query reads fields with
    get sql() { return store.sql; },
    migrate: () => store.migrate(),
    // the indexes stored types ask for hold no values
    ...(store.recordIndexes === undefined ? {} : { recordIndexes: (wanted: Parameters<NonNullable<HubStore['recordIndexes']>>[0]) => store.recordIndexes?.(wanted) ?? Promise.resolve({ created: [], dropped: [] }) }),
    close: () => store.close(),
  };
  return guarded;
}
