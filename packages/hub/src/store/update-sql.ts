/**
 * SQL an update's installer may send (`db.query` with `db.read`, `db.exec` with `db.write`), never given by default:
 * a release declares it with its reason and a person says yes. The rules every driver keeps:
 *
 * - **One statement** per request.
 * - **No denied table** (secrets, keys, sign-ins, push subscriptions: core's `DENIED_TABLES`) is named anywhere in it,
 *   quoted or not; nor the database's own schema tables.
 * - **Reads** run on a read-only connection of their own, in a thread that is ended when the statement runs past its
 *   time, and the statement itself must be one that only reads (SQLite says so of a prepared statement). At most
 *   `maxRows` rows come back.
 * - **Writes** run on the hub's own connection, one at a time with everything else it writes, in a transaction.
 *
 * SQLite's are here (`sqliteUpdateSql`); a driver without them answers that its database is changed by its deployment.
 */
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { DENIED_TABLES } from '@fnloom/core';

/** What a read answers. */
export interface SqlRead {
  readonly columns: readonly string[];
  readonly rows: ReadonlyArray<Readonly<Record<string, unknown>>>;
  /** More rows matched than were returned. */
  readonly truncated: boolean;
}

/** SQL access for an update's installer. */
export interface UpdateSql {
  read(sql: string, params: readonly unknown[], options: { readonly timeoutMs: number; readonly maxRows: number }): Promise<SqlRead>;
  write(sql: string, params: readonly unknown[]): Promise<{ readonly changes: number }>;
}

/** Names a statement mentions: bare words and quoted identifiers (`"x"`, `` `x` ``, `[x]`), string literals left out. */
export function mentionedNames(sql: string): string[] {
  const names: string[] = [];
  const pattern = /'(?:[^']|'')*'|"((?:[^"]|"")*)"|`((?:[^`]|``)*)`|\[([^\]]*)\]|([A-Za-z_][A-Za-z0-9_$]*)/g;
  for (const match of sql.matchAll(pattern)) {
    const name = match[1]?.replace(/""/g, '"') ?? match[2]?.replace(/``/g, '`') ?? match[3] ?? match[4];
    if (name !== undefined) names.push(name);
  }
  return names;
}

/** Why a statement may not be sent, or undefined. */
export function sqlProblem(sql: string): string | undefined {
  const trimmed = sql.trim().replace(/;\s*$/, '');
  if (trimmed === '') return 'the statement is empty';
  if (trimmed.length > 20_000) return 'the statement is too long';
  // a `;` outside a string or a quoted name is a second statement
  const outside = trimmed.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]/g, '');
  if (outside.includes(';')) return 'only one statement may be sent at a time';
  if (/--|\/\*/.test(outside)) return 'comments are not allowed in a statement';
  for (const name of mentionedNames(trimmed)) {
    const lower = name.toLowerCase();
    if (DENIED_TABLES.some((table) => table.toLowerCase() === lower)) return `${name} can't be read or changed by an update`;
    if (/^(sqlite_master|sqlite_schema|sqlite_temp_master|pg_catalog|information_schema)$/.test(lower)) return `${name} can't be read or changed by an update`;
    if (/^(attach|detach|pragma|vacuum|load_extension|readfile|writefile)$/.test(lower)) return `${name} isn't allowed in an update's statement`;
  }
  return undefined;
}

/** The read thread's code: plain CommonJS, as the vector reader's. */
const THREAD = `
const { parentPort, workerData } = require('node:worker_threads');
const Database = require(workerData.sqlite);
const db = new Database(workerData.file, { readonly: true, fileMustExist: true });
db.pragma('busy_timeout = 5000');
try {
  const statement = db.prepare(workerData.sql);
  if (!statement.reader) throw new Error('this statement changes data: send it with db.exec');
  const rows = [];
  let truncated = false;
  for (const row of statement.iterate(...workerData.params)) {
    if (rows.length >= workerData.maxRows) { truncated = true; break; }
    rows.push(row);
  }
  const columns = statement.columns().map((c) => c.name);
  parentPort.postMessage({ columns, rows, truncated });
} catch (error) {
  parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) });
} finally {
  db.close();
}
`;

const resolve = createRequire(import.meta.url).resolve;

/** A read on a read-only connection in a thread of its own, ended past its time. */
export function readInThread(file: string, sql: string, params: readonly unknown[], options: { readonly timeoutMs: number; readonly maxRows: number }): Promise<SqlRead> {
  return new Promise<SqlRead>((done, fail) => {
    const thread = new Worker(THREAD, { eval: true, workerData: { file, sql, params: [...params], maxRows: options.maxRows, sqlite: resolve('better-sqlite3') } });
    const timer = setTimeout(() => {
      void thread.terminate();
      fail(new Error(`the statement ran past ${String(options.timeoutMs)} ms and was stopped`));
    }, options.timeoutMs);
    thread.once('message', (message: { columns?: string[]; rows?: Array<Record<string, unknown>>; truncated?: boolean; error?: string }) => {
      clearTimeout(timer);
      void thread.terminate();
      if (message.error !== undefined) fail(new Error(message.error));
      else done({ columns: message.columns ?? [], rows: message.rows ?? [], truncated: message.truncated === true });
    });
    thread.once('error', (error) => { clearTimeout(timer); fail(error); });
  });
}

/** SQLite's: reads on the file in a thread, writes through `write` (the hub's connection, one at a time). */
export function sqliteUpdateSql(file: string, write: (sql: string, params: readonly unknown[]) => Promise<{ changes: number }>): UpdateSql {
  return {
    read: (sql, params, options) => readInThread(file, sql, params, options),
    write,
  };
}
