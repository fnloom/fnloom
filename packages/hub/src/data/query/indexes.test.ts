/**
 * The hub data query finds its rows through the record indexes (`store/record-indexes.ts`): the SQL the engine emits
 * for a filter on a field a system lists (`records.indexes`) and for a join over a declared ref is the indexed
 * expression, so SQLite's plan reads the index, not every record of the type. A driver whose data query reads a field
 * with other SQL (`StoreSql.queryIndexValue`) gets that indexed too. Fields are read with the driver's SQL
 * (`StoreSql.queryValueText`); on Postgres a comparison of a number, bool, date or timestamp field with a bound value is
 * written on the indexes' reads (`compare.ts`), while the field's value stays typed for arithmetic and sorts. Every kind
 * reads, filters and sorts alike on each store (fnloom Enterprise runs these on Postgres too), mixed values, nulls and a
 * NUL character included.
 */
import { ActorId, Json, QualifiedName, SystemName, type SearchHit } from '@fnloom/core';
import { g, manifestOf, system, type } from '@fnloom/sdk';
import Database from 'better-sqlite3';
import { sql } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { openScope } from '../../access/index.ts';
import { StoreCatalog } from '../../catalog/catalog.ts';
import { tempDir, testDriver } from '../../store/fixtures.ts';
import { syncRecordIndexes } from '../../store/record-indexes.ts';
import { openKysely } from '../../store/sqlite-connection.ts';
import { SQLITE_SQL } from '../../store/sqlite-sql.ts';
import { memoryLog, RecordingBus, testStore } from '../../testing.ts';
import { dataEnv } from '../env.ts';
import type { DataAsker } from '../index.ts';
import { RecordIndexSync } from '../indexes.ts';
import { StoreDataService } from '../service.ts';
import { recordsEngine, type FieldReads } from './engine.ts';
import { DataQueryService } from './service.ts';

const BOARD = QualifiedName.parse('work/Board');
const TASK = QualifiedName.parse('work/Task');
const BOSS = ActorId.parse('act_boss');

const work = system('work', { description: 'Tasks on boards.' }).with({
  types: {
    Board: type({ description: 'A board.', shape: g.obj({ name: g.text() }), display: { label: 'Board', title: 'name' }, records: { shape: 'table', owner: 'shared' } }),
    Task: type({
      description: 'A task on a board.',
      shape: g.obj({ title: g.text(), board: g.text(), state: g.text(), points: g.num() }),
      display: { label: 'Task', title: 'title' },
      records: { shape: 'table', owner: 'shared', indexes: ['state', 'points'], refs: { board: { to: BOARD, inverse: 'tasks' } } },
    }),
    // a field of every kind, each optional and listed (so indexed)
    Entry: type({
      description: 'An entry of every kind of field.',
      shape: g.obj({ label: g.text(), amount: g.optional(g.num()), done: g.optional(g.bool()), day: g.optional(g.date()), at: g.optional(g.timestamp()) }),
      display: { label: 'Entry', title: 'label' },
      records: { shape: 'table', owner: 'shared', indexes: ['amount', 'done', 'day', 'at'] },
    }),
  },
});

const sqlite = testDriver().name === 'sqlite';
const dir = tempDir();
afterAll(() => { dir.dispose(); });

const ref = (source: string, field: string) => ({ kind: 'field-ref', source, field });
const Detail = z.object({ detail: z.string() });

/** A hub on a SQLite file with the work system's types, its record indexes made, and a board of three tasks. */
async function world(file: string) {
  const store = await testStore({ file });
  const bus = new RecordingBus();
  const catalog = new StoreCatalog({ store, bus, log: memoryLog().log, clock: () => 1, describer: { describe: () => Promise.resolve({ problems: [] }) } });
  expect((await catalog.importManifest(await manifestOf(work, { version: '1.0.0', resources: false }))).refused).toEqual([]);
  await new RecordIndexSync({ catalog, store, bus, log: memoryLog().log }).sync();
  let now = 100;
  let counter = 0;
  const settings = dataEnv.parse();
  const search = () => ({ search: (): Promise<SearchHit[]> => Promise.resolve([]) });
  const data = new StoreDataService({
    store, catalog, settings, clock: () => ++now, random: () => String(++counter).padStart(6, '0'),
    indexer: () => ({ upsert: () => Promise.resolve(), remove: () => Promise.resolve() }), search,
  });
  const boss: DataAsker = { actor: BOSS, access: openScope(BOSS), system: SystemName.parse('work') };
  const board = await data.save({ type: BOARD, value: { name: 'Launch' } }, boss);
  for (const [title, state, points] of [['Alpha', 'open', 1], ['Bravo', 'done', 3], ['Charlie', 'open', 5]] as const) {
    await data.save({ type: TASK, value: { title, board: board.id, state, points } }, boss);
  }
  const query = new DataQueryService({ store, catalog, search, settings, limits: () => Promise.resolve({ timeLimit: 10, costLimit: 1_000_000, typesBudget: 50_000 }), clock: () => Date.now() });
  return { store, query, boss, catalog, data };
}

