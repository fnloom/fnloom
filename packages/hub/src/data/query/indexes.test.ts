/**
 * The hub data query finds its rows through the record indexes (`store/record-indexes.ts`): the SQL the engine emits
 * for a filter on a field a system lists (`records.indexes`) and for a join over a declared ref is the indexed
 * expression, so SQLite's plan reads the index, not every record of the type. A driver whose data query reads a field
 * with other SQL (`StoreSql.queryIndexValue`) gets that indexed too.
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
  return { store, query, boss };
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
