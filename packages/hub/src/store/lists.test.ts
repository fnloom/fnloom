import { ActorId, IDS, QualifiedName, type Actor, type DataRecord } from '@fnloom/core';
import Database from 'better-sqlite3';
import { Kysely, SqliteDialect, sql } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import { USER_COLUMNS } from '../query/columns.ts';
import type { StoredDb } from './db.ts';
import type { StoreSql } from './driver.ts';
import { openTestStore } from './fixtures.ts';
import type { HubStore } from './index.ts';
import { sortSql } from './lists.ts';
import { SQLITE_SQL } from './sqlite-sql.ts';

describe('sorting a list without regard to case (sortSql, on SQLite)', () => {
  const db = new Kysely<StoredDb>({ dialect: new SqliteDialect({ database: new Database(':memory:') }) });
  const ready = (async () => {
    await sql`create table t (k integer primary key, name text, doc text)`.execute(db);
    const rows: Array<[string | null, unknown]> = [['beta', 'B'], ['Alpha', 10], ['gamma', 'A'], ['alpha', 9], ['Gamma', 'a'], [null, null]];
    for (const [i, [name, value]] of rows.entries()) await sql`insert into t values (${i}, ${name}, ${JSON.stringify({ v: value })})`.execute(db);
  })();
  /** The column's values in the order `sortSql` gives (then the row's key). */
  async function sorted(dialect: StoreSql, column: 'name' | 'doc', direction: 'asc' | 'desc', text = true): Promise<unknown[]> {
    await ready;
    const at = column === 'name' ? { value: sql`${sql.ref('name')}`, json: false } : { value: dialect.jsonValue(sql`${sql.ref('doc')}`, '$.v'), json: true };
    const result = await sql<{ v: unknown }>`select ${at.value} as v from t order by ${sql.join([...sortSql(dialect, at, text, direction), sql`k asc`])}`.execute(db);
    return result.rows.map((row) => row.v);
  }

  it('sorts text folded, upper case first among equals, absent first ascending and last descending', async () => {
    expect(await sorted(SQLITE_SQL, 'name', 'asc')).toEqual([null, 'Alpha', 'alpha', 'beta', 'Gamma', 'gamma']);
    expect(await sorted(SQLITE_SQL, 'name', 'desc')).toEqual(['gamma', 'Gamma', 'beta', 'alpha', 'Alpha', null]);
  });

  it('keeps numbers inside JSON comparing as numbers, and folds the text beside them', async () => {
    expect(await sorted(SQLITE_SQL, 'doc', 'asc')).toEqual([null, 9, 10, 'A', 'a', 'B']);
  });

  it('without the driver\'s caseless: lower() on a text column, a value inside JSON as it is', async () => {
    const plain: StoreSql = { ...SQLITE_SQL };
    delete plain.caseless;
    expect(await sorted(plain, 'name', 'asc')).toEqual([null, 'Alpha', 'alpha', 'beta', 'Gamma', 'gamma']);
    expect(await sorted(plain, 'doc', 'asc')).toEqual([null, 9, 10, 'A', 'B', 'a']);
    expect(await sorted(plain, 'name', 'asc', false)).toEqual([null, 'Alpha', 'Gamma', 'alpha', 'beta', 'gamma']);
  });
});

/** The `name` of a record's value. */
const nameOf = (value: DataRecord['value']): unknown => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value['name'] : undefined);

describe('lists and records sort text without regard to case (every test driver)', () => {
  const stores: HubStore[] = [];
  afterEach(async () => { for (const store of stores.splice(0)) await store.close(); });
  async function store(): Promise<HubStore> {
    const opened = await openTestStore();
    stores.push(opened);
    return opened;
  }

  it('orders a list on a text column folded, and pages by offset through that order', async () => {
    const s = await store();
    const names = ['bob', 'Ada', 'cal', 'ada', 'Bob', 'Dot'];
    for (const [i, name] of names.entries()) {
      const actor: Actor = { id: ActorId.parse(`act_${i}`), kind: 'user', name, email: `${i}@x`, role: 'member', about: '', createdAt: i, disabled: false };
      await s.table('actors').insert(actor);
    }
    const page = async (dir: 'asc' | 'desc', offset: number, limit: number) => (await s.lists.find({ table: 'actors', fields: USER_COLUMNS, filters: [], sort: [{ field: 'name', dir }], offset, limit, count: false })).items.map((row) => row.name);
    expect(await page('asc', 0, 10)).toEqual(['Ada', 'ada', 'Bob', 'bob', 'cal', 'Dot']);
    expect(await page('desc', 0, 10)).toEqual(['Dot', 'cal', 'bob', 'Bob', 'ada', 'Ada']);
    expect([...await page('asc', 0, 3), ...await page('asc', 3, 3)]).toEqual(await page('asc', 0, 10));
    // a number sorts as a number
    const byTime = (await s.lists.find({ table: 'actors', fields: USER_COLUMNS, filters: [], sort: [{ field: 'createdAt', dir: 'desc' }], offset: 0, limit: 10, count: false })).items.map((row) => row.createdAt);
    expect(byTime).toEqual([5, 4, 3, 2, 1, 0]);
  });

  it('orders records on a field of their value folded', async () => {
    const s = await store();
    const type = QualifiedName.parse('notes/Note');
    const values: Array<string | number> = ['pear', 'Apple', 'apple', 'Banana', 7];
    for (const [i, name] of values.entries()) {
      const record: DataRecord = { id: IDS.record.parse(`rec_${i}`), type, value: { name }, title: String(name), version: 1, createdAt: i, updatedAt: i };
      await s.table('records').insert(record);
    }
    const found = await s.recordQueries.find({ type, filters: [], sort: [{ field: 'name', dir: 'asc' }], offset: 0, limit: 10 });
    expect(found.items.map((record) => nameOf(record.value)).filter((name) => typeof name === 'string')).toEqual(['Apple', 'apple', 'Banana', 'pear']);
  });
});
