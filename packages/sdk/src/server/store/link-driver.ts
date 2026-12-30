/**
 * A store on the hub, as Kysely sees it: SQLite's compiler, adapter and introspector, and a driver whose every
 * statement travels over the system's link as compiled SQL and parameters (`storeRun`), run by the hub on this
 * instance's own file and nothing else.
 *
 * A transaction is a lease on that file (`storeBegin`): while it is open the hub keeps every other statement of the
 * store waiting, each statement of the transaction carries the lease and renews it, and `storeCommit` or
 * `storeRollback` ends it. A transaction that goes quiet longer than the lease (30 s by default) is rolled back by
 * the hub, and its next statement is refused.
 *
 * Rows come a page at a time (`page`): a read whose rows don't fit in one answer gets the first page and a token
 * (`more`), and the rest come with `storeMore` (`streamQuery` hands Kysely each page as it comes; `executeQuery` gathers
 * them). The hub caps one read (`STORE_READ_ROWS`, `STORE_READ_BYTES`) and refuses more (`STORE_TOO_MANY_ROWS`).
 */
import {
  SqliteAdapter, SqliteIntrospector, SqliteQueryCompiler,
  type CompiledQuery, type DatabaseConnection, type DatabaseIntrospector, type Dialect, type DialectAdapter, type Driver, type Kysely, type QueryCompiler, type QueryResult,
} from 'kysely';
import { cellValue, storeCell, type StoreLeaseId, type StoreResult } from '@fnloom/core';
import type { HubAccess } from '../link.ts';

/** A row as the hub sent it, decoded: bytes back to a `Uint8Array`. */
function decodeRow(row: StoreResult['rows'][number]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [column, cell] of Object.entries(row)) { out[column] = cellValue(cell); }
  return out;
}

/** One connection to a store on the hub: plain statements, or a transaction's under its lease. */
class LinkConnection implements DatabaseConnection {
  readonly #hub: HubAccess;
  readonly #signal: AbortSignal;
  #lease: StoreLeaseId | undefined;

  constructor(hub: HubAccess, signal: AbortSignal) {
    this.#hub = hub;
    this.#signal = signal;
  }

  async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
    let first: QueryResult<R> | undefined;
    const rows: R[] = [];
    for await (const page of this.streamQuery<R>(compiled)) {
      first ??= page;
      rows.push(...page.rows);
    }
    return { ...first, rows };
  }

  /** The statement's answers: its first page, then each page `more` leaves, until none is left. */
  async *streamQuery<R>(compiled: CompiledQuery): AsyncIterableIterator<QueryResult<R>> {
    const hub = await this.#hub.ready(this.#signal);
    let result = await hub.call('storeRun', {
      sql: compiled.sql,
      params: compiled.parameters.map(storeCell),
      page: true,
      ...(this.#lease === undefined ? {} : { lease: this.#lease }),
    }, { signal: this.#signal });
    for (;;) {
      yield {
        // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Kysely types a driver's rows by the query it compiled, as its own SQLite driver does
        rows: result.rows.map(decodeRow) as R[],
        ...(result.changes === undefined ? {} : { numAffectedRows: BigInt(result.changes) }),
        ...(result.insertId === undefined ? {} : { insertId: BigInt(result.insertId) }),
      };
      if (result.more === undefined) return;
      result = await (await this.#hub.ready(this.#signal)).call('storeMore', { token: result.more }, { signal: this.#signal });
    }
  }

  async begin(): Promise<void> {
    if (this.#lease !== undefined) { throw new Error('A transaction is already open on this connection.'); }
    const hub = await this.#hub.ready(this.#signal);
    this.#lease = (await hub.call('storeBegin', {}, { signal: this.#signal })).lease;
  }

  async end(how: 'storeCommit' | 'storeRollback'): Promise<void> {
    const lease = this.#lease;
    if (lease === undefined) { throw new Error('No transaction is open on this connection.'); }
    this.#lease = undefined;
    const hub = await this.#hub.ready(this.#signal);
    await hub.call(how, { lease }, { signal: this.#signal });
  }
}

/** The connection Kysely hands back to the driver, checked to be one of the link's. */
function linkConnection(connection: DatabaseConnection): LinkConnection {
  if (!(connection instanceof LinkConnection)) { throw new Error('The store on the hub was given a connection that is not its own.'); }
  return connection;
}

/** Kysely's driver for a store on the hub: a connection per use; the hub keeps them in order. */
class LinkDriver implements Driver {
  readonly #hub: HubAccess;
  readonly #signal: AbortSignal;

  constructor(hub: HubAccess, signal: AbortSignal) {
    this.#hub = hub;
    this.#signal = signal;
  }

  async init(): Promise<void> {
    // the hub opened the store before the system got here (`storeOpen`)
  }

  acquireConnection(): Promise<DatabaseConnection> {
    return Promise.resolve(new LinkConnection(this.#hub, this.#signal));
  }

  beginTransaction(connection: DatabaseConnection): Promise<void> {
    return linkConnection(connection).begin();
  }

  commitTransaction(connection: DatabaseConnection): Promise<void> {
    return linkConnection(connection).end('storeCommit');
  }

  rollbackTransaction(connection: DatabaseConnection): Promise<void> {
    return linkConnection(connection).end('storeRollback');
  }

  async releaseConnection(): Promise<void> {
    // nothing is held between statements
  }

  async destroy(): Promise<void> {
    // the hub closes the store when the system disconnects
  }
}

/** Kysely's dialect for a store on the hub: SQLite's SQL, the link's driver. */
export class LinkDialect implements Dialect {
  readonly #hub: HubAccess;
  readonly #signal: AbortSignal;

  constructor(hub: HubAccess, signal: AbortSignal) {
    this.#hub = hub;
    this.#signal = signal;
  }

  createAdapter(): DialectAdapter {
    return new SqliteAdapter();
  }

  createDriver(): Driver {
    return new LinkDriver(this.#hub, this.#signal);
  }

  createQueryCompiler(): QueryCompiler {
    return new SqliteQueryCompiler();
  }

  createIntrospector(db: Kysely<unknown>): DatabaseIntrospector {
    return new SqliteIntrospector(db);
  }
}
