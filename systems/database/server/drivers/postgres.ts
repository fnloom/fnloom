/**
 * Postgres through `pg` (a pool over the configured URL), the `public` schema. Columns come from
 * `information_schema.columns` (enum types give their labels as the closed set of values), keys and checks from
 * `pg_constraint`, row counts from the planner's estimate. Every read runs in a `READ ONLY` transaction; a read-only
 * database's sessions also default to read-only transactions, and it refuses writes outright. A statement given a
 * timeout runs under `SET LOCAL statement_timeout`; one whose signal aborts is cancelled (`pg_cancel_backend`, from a
 * connection of its own, so a full pool never holds the cancel back) and its transaction rolled back.
 */
import pg from 'pg';
import { z } from 'zod';
import type { ColumnSpec, TableSpec } from '@aeye/query';
import { dialectFor } from '../dialects.ts';
import { ScannedTable, anyValues, checkValues } from '../schema.ts';
import { QueryStopped, READ_ONLY, bindValue, jsonValue, type Database, type Rows, type RunOptions, type Statement, type Written } from './database.ts';

const ColumnRow = z.object({
  table_name: z.string(), column_name: z.string(), data_type: z.string(), udt_name: z.string(), is_nullable: z.string(),
  column_default: z.string().nullable(), character_maximum_length: z.number().nullable(), is_identity: z.string(),
});
const ConstraintRow = z.object({ name: z.string(), type: z.string(), table: z.string(), ftable: z.string().nullable(), cols: z.array(z.string()), fcols: z.array(z.string()).nullable(), def: z.string() });
const EnumRow = z.object({ typname: z.string(), labels: z.array(z.string()) });
const CountRow = z.object({ relname: z.string(), rows: z.number() });

const COLUMNS_SQL = `SELECT c.table_name, c.column_name, c.data_type, c.udt_name, c.is_nullable, c.column_default,
  c.character_maximum_length::int AS character_maximum_length, c.is_identity
FROM information_schema.columns c JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' ORDER BY c.table_name, c.ordinal_position`;

const CONSTRAINTS_SQL = `SELECT con.conname::text AS name, con.contype::text AS type, rel.relname::text AS "table", frel.relname::text AS ftable,
  ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY k(n, i) JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.n ORDER BY k.i) AS cols,
  CASE WHEN con.confrelid = 0 THEN NULL ELSE ARRAY(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY k(n, i) JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.n ORDER BY k.i) END AS fcols,
  pg_get_constraintdef(con.oid) AS def
FROM pg_constraint con JOIN pg_class rel ON rel.oid = con.conrelid JOIN pg_namespace n ON n.oid = rel.relnamespace
LEFT JOIN pg_class frel ON frel.oid = con.confrelid
WHERE n.nspname = 'public' AND con.contype IN ('p', 'u', 'f', 'c') ORDER BY con.conname`;

const ENUMS_SQL = `SELECT t.typname::text AS typname, ARRAY(SELECT e.enumlabel::text FROM pg_enum e WHERE e.enumtypid = t.oid ORDER BY e.enumsortorder) AS labels
FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typtype = 'e' AND n.nspname = 'public'`;

const COUNTS_SQL = `SELECT c.relname::text AS relname, GREATEST(c.reltuples, 0)::float8 AS rows FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r'`;

/** The declared type of a column, as people write it (`varchar(80)`, `timestamptz`, an enum's name). */
function declared(row: z.infer<typeof ColumnRow>): string {
  if (row.data_type === 'USER-DEFINED' || row.data_type === 'ARRAY') { return row.udt_name; }
  return row.character_maximum_length === null ? row.data_type : `${row.data_type}(${row.character_maximum_length})`;
}

/** Big integers and numerics as numbers when they fit (pg reads them as text). */
const NUMERIC_OIDS = [pg.types.builtins.INT8, pg.types.builtins.NUMERIC] as const;
/** `date` and `timestamp` (without a zone): wall clocks, read as their text. */
const WALL_CLOCK_OIDS = [pg.types.builtins.DATE, pg.types.builtins.TIMESTAMP] as const;

/** A number read as text, as a number when it is exact. */
function numberOf(text: string): number | string {
  const value = Number(text);
  return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)) ? value : text;
}

/** Postgres's code for a statement cancelled (by `pg_cancel_backend` or `statement_timeout`). */
const QUERY_CANCELED = '57014';

