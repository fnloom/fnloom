import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import { mentionedNames, readInThread, sqlProblem } from './update-sql.ts';

const dir = mkdtempSync(join(tmpdir(), 'fnloom-update-sql-'));
const file = join(dir, 'hub.sqlite');
const db = new Database(file);
db.exec("create table sessions (id text primary key, title text); insert into sessions values ('a', 'One'), ('b', 'Two'), ('c', 'Three');");
db.close();
afterAll(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* a stopped thread may still hold the file on Windows */ } });

describe('what an update may send', () => {
  it('names what a statement mentions, quoted or not, and leaves string literals out', () => {
    expect(mentionedNames(`select "authSessions".x, [y], \`z\` from t where a = 'secrets'`)).toEqual(['select', 'authSessions', 'x', 'y', 'z', 'from', 't', 'where', 'a']);
  });

  it('refuses denied tables, a second statement, comments and the schema', () => {
    expect(sqlProblem('select * from sessions')).toBeUndefined();
    expect(sqlProblem("select * from sessions where title = 'secrets';")).toBeUndefined();
    expect(sqlProblem('select * from VAULTVALUES')).toContain("can't be read");
    expect(sqlProblem('select * from "authSessions"')).toContain("can't be read");
    expect(sqlProblem('select 1; select 2')).toContain('one statement');
    expect(sqlProblem('select 1 -- x')).toContain('comments');
    expect(sqlProblem('select * from sqlite_master')).toContain("can't be read");
    expect(sqlProblem("attach database 'x' as y")).toContain("isn't allowed");
    expect(sqlProblem('  ')).toContain('empty');
  });

  it('refuses the vault, providers, MCP servers and extensions\' rows (the company\'s update policy) for reads and writes', () => {
    for (const table of ['extensionRows', 'providers', 'mcps', 'vaultEntries', 'vaultValues', 'credentials', 'pairings']) {
      expect(sqlProblem(`select * from ${table}`)).toContain("can't be read");
      expect(sqlProblem(`update "${table}" set x = 1 where id = 'a'`, 'write')).toContain("can't be");
    }
  });

  it('lets an update read its own records and the people, but never change them', () => {
    for (const table of ['updates', 'updateCommands', 'updateAsks', 'updateActions', 'hubOptions', 'actors', 'access', 'memberships', 'policies']) {
      expect(sqlProblem(`select * from ${table}`)).toBeUndefined();
      expect(sqlProblem(`update ${table} set result = 'forged' where id = 'x'`, 'write')).toContain("can't be changed");
      expect(sqlProblem(`insert into ${table} (id) values ('x')`, 'write')).toContain("can't be changed");
    }
  });

  it('refuses SQLite\'s raw pages, space use and pragma functions', () => {
    expect(sqlProblem('select * from sqlite_dbpage')).toContain("can't be read");
    expect(sqlProblem("update sqlite_dbpage set data = x'00' where pgno = 1", 'write')).toContain("can't be");
    expect(sqlProblem('select * from dbstat')).toContain("can't be read");
    expect(sqlProblem("select * from pragma_table_info('sessions')")).toContain("isn't allowed");
  });

  it('refuses anything that changes the database\'s shape, and a transaction of its own', () => {
    for (const sql of ['create table x (a)', 'drop table sessions', 'alter table sessions add column b', 'create trigger t after insert on sessions begin select 1; end', 'reindex', 'begin', 'commit', 'savepoint s']) {
      expect(sqlProblem(sql, 'write')).toBeDefined();
    }
    expect(sqlProblem('drop table sessions', 'write')).toContain("isn't allowed");
    // CASE … END is not a transaction's end
    expect(sqlProblem("select case when id = 'a' then 1 else 0 end from sessions")).toBeUndefined();
  });

  it('refuses an update or delete without a top-level where', () => {
    expect(sqlProblem('delete from sessions', 'write')).toContain('needs a where');
    expect(sqlProblem("update sessions set title = 'x'", 'write')).toContain('needs a where');
    expect(sqlProblem("update sessions set title = (select title from sessions where id = 'a')", 'write')).toContain('needs a where');
    expect(sqlProblem("with old as (select id from sessions where title = 'x') delete from sessions", 'write')).toContain('needs a where');
    expect(sqlProblem("delete from sessions where id = 'a'", 'write')).toBeUndefined();
    expect(sqlProblem("with old as (select id from sessions) update sessions set title = 'y' where id in (select id from old)", 'write')).toBeUndefined();
    expect(sqlProblem("insert into sessions (id, title) values ('d', 'Four') on conflict (id) do update set title = 'Four'", 'write')).toBeUndefined();
  });
});

describe('reading in a thread', () => {
  it('reads on a read-only connection, at most so many rows', async () => {
    const read = await readInThread(file, 'select id, title from sessions order by id', [], { timeoutMs: 10_000, maxRows: 2 });
    expect(read).toEqual({ columns: ['id', 'title'], rows: [{ id: 'a', title: 'One' }, { id: 'b', title: 'Two' }], truncated: true });
    expect((await readInThread(file, 'select title from sessions where id = ?', ['c'], { timeoutMs: 10_000, maxRows: 10 })).rows).toEqual([{ title: 'Three' }]);
  });

  it('refuses a statement that changes data, and stops one that runs too long', async () => {
    await expect(readInThread(file, "delete from sessions where id = 'a'", [], { timeoutMs: 10_000, maxRows: 10 })).rejects.toThrow('changes data');
    const slow = 'with recursive n(i) as (select 1 union all select i + 1 from n) select count(*) from n';
    await expect(readInThread(file, slow, [], { timeoutMs: 300, maxRows: 10 })).rejects.toThrow('ran past 300 ms');
  });
});
