/**
 * The drivers' own guarantees, without a server: a SQL Server statement that returns no rows reads as no rows (not a
 * crash), and a read-only SQLite database takes no writes, while no database's read runs a statement that writes. The
 * live test's fresh SQL Server database is made one batch at a time, never inside a transaction.
 */
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { READ_ONLY } from './drivers/database.ts';
import { SqliteDatabase } from './drivers/sqlite.ts';
import { rowsOf, sqlServerTls } from './drivers/sqlserver.ts';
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
