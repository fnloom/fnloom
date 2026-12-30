/**
 * The drivers' own guarantees, without a server: a SQL Server statement that returns no rows reads as no rows (not a
 * crash), and a read-only SQLite database takes no writes, while no database's read runs a statement that writes. The
 * live test's fresh SQL Server database is made one batch at a time, never inside a transaction. Stopping a statement:
 * Postgres cancels the backend (never a COMMIT) and drops the connection, SQL Server cancels the request and keeps the
 * real error over an EABORT rollback, SQLite refuses work whose signal already aborted; each says the work was undone.
 */
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { QueryStopped, READ_ONLY } from './drivers/database.ts';
import { PostgresDatabase, type PgConnection } from './drivers/postgres.ts';
import { SqliteDatabase } from './drivers/sqlite.ts';
import { rowsOf, SqlServerDatabase, sqlServerTls, type SqlServerTransaction } from './drivers/sqlserver.ts';
import { resetSqlServerDatabase, shopFile } from './fixture.ts';

describe('SQL Server results', () => {
  it('reads a statement without a record set (an UPDATE, DDL) as no rows', () => {
    expect(rowsOf({})).toEqual({ columns: [], rows: [] });
  });
});

describe('SQL Server\'s TLS', () => {
  const remote = { kind: 'sqlserver', host: 'sql.example.com', database: 'shop', user: 'u', password: 'p' } as const;
  const read = (path: string): string => `PEM of ${path}`;

  it('checks the certificate of a server on another machine, and takes one on this machine as it is', () => {
    expect(sqlServerTls(remote, read)).toEqual({ encrypt: true, trustServerCertificate: false });
    for (const host of ['localhost', '127.0.0.1', '::1', ' LocalHost ']) { expect(sqlServerTls({ ...remote, host }, read).trustServerCertificate).toBe(true); }
  });

  it('follows the choice when one is made, and checks against the authority file given', () => {
    expect(sqlServerTls({ ...remote, trustServerCertificate: true }, read)).toEqual({ encrypt: true, trustServerCertificate: true });
    expect(sqlServerTls({ ...remote, host: 'localhost', trustServerCertificate: false }, read)).toEqual({ encrypt: true, trustServerCertificate: false });
    expect(sqlServerTls({ ...remote, caFile: '/etc/ssl/company-ca.pem' }, read)).toEqual({ encrypt: true, trustServerCertificate: false, cryptoCredentialsDetails: { ca: 'PEM of /etc/ssl/company-ca.pem' } });
    // an authority file means nothing when nothing is checked, or nothing is encrypted
    expect(sqlServerTls({ ...remote, caFile: '/ca.pem', trustServerCertificate: true }, read)).not.toHaveProperty('cryptoCredentialsDetails');
    expect(sqlServerTls({ ...remote, caFile: '/ca.pem', encrypt: false }, read)).toEqual({ encrypt: false, trustServerCertificate: false });
  });
});

describe('a fresh SQL Server test database', () => {
  it('closes other sessions, drops, then creates, each batch on its own and none in a transaction', async () => {
    const batches: string[] = [];
    await resetSqlServerDatabase((batch) => { batches.push(batch); return Promise.resolve(); }, 'shop');
    expect(batches).toEqual([
      'IF DB_ID(N\'shop\') IS NOT NULL ALTER DATABASE [shop] SET SINGLE_USER WITH ROLLBACK IMMEDIATE',
      'IF DB_ID(N\'shop\') IS NOT NULL DROP DATABASE [shop]',
      'CREATE DATABASE [shop]',
    ]);
    expect(batches.filter((batch) => /\b(BEGIN\s+TRAN|COMMIT|ROLLBACK\s+TRAN)/i.test(batch))).toEqual([]);
  });

  it('quotes the name it is given', async () => {
    const batches: string[] = [];
    await resetSqlServerDatabase((batch) => { batches.push(batch); return Promise.resolve(); }, 'o\'b]x');
    expect(batches.at(-1)).toBe('CREATE DATABASE [o\'b]]x]');
    expect(batches[0]).toContain('DB_ID(N\'o\'\'b]x\')');
  });
});

