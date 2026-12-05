/**
 * SQL an update's installer may send (`db.query` with `db.read`, `db.exec` with `db.write`), never given by default:
 * a release declares it with its reason and a person says yes. The rules every driver keeps:
 *
 * - **One statement** per request.
 * - **No denied table** (secrets, keys, sign-ins, push subscriptions, the vault, providers, extensions' rows: core's
 *   `DENIED_TABLES`) is named anywhere in it, quoted or not; nor the database's own tables. A write names none of
 *   `WRITE_DENIED_TABLES` either (the update's own records, the hub's options, who may do what).
 * - **Rows only**: nothing that changes the database's shape (create, drop, alter, …) or its transactions, and an
 *   `update` or `delete` says `where`.
 * - **Reads** run on a read-only connection of their own, in a thread that is ended when the statement runs past its
 *   time, and the statement itself must be one that only reads (SQLite says so of a prepared statement). At most
 *   `maxRows` rows come back.
 * - **Writes** run on the hub's own connection, one at a time with everything else it writes, in a transaction.
 *
 * SQLite's are here (`sqliteUpdateSql`); a driver without them answers that its database is changed by its deployment.
 */
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { isDeniedTable, isWriteDeniedTable } from '@fnloom/core';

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

/** Words that change the database's shape or its transactions, or reach past it: never in an update's statement. */
const SHAPE_WORDS = /^(create|drop|alter|reindex|analyze|vacuum|attach|detach|pragma)$/;

/** A statement's first word that runs a transaction of its own (the hub's write already runs in one). */
const TRANSACTION_WORDS = /^(begin|commit|end|rollback|savepoint|release)$/;

/** The bare words of a statement (strings and quoted names already blanked), each with its depth in parentheses. */
function bareWords(outside: string): Array<{ readonly word: string; readonly depth: number }> {
  const found: Array<{ word: string; depth: number }> = [];
  let depth = 0;
  for (const match of outside.matchAll(/[()]|[A-Za-z_][A-Za-z0-9_$]*/g)) {
    if (match[0] === '(') depth += 1;
    else if (match[0] === ')') depth = Math.max(0, depth - 1);
    else found.push({ word: match[0].toLowerCase(), depth });
  }
  return found;
}

/**
 * Why a statement may not be sent, or undefined. A read (`db.query`) and a write (`db.exec`) both refuse the deny list,
 * the database's own tables, a second statement, comments and anything that changes the database's shape; a write also
 * refuses the tables an update may only read (core's `WRITE_DENIED_TABLES`: its own records, the hub's options, who
 * may do what), and an `update` or `delete` without a top-level `where`.
 */
export function sqlProblem(sql: string, mode: 'read' | 'write' = 'read'): string | undefined {
  const trimmed = sql.trim().replace(/;\s*$/, '');
  if (trimmed === '') return 'the statement is empty';
  if (trimmed.length > 20_000) return 'the statement is too long';
  // a `;` outside a string or a quoted name is a second statement
  const outside = trimmed.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]/g, ' ');
  if (outside.includes(';')) return 'only one statement may be sent at a time';
  if (/--|\/\*/.test(outside)) return 'comments are not allowed in a statement';
  for (const name of mentionedNames(trimmed)) {
    const lower = name.toLowerCase();
    if (isDeniedTable(name)) return `${name} can't be read or changed by an update`;
    if (mode === 'write' && isWriteDeniedTable(name)) return `${name} can't be changed by an update`;
    // the schema, and SQLite's raw pages and space use (`sqlite_dbpage` reads and writes the file itself)
    if (/^(sqlite_.*|dbstat|pg_.*|information_schema)$/.test(lower)) return `${name} can't be read or changed by an update`;
    if (/^(load_extension|readfile|writefile|fts3_tokenizer|pragma_.*)$/.test(lower)) return `${name} isn't allowed in an update's statement`;
  }
  const words = bareWords(outside);
  const first = words[0];
  const shape = words.find((w) => SHAPE_WORDS.test(w.word)) ?? (first !== undefined && TRANSACTION_WORDS.test(first.word) ? first : undefined);
  if (shape !== undefined) return `${shape.word} isn't allowed in an update's statement: an update changes rows, never the database's shape`;
  if (mode === 'write') {
    // the statement's own verb is its first at the top level (a `with`'s queries are inside parentheses)
    const at = words.findIndex((w) => w.depth === 0 && /^(select|insert|update|delete|replace|values)$/.test(w.word));
    const verb = words[at]?.word;
    if ((verb === 'update' || verb === 'delete') && !words.slice(at + 1).some((w) => w.depth === 0 && w.word === 'where')) {
      return `an ${verb} needs a where that says which rows it changes`;
    }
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
