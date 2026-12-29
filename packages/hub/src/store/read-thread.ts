/**
 * Reads off the hub's event loop (SQLite): a thread of its own holding a read-only connection on a database file
 * (sqlite-vec loaded), where the hub runs the reads that can take long: vector searches (`SqliteVectorIndex`), hub data
 * queries (`dataQuery`) and the plain reads of a store kept on the hub for a system (`stores/host.ts`). WAL lets it
 * read beside the file's writer, so a search over 100,000 vectors (about 136 ms of work) or a data query that sorts a
 * million records no longer holds every chat and page meanwhile. It sees what has been committed, so a read inside an
 * open transaction stays on the writer's own connection.
 *
 * - `all` answers every row (vector searches: their own `limit` bounds them).
 * - `read` answers at most `maxRows` rows and about `maxBytes` (`more` says rows were left unread), refuses a
 *   statement SQLite doesn't mark read-only (`not-a-read`), and can answer each row as an array of cells (`raw`).
 * - The thread keeps its last 200 prepared statements, so a read repeated by a system isn't parsed each time.
 *
 * A read that runs past its timeout is refused at once (`timeout`), so its asker and the hub's loop never wait past it,
 * and its thread is ended (a new one takes the next read). better-sqlite3 has no `sqlite3_interrupt`, so a thread in the
 * middle of one step (a sort or a count before its first row) only ends once that step returns: between rows it ends
 * at once. Closing waits a few seconds for such a thread to let its file go. A thread that can't start
 * (no file, a native module that won't load in a thread) turns itself off (`working()` is false), and reads run on the
 * hub's connection as before.
 */
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import type { Logger } from '@ayepi/log';

/** A query, compiled: its SQL and its parameters (`CompiledQuery`). */
export interface CompiledRead {
  readonly sql: string;
  readonly parameters: readonly unknown[];
}

/** A bounded read: at most `maxRows` rows (and about `maxBytes`), refused unless it only reads. */
export interface BoundedRead extends CompiledRead {
  readonly maxRows: number;
  /** About how many bytes of cells to read at most (strings and bytes by length, other cells 8). Default no limit. */
  readonly maxBytes?: number;
  /** Each row as an array of cells in column order, rather than an object by column name. */
  readonly raw?: boolean;
  /** How long this read may run before the thread is ended (ms); default the thread's `timeout`. */
  readonly timeout?: number;
}

/** What a bounded read found. */
export interface BoundedRows<Row> {
  readonly columns: string[];
  readonly rows: Row[];
  /** Rows were left unread: `maxRows` or `maxBytes` was reached. */
  readonly more: boolean;
}

/** Why the thread refused a read: it ran too long, it would write, SQLite failed it, or the thread is off. */
export type ReadThreadErrorCode = 'timeout' | 'not-a-read' | 'failed' | 'off';