describe('read-only SQLite', () => {
  it('refuses writes, and a read that would write', async () => {
    const { dir, file } = shopFile('drivers-readonly');
    const db = new SqliteDatabase(join(dir, file), { create: false, readonly: true });
    try {
      await expect(db.write([{ sql: 'DELETE FROM orders', params: [] }])).rejects.toThrow(READ_ONLY);
      await expect(db.read({ sql: 'DELETE FROM orders', params: [] })).rejects.toThrow('may not change data');
      expect((await db.read({ sql: 'SELECT count(*) AS n FROM orders', params: [] })).rows[0]?.[0]).toBeGreaterThan(0);
    } finally {
      await db.close();
    }
  });

  it('refuses a read that would write on a read-write database too', async () => {
    const { dir, file } = shopFile('drivers-readwrite');
    const db = new SqliteDatabase(join(dir, file), { create: false, readonly: false });
    try {
      await expect(db.read({ sql: 'UPDATE orders SET total = 0', params: [] })).rejects.toThrow('may not change data');
      expect((await db.write([{ sql: 'UPDATE orders SET total = total', params: [] }])).affected).toBeGreaterThan(0);
    } finally {
      await db.close();
    }
  });
});

describe('stopping a statement', () => {
  /** A Postgres connection scripted per statement: `slow` SQL waits until the backend is cancelled, then fails as Postgres does. */
  function scriptedPg(options: { slow?: RegExp; failing?: { sql: RegExp; error: unknown }; rollbackFails?: boolean } = {}) {
    const sent: string[] = [];
    const released: Array<Error | boolean | undefined> = [];
    const cancels: number[] = [];
    let interrupt: (() => void) | undefined;
    const answer = { rowCount: 1, fields: [{ name: 'n' }], rows: [[1]] };
    const client: PgConnection = {
      query: (query: string | { text: string }) => {
        const sql = typeof query === 'string' ? query : query.text;
        sent.push(sql);
        if (sql === 'ROLLBACK' && options.rollbackFails === true) { return Promise.reject(new Error('the connection is gone')); }
        if (options.failing?.sql.test(sql) === true) { return Promise.reject(options.failing.error instanceof Error ? options.failing.error : new Error(String(options.failing.error))); }
        if (options.slow?.test(sql) !== true) { return Promise.resolve(answer); }
        return new Promise((_resolve, reject) => { interrupt = () => { reject(Object.assign(new Error('canceling statement due to user request'), { code: '57014' })); }; });
      },
      release: (error) => { released.push(error); },
    };
    Object.assign(client, { processID: 42 });
    const db = new PostgresDatabase('postgres://unused', {
      readonly: false,
      connect: () => Promise.resolve(client),
      cancel: (pid) => { cancels.push(pid); interrupt?.(); return Promise.resolve(); },
    });
    return { db, sent, released, cancels };
  }

  it('Postgres: cancels the backend when the signal aborts, rolls back, drops the connection and says it was undone', async () => {
    const { db, sent, released, cancels } = scriptedPg({ slow: /pg_sleep/ });
    const controller = new AbortController();
    const running = db.write([{ sql: 'UPDATE orders SET total = 0', params: [] }, { sql: 'SELECT pg_sleep(60)', params: [] }], { signal: controller.signal, timeout: 5_000 });
    await vi.waitFor(() => { expect(sent).toContain('SELECT pg_sleep(60)'); });
    controller.abort();
    const stopped = await running.catch((error: unknown) => error);
    expect(stopped).toBeInstanceOf(QueryStopped);
    expect(stopped).toMatchObject({ undone: true });
    expect(cancels).toEqual([42]);
    // the database's own timeout too, then the work, then the rollback: never a COMMIT
    expect(sent).toEqual(['BEGIN', 'SET LOCAL statement_timeout = 5000', 'UPDATE orders SET total = 0', 'SELECT pg_sleep(60)', 'ROLLBACK']);
    // a cancel may land late: that connection never goes back to the pool
    expect(released).toHaveLength(1);
    expect(released[0]).toBeInstanceOf(Error);
  });

  it('Postgres: a statement the database\'s own timeout cancelled is stopped and undone too; a signal aborted first never connects', async () => {
    const timedOut = scriptedPg({ failing: { sql: /slow/, error: Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }) } });
    await expect(timedOut.db.read({ sql: 'SELECT slow()', params: [] }, { timeout: 50 })).rejects.toMatchObject({ name: 'QueryStopped', undone: true });
    expect(timedOut.sent).toEqual(['BEGIN READ ONLY', 'SET LOCAL statement_timeout = 50', 'SELECT slow()', 'ROLLBACK']);
    expect(timedOut.released).toEqual([undefined]);
    const early = scriptedPg();
    await expect(early.db.read({ sql: 'SELECT 1', params: [] }, { signal: AbortSignal.abort() })).rejects.toBeInstanceOf(QueryStopped);
    expect(early.sent).toEqual([]);
  });

  it('Postgres: never cancels a COMMIT, and a failed rollback never hides why the work failed', async () => {
    const committing = scriptedPg({ slow: /^COMMIT$/ });
    const controller = new AbortController();
    const write = committing.db.write([{ sql: 'UPDATE orders SET total = 0', params: [] }], { signal: controller.signal });
    await vi.waitFor(() => { expect(committing.sent).toContain('COMMIT'); });
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(committing.cancels).toEqual([]);
    void write.catch(() => undefined);
    const broken = scriptedPg({ failing: { sql: /UPDATE/, error: new Error('duplicate key value violates unique constraint') }, rollbackFails: true });
    await expect(broken.db.write([{ sql: 'UPDATE orders SET id = 1', params: [] }])).rejects.toThrow('duplicate key value');
    expect(broken.released[0]).toBeInstanceOf(Error);
  });

  /** SQL Server's transaction and requests scripted: `slow` SQL waits until its request is cancelled. */
  function scriptedSqlServer(options: { slow?: RegExp; failing?: RegExp } = {}) {
    const sent: string[] = [];
    const calls: string[] = [];
    const transaction: SqlServerTransaction = {
      begin: () => { calls.push('begin'); return Promise.resolve(); },
      commit: () => { calls.push('commit'); return Promise.resolve(); },
      // SQL Server aborts a transaction itself after a cancel or an error: rolling back again throws EABORT
      rollback: () => { calls.push('rollback'); return Promise.reject(Object.assign(new Error('Transaction has been aborted.'), { code: 'EABORT' })); },
      request: (statement) => {
        let interrupt: (() => void) | undefined;
        return {
          cancel: () => { calls.push('cancel'); interrupt?.(); },
          query: (sql) => {
            sent.push(sql);
            expect(sql).toBe(statement.sql);
            if (options.failing?.test(sql) === true) { return Promise.reject(new Error('Violation of PRIMARY KEY constraint.')); }
            if (options.slow?.test(sql) !== true) { return Promise.resolve({ rowsAffected: [1] }); }
            return new Promise((_resolve, reject) => { interrupt = () => { reject(Object.assign(new Error('Canceled.'), { code: 'ECANCEL' })); }; });
          },
        };
      },
    };
    const db = new SqlServerDatabase({ kind: 'sqlserver', host: 'unused', database: 'shop', user: 'sa', password: 'x' }, { readonly: false, transaction: () => Promise.resolve(transaction) });
    return { db, sent, calls };
  }

  it('SQL Server: cancels the running request when the signal aborts, and says it was undone, not EABORT', async () => {
    const { db, sent, calls } = scriptedSqlServer({ slow: /WAITFOR/ });
    const controller = new AbortController();
    const running = db.write([{ sql: 'UPDATE orders SET total = 0', params: [] }, { sql: 'WAITFOR DELAY \'00:01\'', params: [] }], { signal: controller.signal });
    await vi.waitFor(() => { expect(sent).toHaveLength(2); });
    controller.abort();
    await expect(running).rejects.toMatchObject({ name: 'QueryStopped', undone: true });
    expect(calls).toEqual(['begin', 'cancel', 'rollback']);
  });

  it('SQL Server: a statement that fails keeps its own error when the rollback throws EABORT', async () => {
    const { db, calls } = scriptedSqlServer({ failing: /INSERT/ });
    await expect(db.write([{ sql: 'INSERT INTO orders (id) VALUES (1)', params: [] }])).rejects.toThrow('Violation of PRIMARY KEY constraint.');
    expect(calls).toEqual(['begin', 'rollback']);
  });

  it('SQLite: runs on this thread to the end, so a signal that aborted refuses the work before it starts', async () => {
    const { dir, file } = shopFile('drivers-stopped');
    const db = new SqliteDatabase(join(dir, file), { create: false, readonly: false });
    try {
      const stopped = { signal: AbortSignal.abort() };
      await expect(db.read({ sql: 'SELECT 1', params: [] }, stopped)).rejects.toMatchObject({ name: 'QueryStopped', undone: true });
      await expect(db.write([{ sql: 'UPDATE orders SET total = 0', params: [] }], stopped)).rejects.toBeInstanceOf(QueryStopped);
      await expect(db.dryRun([{ sql: 'UPDATE orders SET total = 0', params: [] }], stopped)).rejects.toBeInstanceOf(QueryStopped);
      expect((await db.read({ sql: 'SELECT count(*) FROM orders WHERE total = 0', params: [] }, { signal: new AbortController().signal })).rows[0]?.[0]).toBe(0);
    } finally {
      await db.close();
    }
  });
});