/** Whether an error is Postgres saying it cancelled the statement. */
function cancelled(error: unknown): boolean {
  return typeof error === 'object' && error !== null && Reflect.get(error, 'code') === QUERY_CANCELED;
}

/** What cancels a busy backend: a seam, so tests count cancels without a server. */
export type CancelBackend = (pid: number) => Promise<void>;

/** One query's answer, as a transaction reads it. */
export interface PgAnswer {
  readonly rowCount: number | null;
  readonly fields: ReadonlyArray<{ readonly name: string }>;
  readonly rows: unknown[];
}

/** A pooled connection, as a transaction uses it (`pg`'s `PoolClient`; a seam, so tests script one without a server). */
export interface PgConnection {
  query(text: string): Promise<PgAnswer>;
  // eslint-disable-next-line @typescript-eslint/unified-signatures -- pg's PoolClient has these as separate overloads: one union signature would not take it
  query(config: pg.QueryArrayConfig): Promise<PgAnswer>;
  release(error?: Error | boolean): void;
}

/** A Postgres database. */
export class PostgresDatabase implements Database {
  readonly dialect = 'postgres' as const;
  readonly #pool: pg.Pool;
  readonly #readonly: boolean;
  readonly #cancel: CancelBackend;
  readonly #connect: () => Promise<PgConnection>;

  constructor(url: string, options: { readonly: boolean; cancel?: CancelBackend; connect?: () => Promise<PgConnection> }) {
    this.#readonly = options.readonly;
    this.#cancel = options.cancel ?? ((pid) => cancelBackend(url, pid));
    this.#connect = options.connect ?? (() => this.#pool.connect());
    this.#pool = new pg.Pool({ connectionString: url, max: 4, ...(options.readonly ? { options: '-c default_transaction_read_only=on' } : {}) });
    for (const oid of NUMERIC_OIDS) { pg.types.setTypeParser(oid, numberOf); }
    // a date and a timestamp without a zone stay as written: pg reads them in this machine's zone, so a hub in Berlin
    // turned 2026-01-02 into 2026-01-01T23:00:00Z (a timestamptz is an instant and stays one)
    for (const oid of WALL_CLOCK_OIDS) { pg.types.setTypeParser(oid, (text: string) => text); }
  }

  async read(statement: Statement, options: RunOptions = {}): Promise<Rows> {
    const { columns, rows } = await this.#transaction([statement], 'read', options);
    return { columns, rows };
  }