/** A read the thread refused. */
export class ReadThreadError extends Error {
  override readonly name = 'ReadThreadError';
  readonly code: ReadThreadErrorCode;
  constructor(code: ReadThreadErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** About how many bytes a cell takes: strings and bytes by length, anything else 8. Same as the thread's own count. */
export function cellBytes(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (value instanceof Uint8Array) return value.byteLength;
  return 8;
}

/** The thread's code: plain CommonJS, so it runs the same from source, from the bundle and in tests. */
const THREAD = `
const { parentPort, workerData } = require('node:worker_threads');
const Database = require(workerData.sqlite);
const vec = require(workerData.vec);
const db = new Database(workerData.file, { readonly: true, fileMustExist: true });
vec.load(db);
db.pragma('busy_timeout = ' + workerData.busy);
const statements = new Map();
const prepared = (sql) => {
  let statement = statements.get(sql);
  if (statement === undefined) {
    statement = db.prepare(sql);
    if (statements.size >= 200) statements.delete(statements.keys().next().value);
  } else {
    statements.delete(sql);
  }
  statements.set(sql, statement);
  return statement;
};
const bytes = (value) => typeof value === 'string' ? value.length : value instanceof Uint8Array ? value.byteLength : 8;
parentPort.on('message', ({ id, op, sql, params, maxRows, maxBytes, raw }) => {
  try {
    const statement = prepared(sql);
    if (op === 'all') {
      statement.raw(false);
      parentPort.postMessage({ id, rows: statement.all(...params) });
      return;
    }
    if (!statement.reader || !statement.readonly) {
      parentPort.postMessage({ id, code: 'not-a-read', error: 'this statement would change data: only reads run here' });
      return;
    }
    statement.raw(raw === true);
    const columns = statement.columns().map((column) => column.name);
    const rows = [];
    let size = 0;
    let more = false;
    for (const row of statement.iterate(...params)) {
      if (rows.length >= maxRows || (maxBytes !== undefined && size >= maxBytes)) { more = true; break; }
      rows.push(row);
      for (const cell of Array.isArray(row) ? row : Object.values(row)) size += bytes(cell);
    }
    parentPort.postMessage({ id, columns, rows, more });
  } catch (error) {
    parentPort.postMessage({ id, code: 'failed', error: error instanceof Error ? error.message : String(error) });
  }
});
parentPort.postMessage({ ready: true });
`;

const resolve = createRequire(import.meta.url).resolve;

/** How long closing waits for a thread ended mid-step to let its file go (ms). */
const CLOSE_WAIT = 5_000;

/** What the thread needs. */
export interface ReadThreadOptions {
  /** The database file. */
  readonly file: string;
  readonly log: Pick<Logger, 'warn'>;
  /** How long one read may run before the thread is ended (ms, default 10 s); `read` may say otherwise. */
  readonly timeout?: number;
  /** How long the thread's connection waits for a lock. */
  readonly busy?: number;
  /** What its log lines are named after (`store.vectors.thread`, `store.reads.thread`). */
  readonly name?: string;
}

/** A message from the thread. */
interface ThreadMessage {
  readonly id?: number;
  readonly rows?: unknown[];
  readonly columns?: string[];
  readonly more?: boolean;
  readonly error?: string;
  readonly code?: ReadThreadErrorCode;
  readonly ready?: boolean;
}

/** Runs reads on a thread of their own. */
export class ReadThread {
  readonly #o: ReadThreadOptions;
  #thread: Worker | undefined;
  #broken = false;
  #next = 0;
  /** Threads being ended (a read ran too long): closing waits for them, so their files are let go. */
  readonly #ending = new Set<Promise<number>>();
  readonly #pending = new Map<number, { readonly resolve: (message: ThreadMessage) => void; readonly reject: (error: Error) => void; readonly timer: ReturnType<typeof setTimeout> }>();

  constructor(options: ReadThreadOptions) {
    this.#o = options;
  }

  /** Whether reads go to the thread (false once it couldn't start). */
  working(): boolean {
    return !this.#broken;
  }

  /** Run a read on the thread; every row it gives, as objects by column name. */
  async all(query: CompiledRead): Promise<unknown[]> {
    const message = await this.#send({ op: 'all', sql: query.sql, params: query.parameters }, this.#o.timeout ?? 10_000);
    return message.rows ?? [];
  }

  /** A bounded read on the thread: at most `maxRows` rows, refused (`not-a-read`) unless SQLite says it only reads. */
  async read<Row = unknown>(query: BoundedRead): Promise<BoundedRows<Row>> {
    const message = await this.#send({
      op: 'read', sql: query.sql, params: query.parameters, maxRows: query.maxRows, raw: query.raw === true, ...(query.maxBytes === undefined ? {} : { maxBytes: query.maxBytes }),
    }, query.timeout ?? this.#o.timeout ?? 10_000);
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- rows are what the statement's columns hold: the caller says their shape (objects, or arrays when raw)
    return { columns: message.columns ?? [], rows: (message.rows ?? []) as Row[], more: message.more === true };
  }

  async close(): Promise<void> {
    await this.#end(new ReadThreadError('off', 'the store closed'));
    // a thread ended mid-step lets its file go once the step returns: wait a little for it, never forever
    if (this.#ending.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = await Promise.race([Promise.all(this.#ending).then(() => true), new Promise<false>((resolve) => { timer = setTimeout(() => { resolve(false); }, CLOSE_WAIT); })]);
    clearTimeout(timer);
    if (!waited) this.#o.log.warn(`${this.#o.name ?? 'store.reads.thread'}.still-ending`, { ms: CLOSE_WAIT });
  }

  #send(body: Record<string, unknown>, timeout: number): Promise<ThreadMessage> {
    if (this.#broken) return Promise.reject(new ReadThreadError('off', 'the read thread is off'));
    const thread = this.#started();
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        this.#o.log.warn(`${this.#o.name ?? 'store.reads.thread'}.timeout`, { ms: timeout });
        // the thread is stuck in the read: end it; the next read starts another
        const error = new ReadThreadError('timeout', `the read ran past ${String(timeout)} ms and was stopped`);
        void this.#end(error);
        reject(error);
      }, Math.max(0, timeout));
      this.#pending.set(id, { resolve, reject, timer });
      thread.postMessage({ id, ...body });
    });
  }

  #started(): Worker {
    if (this.#thread !== undefined) return this.#thread;
    const thread = new Worker(THREAD, {
      eval: true,
      workerData: { file: this.#o.file, sqlite: resolve('better-sqlite3'), vec: resolve('sqlite-vec'), busy: this.#o.busy ?? 5_000 },
    });
    thread.unref();
    thread.on('message', (message: ThreadMessage) => {
      if (message.id === undefined) return;
      const pending = this.#pending.get(message.id);
      if (pending === undefined) return;
      this.#pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error !== undefined) pending.reject(new ReadThreadError(message.code ?? 'failed', message.error));
      else pending.resolve(message);
    });
    thread.on('error', (error) => {
      this.#o.log.warn(`${this.#o.name ?? 'store.reads.thread'}.failed`, { error: error.message });
      this.#broken = true;
      void this.#end(new ReadThreadError('off', error.message));
    });
    this.#thread = thread;
    return thread;
  }

  async #end(error: Error): Promise<void> {
    const thread = this.#thread;
    this.#thread = undefined;
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.#pending.delete(id);
    }
    if (thread === undefined) return;
    const ending = thread.terminate();
    this.#ending.add(ending);
    try {
      await ending;
    } finally {
      this.#ending.delete(ending);
    }
  }
}
