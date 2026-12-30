/**
 * The `_hub` bookkeeping of a database copy, read straight from its file (read-only): which data generation it holds
 * and the last version that ran on it. A backup records it in its manifest; a restore reads it again from the copy
 * itself and refuses data this version can't read, with the same guard a hub uses when it starts (`HubMeta`).
 */
import { createLogger } from '@ayepi/log';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { HubMeta, type HubMetaFacts, type HubMetaPort } from '../store/hub-meta.ts';

const Row = z.object({ key: z.string(), value: z.string() });

/** `_hub` on a read-only connection; a database without the table reads as empty. */
class FileMeta implements HubMetaPort {
  readonly #database: Database.Database;
  readonly #exists: boolean;

  constructor(database: Database.Database) {
    this.#database = database;
    this.#exists = database.prepare("select 1 from sqlite_master where type = 'table' and name = '_hub'").get() !== undefined;
  }

  get(key: string): Promise<string | undefined> {
    if (!this.#exists) return Promise.resolve(undefined);
    const row: unknown = this.#database.prepare('select key, value from _hub where key = ?').get(key);
    return Promise.resolve(row === undefined ? undefined : Row.parse(row).value);
  }

  set(): Promise<void> {
    return Promise.reject(new Error('a backup\'s database is only read'));
  }

  list(prefix: string): Promise<ReadonlyArray<{ key: string; value: string }>> {
    if (!this.#exists) return Promise.resolve([]);
    const rows = z.array(Row).parse(this.#database.prepare('select key, value from _hub where key >= ? order by key').all(prefix));
    return Promise.resolve(rows.filter((row) => row.key.startsWith(prefix)));
  }
}

/** Reading logs nothing. */
const QUIET = createLogger({ transports: [] });

/** Open a database file's `_hub` for reading; `use` gets a `HubMeta` over it, and the file is closed after. */
export async function withFileMeta<T>(file: string, version: string, use: (meta: HubMeta) => Promise<T>): Promise<T> {
  const database = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return await use(new HubMeta(new FileMeta(database), { version, clock: Date.now, log: QUIET }));
  } finally {
    database.close();
  }
}

/** What a database file's `_hub` says. */
export function fileFacts(file: string, version: string): Promise<HubMetaFacts> {
  return withFileMeta(file, version, (meta) => meta.facts());
}
