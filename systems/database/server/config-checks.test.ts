/**
 * The database config page's connection test: a new SQLite file not made but placed, an existing one opened read-only
 * and its tables counted, a missing or relative path said in words, a kept secret taken from the saved connection,
 * and a driver's failure in words (a refused sign-in marked so).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SECRET_KEPT } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { checkConnection, failureWords, withSecrets, type OpenDatabase } from './config-checks.ts';
import { openDatabase, type Database } from './drivers/index.ts';

const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) { rmSync(dir, { recursive: true, force: true }); } });
function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'database-config-'));
  made.push(dir);
  return dir;
}

describe('the connection test', () => {
  it('places a new SQLite file without making it, then counts an existing one’s tables', async () => {
    const dir = folder();
    expect(await checkConnection({ kind: 'sqlite-new', path: 'shop.db' }, { dataDir: dir, open: openDatabase })).toEqual({ ok: true, dialect: 'sqlite', made: true, where: join(dir, 'shop.db') });
    const db = openDatabase({ kind: 'sqlite-new', path: 'shop.db' }, { dataDir: dir, readonly: false });
    await db.write([{ sql: 'create table orders (id integer primary key)', params: [] }]);
    await db.close();
    expect(await checkConnection({ kind: 'sqlite-file', path: join(dir, 'shop.db') }, { dataDir: dir, open: openDatabase })).toEqual({ ok: true, dialect: 'sqlite', tables: 1 });
  });

  it('says a missing file, a folder or a relative path in words', async () => {
    const dir = folder();
    expect(await checkConnection({ kind: 'sqlite-file', path: join(dir, 'gone.db') }, { dataDir: dir, open: openDatabase })).toMatchObject({ ok: false, problem: 'There is no file there on this machine.' });
    const aFolder: unknown = expect.stringContaining('folder');
    const notFull: unknown = expect.stringContaining('full path');
    expect(await checkConnection({ kind: 'sqlite-file', path: dir }, { dataDir: dir, open: openDatabase })).toMatchObject({ ok: false, problem: aFolder });
    expect(await checkConnection({ kind: 'sqlite-file', path: 'shop.db' }, { dataDir: dir, open: openDatabase })).toMatchObject({ ok: false, problem: notFull });
  });

  it('uses the saved secret for a kept one, and says a refused sign-in', async () => {
    expect(withSecrets({ kind: 'postgres', url: SECRET_KEPT }, { kind: 'postgres', url: 'postgres://saved' })).toEqual({ kind: 'postgres', url: 'postgres://saved' });
    expect(withSecrets({ kind: 'postgres', url: SECRET_KEPT }, undefined)).toBe('Paste the connection URL first.');
    const opened: string[] = [];
    const refusing: OpenDatabase = (connection) => {
      opened.push(connection.kind === 'postgres' ? connection.url : '');
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a stand-in database: the check only reads its schema and closes it
      return { dialect: 'postgres', schema: () => Promise.reject(new Error('password authentication failed for user "ada"')), close: () => Promise.resolve() } as unknown as Database;
    };
    expect(await checkConnection({ kind: 'postgres', url: SECRET_KEPT }, { dataDir: '/x', saved: { kind: 'postgres', url: 'postgres://saved' }, open: refusing }))
      .toEqual({ ok: false, dialect: 'postgres', problem: 'The database refused this user name or password.', refused: true });
    expect(opened).toEqual(['postgres://saved']);
    expect(failureWords('connect ECONNREFUSED 127.0.0.1:5432').problem).toContain('Nothing answered');
  });
});