describe.runIf(sqlite)('the hub data query on the record indexes', () => {
  it('filters on a listed field and joins over a declared ref (both ways) through their indexes', async () => {
    const file = dir.file('query-indexes.db');
    const { store, query, boss } = await world(file);
    const engine = await query.engineFor(boss);
    const db = new Database(file, { readonly: true });
    /** The engine's SQL for a query, SQLite's plan for it, and its rows. */
    const planOf = async (def: unknown, args: Record<string, Json> = {}) => {
      const compiled = query.compile(engine, { query: Json.parse(def) });
      if (!('query' in compiled)) throw new Error(compiled.problems.join(' '));
      const plan = query.plan(engine, compiled, args, []);
      const steps = db.prepare(`explain query plan ${plan.sql}`).all(...plan.params).map((row) => Detail.parse(row).detail).join(' | ');
      return { sql: plan.sql, steps, rows: (await query.read(engine, compiled, args, [], boss)).table.rows };
    };
    try {
      // (a) a filter on a field the system lists: the index's (type, value) range, not the type's every record
      const open = await planOf({
        kind: 'select', fields: [{ expr: ref('work.Task', 'title'), as: 'title' }], from: { kind: 'type', type: 'work.Task' },
        where: [{ kind: 'comparison', op: '=', left: ref('work.Task', 'state'), right: { kind: 'param', name: 'state' } }],
        order: [{ expr: ref('work.Task', 'title'), dir: 'asc' }],
      }, { state: 'open' });
      expect(open.rows).toEqual([['Alpha'], ['Charlie']]);
      expect(open.steps).toMatch(/SEARCH work\.Task USING INDEX ixr_records__type__value\.state_\w+ \(type=\? AND <expr>=\?\)/);
      const big = await planOf({
        kind: 'select', fields: [{ expr: ref('work.Task', 'title'), as: 'title' }], from: { kind: 'type', type: 'work.Task' },
        where: [{ kind: 'comparison', op: '>', left: ref('work.Task', 'points'), right: { kind: 'literal', value: 2 } }],
        order: [{ expr: ref('work.Task', 'title'), dir: 'asc' }],
      });
      expect(big.rows).toEqual([['Bravo'], ['Charlie']]);
      expect(big.steps).toMatch(/SEARCH work\.Task USING INDEX ixr_records__type__value\.points_\w+ \(type=\? AND <expr>>\?\)/);
      // (b) a join over a declared ref from the board's side (its has-many; a left join keeps the boards first, as the
      // planner does for a few boards of many tasks): each board's tasks found by the ref's index
      const perBoard = await planOf({
        kind: 'select', fields: [{ expr: ref('work.Board', 'name'), as: 'board' }, { expr: { kind: 'aggregate', function: 'count', args: {} }, as: 'tasks' }],
        from: { kind: 'type', type: 'work.Board' }, joins: [{ on: { kind: 'relation', source: 'work.Board', field: 'tasks', as: 'task' }, joinType: 'left' }],
        groupBy: [ref('work.Board', 'name')],
      });
      expect(perBoard.rows).toEqual([['Launch', 3]]);
      expect(perBoard.steps).toMatch(/SEARCH task USING (COVERING )?INDEX ixr_records__type__value\.board_\w+ \(type=\? AND <expr>=\?\)/);
      // from the ref's side (a left join keeps the tasks first): each task's board found by its id
      const boardOf = await planOf({
        kind: 'select', fields: [{ expr: ref('work.Task', 'title'), as: 'title' }, { expr: ref('board', 'name'), as: 'board' }],
        from: { kind: 'type', type: 'work.Task' }, joins: [{ on: { kind: 'relation', source: 'work.Task', field: 'board_record', as: 'board' }, joinType: 'left' }],
        where: [{ kind: 'comparison', op: '=', left: ref('work.Task', 'state'), right: { kind: 'literal', value: 'done' } }],
      });
      expect(boardOf.rows).toEqual([['Bravo', 'Launch']]);
      expect(boardOf.steps).toMatch(/SEARCH board USING INDEX sqlite_autoindex_records_1 \(_key=\?\)/);
      // a lookup by id reads the primary key too
      const ids = await planOf({
        kind: 'select', fields: [{ expr: ref('work.Task', 'id'), as: 'id' }], from: { kind: 'type', type: 'work.Task' },
        where: [{ kind: 'comparison', op: '=', left: ref('work.Task', 'title'), right: { kind: 'literal', value: 'Bravo' } }],
      });
      const one = await planOf({
        kind: 'select', fields: [{ expr: ref('work.Task', 'title'), as: 'title' }], from: { kind: 'type', type: 'work.Task' },
        where: [{ kind: 'comparison', op: '=', left: ref('work.Task', 'id'), right: { kind: 'param', name: 'id' } }],
      }, { id: ids.rows[0]?.[0] ?? null });
      expect(one.rows).toEqual([['Bravo']]);
      expect(one.steps).toMatch(/SEARCH work\.Task USING INDEX sqlite_autoindex_records_1 \(_key=\?\)/);
      for (const steps of [open.steps, big.steps, perBoard.steps, boardOf.steps, one.steps])expect(steps).not.toMatch(/SCAN (work\.Task|task|board)\b/);
    } finally {
      db.close();
      await store.close();
    }
  });

  it('indexes the data query\'s own read of a field too, where the driver writes it otherwise', async () => {
    const file = dir.file('query-value.db');
    const { store } = await world(file);
    await store.close();
    const db = new Database(file);
    const kysely = openKysely(db);
    try {
      // a driver whose data query reads a field another way (here SQLite's `->>`, standing in for Postgres' `#>>`)
      const dialect = { ...SQLITE_SQL, queryIndexValue: (column: string, path: readonly string[]) => sql`(${sql.ref(column)} ->> ${sql.lit(`$.${path.join('.')}`)})` };
      const change = await syncRecordIndexes(kysely, dialect, [{ field: 'state', list: false }]);
      expect(change.created.map((name) => name.replace(/_[0-9a-f]{8}$/, ''))).toEqual(['ixr_records__query__value.state']);
      const steps = db.prepare(`explain query plan select id from records where type = ? and (value ->> '$.state') = ?`).all(TASK, 'open').map((row) => Detail.parse(row).detail).join(' | ');
      expect(steps).toMatch(/USING INDEX ixr_records__query__value\.state_/);
    } finally {
      await kysely.destroy();
      if (db.open) db.close();
    }
  });
});