  write(statements: readonly Statement[], options: RunOptions = {}): Promise<Written> {
    if (this.#readonly) { return Promise.reject(new Error(READ_ONLY)); }
    return this.#transaction(statements, 'commit', options);
  }

  dryRun(statements: readonly Statement[], options: RunOptions = {}): Promise<Written> {
    return this.#transaction(statements, 'roll back', options);
  }

  /**
   * Run statements in one transaction: a read-only one, or one that commits or always rolls back. Stopped (the signal,
   * or the database's statement timeout) before its COMMIT, it is rolled back: `QueryStopped`, undone. The COMMIT itself
   * is never cancelled: it settles as the database says.
   */
  async #transaction(statements: readonly Statement[], mode: 'read' | 'commit' | 'roll back', options: RunOptions): Promise<Written> {
    const { signal, timeout } = options;
    /** Whether the signal has aborted now (read afresh each time: it aborts while the work runs). */
    const aborted = (): boolean => signal?.aborted === true;
    if (aborted()) { throw new QueryStopped(true); }
    const client = await this.#connect();
    const commit = mode === 'commit';
    // an object, so the catch below reads where the work had got to (a plain flag reads as its first value there)
    const at = { committing: false, cancelSent: false };
    let broken: Error | undefined;
    const pid: unknown = Reflect.get(client, 'processID');
    // cancelling reaches whatever the backend runs now: never its COMMIT, and nothing once the work is done
    const cancel = () => {
      if (at.committing || typeof pid !== 'number') { return; }
      at.cancelSent = true;
      void this.#cancel(pid).catch(() => undefined);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      await client.query(mode === 'read' ? 'BEGIN READ ONLY' : 'BEGIN');
      if (timeout !== undefined) { await client.query(`SET LOCAL statement_timeout = ${String(Math.max(1, Math.ceil(timeout)))}`); }
      let affected = 0;
      let last: Rows = { columns: [], rows: [] };
      for (const statement of statements) {
        if (aborted()) { throw new QueryStopped(true); }
        const result = await client.query({ text: statement.sql, values: statement.params.map(bindValue), rowMode: 'array' });
        affected += result.rowCount ?? 0;
        last = { columns: result.fields.map((field) => field.name), rows: rowsOf(result.rows) };
      }
      if (aborted()) { throw new QueryStopped(true); }
      at.committing = true;
      await client.query(commit ? 'COMMIT' : 'ROLLBACK');
      return { affected, ...last };
    } catch (error) {
      if (at.committing) { throw error; }
      // a rollback that fails never hides why the work stopped; the connection is dropped rather than reused
      await client.query('ROLLBACK').catch((problem: unknown) => { broken = problem instanceof Error ? problem : new Error(String(problem)); });
      if (error instanceof QueryStopped) { throw error; }
      if (cancelled(error)) { throw new QueryStopped(true, error); }
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancel);
      // a cancel may land late, on whatever the connection runs next: one that was sent never goes back to the pool
      client.release(broken ?? (at.cancelSent ? new Error('cancelled') : undefined));
    }
  }

  async schema(): Promise<ScannedTable[]> {
    const ddl = dialectFor('postgres').ddl;
    const [columns, constraints, enums, counts] = await Promise.all([
      this.#rows(ColumnRow, COLUMNS_SQL), this.#rows(ConstraintRow, CONSTRAINTS_SQL), this.#rows(EnumRow, ENUMS_SQL), this.#rows(CountRow, COUNTS_SQL),
    ]);
    const enumValues = new Map(enums.map((row) => [row.typname, row.labels]));
    const rowCounts = new Map(counts.map((row) => [row.relname, Math.round(row.rows)]));
    const names = [...new Set(columns.map((row) => row.table_name))].sort();
    return names.map((name) => {
      const mine = constraints.filter((row) => row.table === name);
      const checks = mine.filter((row) => row.type === 'c').map((row) => row.def).join(' ');
      const specColumns: ColumnSpec[] = columns.filter((row) => row.table_name === name).map((row) => {
        const labels = enumValues.get(row.udt_name);
        const values = labels ?? anyValues(checks, row.column_name) ?? checkValues(checks, row.column_name);
        const serial = (row.column_default ?? '').startsWith('nextval(');
        const fallback = row.column_default === null || serial ? undefined : ddl.readDefault(row.column_default);
        return {
          name: row.column_name,
          // an enum type holds text from a closed set
          type: labels === undefined ? ddl.readColumnType(declared(row)) : { kind: 'text' },
          nullable: row.is_nullable === 'YES',
          ...(fallback === undefined ? {} : { default: fallback }),
          ...(row.is_identity === 'YES' || serial ? { generated: true } : {}),
          ...(values === undefined || values.length === 0 ? {} : { values }),
        };
      });
      const primary = mine.find((row) => row.type === 'p');
      const spec: TableSpec = {
        name,
        schema: 'public',
        columns: specColumns,
        primaryKey: primary?.cols ?? [],
        ...(primary === undefined ? {} : { primaryKeyName: primary.name }),
        unique: mine.filter((row) => row.type === 'u').map((row) => ({ name: row.name, columns: row.cols })),
        foreignKeys: mine.flatMap((row) => (row.type === 'f' && row.ftable !== null && row.fcols !== null ? [{ name: row.name, columns: row.cols, table: row.ftable, references: row.fcols }] : [])),
      };
      return ScannedTable.parse({ spec, rows: rowCounts.get(name) ?? 0 });
    });
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }

  async #rows<T>(schema: z.ZodType<T>, sql: string): Promise<T[]> {
    return z.array(schema).parse((await this.#pool.query(sql)).rows);
  }
}

/** Cancel the statement a backend runs, from a connection of its own (a same-role session may cancel its own backends). */
async function cancelBackend(url: string, pid: number): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('SELECT pg_cancel_backend()', [pid]);
  } finally {
    await client.end();
  }
}

/** `pg`'s array rows as JSON rows. */
function rowsOf(rows: unknown[]): Rows['rows'] {
  return rows.map((row) => (Array.isArray(row) ? row.map(jsonValue) : []));
}
