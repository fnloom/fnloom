/**
 * The config page's check (the contract's `configComponent.actions`), which an admin's config page sends before the
 * database system has a valid config: open the connection it is given, read-only, and say whether it answered, what it
 * is and how many tables it has, never a row. A new SQLite file isn't made by the check: it says whether one is there
 * already, or that one will be made in the instance's data folder. A secret the page sends back as kept
 * (`SECRET_KEPT`) is the saved one, when the saved connection is of the same kind.
 */
import { existsSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { SECRET_KEPT } from '@fnloom/core';
import type { ConnectionCheckValue } from '../shared/index.ts';
import { dialectOf, type Connection } from '../shared/shapes.ts';
import { errorText, type Database } from './drivers/index.ts';

/** How the check opens a database. */
export type OpenDatabase = (connection: Connection, options: { dataDir: string; readonly: boolean }) => Database;

/** How long the check waits for a database to answer. */
export const CHECK_TIMEOUT = 15_000;

/** The connection with its kept secrets put back from the saved one (same kind), or why it can't be checked. */
export function withSecrets(connection: Connection, saved: Connection | undefined): Connection | string {
  if (connection.kind === 'postgres' && connection.url === SECRET_KEPT) {
    return saved?.kind === 'postgres' ? { ...connection, url: saved.url } : 'Paste the connection URL first.';
  }
  if (connection.kind === 'sqlserver' && connection.password === SECRET_KEPT) {
    return saved?.kind === 'sqlserver' ? { ...connection, password: saved.password } : 'Type the password first.';
  }
  return connection;
}

/** Waits for `work`, or says it took too long. */
async function inTime<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { reject(new Error(`No answer within ${String(ms / 1000)} s.`)); }, ms); });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

/** A driver's failure in words people act on, and whether it was the sign-in that was refused. */
export function failureWords(text: string): { readonly problem: string; readonly refused: boolean } {
  if (/password authentication failed|Login failed|authentication failed|SASL/iu.test(text)) { return { problem: 'The database refused this user name or password.', refused: true }; }
  if (/ECONNREFUSED/u.test(text)) { return { problem: 'Nothing answered at that host and port: is the database running, and reachable from this machine?', refused: false }; }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/u.test(text)) { return { problem: 'That host name wasn’t found from this machine.', refused: false }; }
  if (/ETIMEDOUT|No answer within/u.test(text)) { return { problem: 'The database didn’t answer in time: check the host, the port and any firewall.', refused: false }; }
  if (/not a database|file is not a database|SQLITE_NOTADB/iu.test(text)) { return { problem: 'That file isn’t a SQLite database.', refused: false }; }
  return { problem: text, refused: false };
}

/** Open the connection read-only, count its tables and close it; what was found, in words. */
export async function checkConnection(given: Connection, options: { readonly dataDir: string; readonly saved?: Connection | undefined; readonly open: OpenDatabase; readonly timeout?: number }): Promise<ConnectionCheckValue> {
  const connection = withSecrets(given, options.saved);
  if (typeof connection === 'string') { return { ok: false, dialect: dialectOf(given.kind), problem: connection }; }
  const dialect = dialectOf(connection.kind);
  if (connection.kind === 'sqlite-new') {
    const file = join(options.dataDir, connection.path);
    if (!existsSync(file)) { return { ok: true, dialect, made: true, where: file }; }
  }
  if (connection.kind === 'sqlite-file') {
    if (!isAbsolute(connection.path)) { return { ok: false, dialect, problem: `“${connection.path}” isn’t a full path: type where the file is, from the top (/ or a drive letter).` }; }
    const found = existsSync(connection.path) ? statSync(connection.path) : undefined;
    if (found === undefined) { return { ok: false, dialect, problem: 'There is no file there on this machine.' }; }
    if (found.isDirectory()) { return { ok: false, dialect, problem: 'That is a folder: give the SQLite file in it.' }; }
  }
  let db: Database | undefined;
  try {
    db = options.open(connection, { dataDir: options.dataDir, readonly: true });
    const tables = await inTime(db.schema(), options.timeout ?? CHECK_TIMEOUT);
    return { ok: true, dialect, tables: tables.length, ...(connection.kind === 'sqlite-new' ? { where: join(options.dataDir, connection.path) } : {}) };
  } catch (error) {
    const words = failureWords(errorText(error));
    return { ok: false, dialect, problem: words.problem, ...(words.refused ? { refused: true } : {}) };
  } finally {
    await db?.close().catch(() => undefined);
  }
}