const ENTRY = QualifiedName.parse('work/Entry');

describe('the hub data query reads every kind of field on the store\'s own SQL', () => {
  it('filters and sorts numbers, bools, dates, timestamps and text alike, with mixed values, nulls and a NUL', async () => {
    const { store, query, boss, data } = await world(dir.file('kinds.db'));
    try {
      for (const value of [
        { label: 'a', amount: 2.5, done: true, day: '2026-01-05', at: '2026-01-05T10:00:00.000Z' },
        { label: 'b', amount: 10, done: false, day: '2026-02-01', at: '2026-01-05T09:00:00.000Z' },
        // a NUL in a text field: Postgres reads it as U+FFFD, and every other read of the table still works
        { label: 'c\u0000d', amount: -1, day: '2025-12-31', at: '2025-12-31T23:59:59.999Z' },
        { label: 'e' },
        { label: 'f', amount: 100, done: false },
      ]) await data.save({ type: ENTRY, value }, boss);
      const engine = await query.engineFor(boss);
      /** The labels (first letter) a query over the entries answers, in its order. */
      const labels = async (where: unknown[], args: Record<string, Json> = {}, order: unknown[] = []): Promise<string[]> => {
        const compiled = query.compile(engine, { query: Json.parse({ kind: 'select', fields: [{ expr: ref('work.Entry', 'label'), as: 'label' }], from: { kind: 'type', type: 'work.Entry' }, where, order }) });
        if (!('query' in compiled)) throw new Error(compiled.problems.join(' '));
        return (await query.read(engine, compiled, args, [], boss)).table.rows.map((row) => (typeof row[0] === 'string' ? row[0] : JSON.stringify(row[0])).slice(0, 1));
      };
      const sorted = async (where: unknown[], args: Record<string, Json> = {}): Promise<string[]> => (await labels(where, args)).sort();
      const field = (name: string) => ref('work.Entry', name);
      const cmp = (op: string, name: string, right: unknown) => ({ kind: 'comparison', op, left: field(name), right });
      const lit = (value: Json) => ({ kind: 'literal', value });
      const param = (name: string) => ({ kind: 'param', name });
      // numbers compare as numbers (10 > 2.5, -1 < 0), with literals and params, in lists and ranges
      expect(await sorted([cmp('>', 'amount', lit(2))])).toEqual(['a', 'b', 'f']);
      expect(await sorted([cmp('=', 'amount', param('n'))], { n: 2.5 })).toEqual(['a']);
      expect(await sorted([cmp('<', 'amount', lit(0))])).toEqual(['c']);
      expect(await sorted([{ kind: 'in', value: field('amount'), in: [lit(10), lit(100)] }])).toEqual(['b', 'f']);
      expect(await sorted([{ kind: 'between', value: field('amount'), lower: lit(0), upper: lit(10) }])).toEqual(['a', 'b']);
      expect(await sorted([cmp('<>', 'amount', lit(10))])).toEqual(['a', 'c', 'f']);
      // and the value is still a number: arithmetic and sums
      const sums = query.compile(engine, { query: Json.parse({ kind: 'select', fields: [{ expr: { kind: 'aggregate', function: 'sum', args: { value: { kind: 'binary', op: '*', left: field('amount'), right: lit(2) } } }, as: 'total' }], from: { kind: 'type', type: 'work.Entry' } }) });
      if (!('query' in sums)) throw new Error(sums.problems.join(' '));
      expect(Number((await query.read(engine, sums, {}, [], boss)).table.rows[0]?.[0])).toBe(223);
      // bools
      expect(await sorted([cmp('=', 'done', lit(true))])).toEqual(['a']);
      expect(await sorted([cmp('=', 'done', param('done'))], { done: false })).toEqual(['b', 'f']);
      // dates and timestamps, by params
      expect(await sorted([cmp('=', 'day', param('day'))], { day: '2026-01-05' })).toEqual(['a']);
      expect(await sorted([cmp('<', 'day', param('day'))], { day: '2026-01-06' })).toEqual(['a', 'c']);
      expect(await sorted([cmp('>=', 'at', param('at'))], { at: '2026-01-05T09:30:00.000Z' })).toEqual(['a']);
      expect(await sorted([{ kind: 'between', value: field('at'), lower: param('from'), upper: param('to') }], { from: '2026-01-01T00:00:00.000Z', to: '2026-01-05T09:00:00.000Z' })).toEqual(['b']);
      // text, the NUL one included
      expect(await sorted([cmp('>', 'label', lit('b'))])).toEqual(['c', 'e', 'f']);
      // sorts, each way: a null is at one end (its end is the dialect's), the rest in the kind's order
      const ends = (rows: string[], nulls: readonly string[]): string[] => {
        const kept = rows.filter((label) => !nulls.includes(label));
        const atStart = rows.slice(0, nulls.length).sort();
        const atEnd = rows.slice(rows.length - nulls.length).sort();
        expect(nulls.length === 0 || atStart.join() === [...nulls].sort().join() || atEnd.join() === [...nulls].sort().join()).toBe(true);
        return kept;
      };
      const by = (name: string, dir: 'asc' | 'desc') => labels([], {}, [{ expr: field(name), dir }]);
      expect(ends(await by('amount', 'asc'), ['e'])).toEqual(['c', 'a', 'b', 'f']);
      expect(ends(await by('amount', 'desc'), ['e'])).toEqual(['f', 'b', 'a', 'c']);
      expect(ends(await by('done', 'asc'), ['c', 'e']).slice(-1)).toEqual(['a']);
      expect(ends(await by('day', 'asc'), ['e', 'f'])).toEqual(['c', 'a', 'b']);
      expect(ends(await by('day', 'desc'), ['e', 'f'])).toEqual(['b', 'a', 'c']);
      expect(ends(await by('at', 'asc'), ['e', 'f'])).toEqual(['c', 'b', 'a']);
      expect(await by('label', 'asc')).toEqual(['a', 'b', 'c', 'e', 'f']);
      expect(await by('label', 'desc')).toEqual(['f', 'e', 'c', 'b', 'a']);
    } finally {
      await store.close();
    }
  });
});

describe('the hub data query\'s SQL on Postgres', () => {
  /** Postgres' engine over the work system's types, with these reads of a field, and its SQL for a query. */
  async function sqlOf(reads: FieldReads | undefined, where: unknown[], args: Record<string, Json> = {}, fields: unknown[] = [{ expr: ref('work.Entry', 'label'), as: 'label' }]) {
    const { store, query, catalog } = await world(':memory:');
    try {
      const types = await Promise.all([BOARD, TASK, ENTRY].map(async (name) => {
        const type = await catalog.type(name);
        if (type?.records === undefined) throw new Error(`no stored type ${name}`);
        return { type: { ...type, records: type.records }, count: 1000, ownOnly: false };
      }));
      const engine = recordsEngine(types, { dialect: 'postgres', actor: BOSS, ...(reads === undefined ? {} : { reads }) });
      const compiled = query.compile(engine, { query: Json.parse({ kind: 'select', fields, from: { kind: 'type', type: 'work.Entry' }, where }) });
      if (!('query' in compiled)) throw new Error(compiled.problems.join(' '));
      const plan = query.plan(engine, compiled, args, []);
      return { sql: plan.sql.replace(/\s+/g, ' '), params: plan.params };
    } finally {
      await store.close();
    }
  }
  // the driver's reads, written so the SQL shows which one was used where
  const reads: FieldReads = { queryValueText: (column, path) => `TEXT(${column}, ${path.join('.')})`, queryValueJson: (column, path) => `JSON(${column}, ${path.join('.')})` };
  const field = (name: string) => ref('work.Entry', name);
  const cmp = (op: string, name: string, right: unknown) => ({ kind: 'comparison', op, left: field(name), right });

  it('reads a field with the driver\'s text read, typed, and compares a number, bool, date or timestamp with a bound value on the indexes\' reads', async () => {
    const text = await sqlOf(reads, [cmp('=', 'label', { kind: 'literal', value: 'a' })]);
    expect(text.sql).toContain('TEXT("work.Entry"."value", label) = $');
    const number = await sqlOf(reads, [cmp('>', 'amount', { kind: 'param', name: 'n' })], { n: 2 }, [{ expr: { kind: 'binary', op: '*', left: field('amount'), right: { kind: 'literal', value: 2 } }, as: 'twice' }]);
    // compared as jsonb, the bound number made jsonb; the value itself is a number (arithmetic)
    expect(number.sql).toMatch(/JSON\("work\.Entry"\."value", amount\) > to_jsonb\(CAST\(\$\d+ AS numeric\)\)/);
    expect(number.sql).toMatch(/\(\(TEXT\("work\.Entry"\."value", amount\)\)::numeric \* \$\d+\)/);
    const listed = await sqlOf(reads, [{ kind: 'in', value: field('amount'), in: [{ kind: 'literal', value: 1 }, { kind: 'literal', value: 2 }] }, { kind: 'between', value: field('done'), lower: { kind: 'literal', value: false }, upper: { kind: 'literal', value: true } }]);
    expect(listed.sql).toMatch(/JSON\("work\.Entry"\."value", amount\) IN \(to_jsonb\(CAST\(\$\d+ AS numeric\)\), to_jsonb\(CAST\(\$\d+ AS numeric\)\)\)/);
    expect(listed.sql).toMatch(/JSON\("work\.Entry"\."value", done\) BETWEEN to_jsonb\(CAST\(\$\d+ AS boolean\)\) AND to_jsonb\(CAST\(\$\d+ AS boolean\)\)/);
    // a date and a timestamp as their text, the timestamp written as a stored one is
    const times = await sqlOf(reads, [cmp('=', 'day', { kind: 'param', name: 'day' }), cmp('>=', 'at', { kind: 'param', name: 'at' })], { day: '2026-01-05', at: '2026-01-05T09:30:00Z' });
    expect(times.sql).toMatch(/\(TEXT\("work\.Entry"\."value", day\)\) = \$\d+/);
    expect(times.sql).toMatch(/\(TEXT\("work\.Entry"\."value", at\)\) >= \$\d+/);
    expect(times.params).toEqual(expect.arrayContaining(['2026-01-05', '2026-01-05T09:30:00.000Z']));
    // a value that isn't one the read compares with (a date with a time), or a field on both sides, compares typed
    const typed = await sqlOf(reads, [cmp('=', 'day', { kind: 'param', name: 'day' }), cmp('<', 'amount', field('amount'))], { day: '2026-01-05T10:00:00Z' });
    expect(typed.sql).toMatch(/\(TEXT\("work\.Entry"\."value", day\)\)::date = \$\d+/);
    expect(typed.sql).toContain('(TEXT("work.Entry"."value", amount))::numeric < (TEXT("work.Entry"."value", amount))::numeric');
  });

  it('reads a field its own way on a driver without the reads', async () => {
    const { sql } = await sqlOf(undefined, [cmp('=', 'label', { kind: 'literal', value: 'a' }), cmp('>', 'amount', { kind: 'literal', value: 2 })]);
    expect(sql).toContain(`(("work.Entry"."value")::jsonb #>> '{label}') = $`);
    expect(sql).toContain(`((("work.Entry"."value")::jsonb #>> '{amount}'))::numeric > $`);
  });
});
