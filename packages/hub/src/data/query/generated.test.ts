/**
 * Generated fns over the hub's own records (`generated.ts`) on a real store: the stored types read back as tables,
 * `@aeye/query`'s `tableFns` offering the hub's ops (capped, no writes by conditions), each query renamed to join over
 * the hub's relations (`board` joins as `board_record`) and run through the data query: a page, counts, a parent's
 * children, counts per parent and a derived count; and what a generated write does to one record.
 */
import { ActorId, QualifiedName, type Json, type Manifest, type SearchHit, type TypeDecl } from '@fnloom/core';
import { GENERATED_FNS_CAP } from '@fnloom/sdk/query';
import { describe, expect, it } from 'vitest';
import { openScope } from '../../access/index.ts';
import { StoreCatalog } from '../../catalog/catalog.ts';
import { manifestFor, shop } from '../../catalog/fixtures.ts';
import { memoryLog, RecordingBus, testStore } from '../../testing.ts';
import { testDriver } from '../../store/fixtures.ts';
import { sqliteDriver } from '../../store/sqlite.ts';
import { dataEnv } from '../env.ts';
import type { DataAsker } from '../index.ts';
import { StoreDataService } from '../service.ts';
import { generatedPayload, offeredFns, rebuiltFn, setPath, specsOf, typeHash, writeOf, type GeneratingType } from './generated.ts';
import { DataQueryService, type QuerySource } from './service.ts';

const NOTE = QualifiedName.parse('shop/Note');
const BOARD = QualifiedName.parse('shop/Board');
const ANN = ActorId.parse('act_ann');

/** Notes on boards (a declared ref with its inverse), with a nested estimate. */
const TYPES: TypeDecl[] = [
  {
    name: 'Note', description: 'A note someone keeps.', display: { label: 'Note', title: 'title' }, methods: [],
    def: {
      name: 'obj', props: {
        title: { type: { name: 'text' } }, stars: { type: { name: 'num' } }, done: { type: { name: 'bool' } },
        board: { type: { name: 'optional', generic: { T: { name: 'text' } } } },
        estimate: { type: { name: 'optional', generic: { T: { name: 'obj', props: { time: { type: { name: 'num' } } } } } } },
      },
    },
    records: { shape: 'table', owner: 'shared', search: { text: ['title'], embed: false }, refs: { board: { to: BOARD, inverse: 'notes' } } },
  },
  {
    name: 'Board', description: 'A board notes are pinned on.', display: { label: 'Board', title: 'name' }, methods: [],
    def: { name: 'obj', props: { name: { type: { name: 'text' } } } },
    records: { shape: 'table', owner: 'shared', search: { text: ['name'], embed: false } },
  },
];

async function world() {
  const store = await testStore();
  const catalog = new StoreCatalog({ store, bus: new RecordingBus(), log: memoryLog().log, clock: () => 1, describer: { describe: () => Promise.resolve({ problems: [] }) } });
  const base = await manifestFor(shop);
  const manifest: Manifest = { ...base, types: [...base.types, ...TYPES] };
  expect((await catalog.importManifest(manifest)).refused).toEqual([]);
  let now = 100;
  let counter = 0;
  const settings = dataEnv.parse();
  const search = () => ({ search: (): Promise<SearchHit[]> => Promise.resolve([]) });
  const data = new StoreDataService({
    store, catalog, settings, clock: () => ++now, random: () => String(++counter).padStart(6, '0'),
    indexer: () => ({ upsert: () => Promise.resolve(), remove: () => Promise.resolve() }), search,
  });
  const query = new DataQueryService({ store, catalog, search, settings, limits: () => Promise.resolve({ timeLimit: 10, costLimit: 1_000_000, typesBudget: 50_000 }), clock: () => Date.now() });
  const ann: DataAsker = { actor: ANN, access: openScope(ANN) };
  const board = await data.save({ type: BOARD, value: { name: 'Launch' } }, ann);
  await data.save({ type: BOARD, value: { name: 'Later' } }, ann);
  for (const [title, stars, done] of [['Alpha', 1, false], ['Bravo', 5, true], ['Charlie', 3, false]] as const) {
    await data.save({ type: NOTE, value: { title, stars, done, board: board.id, estimate: { time: stars * 2 } } }, ann);
  }
  const source = await query.sourceFor(ann, 'hub');
  if (source === undefined) throw new Error('no hub source');
  const set = specsOf([...source.types.values()].map((type) => type.generating));
  return { query, ann, board, source, set };
}

/** The rows a generated read fn gives with these args. */
async function run(query: DataQueryService, source: QuerySource, asker: DataAsker, payload: ReturnType<typeof generatedPayload>, args: Record<string, Json> = {}): Promise<Json[][]> {
  const compiled = query.compile(source, payload);
  if (!('query' in compiled)) throw new Error(compiled.problems.join(' '));
  return (await query.read(source, compiled, args, [], asker)).table.rows;
}

describe('generated fns over the hub\'s records', () => {
  it('reads the stored types back as tables: the record\'s own columns filled by the hub, each ref a foreign key', async () => {
    const { set } = await world();
    const note = set.specs.find((spec) => spec.name === 'shop.Note');
    expect(note?.primaryKey).toEqual(['id']);
    expect(note?.foreignKeys).toEqual([{ columns: ['board'], table: 'shop.Board', references: ['id'] }]);
    expect(note?.columns.find((column) => column.name === 'id')).toMatchObject({ generated: true });
    expect(note?.columns.find((column) => column.name === 'estimate.time')).toMatchObject({ type: { kind: 'decimal' } });
    expect(set.joins.get('shop.Note')?.get('board')).toBe('board_record');
  });

  it('reads a system\'s relation field, which holds the key itself, as its own column and foreign key', () => {
    // a database's projects.owner_id read as the relation owner (`owner` → `owner`)
    const owners: GeneratingType = { name: 'owners', def: { name: 'owners', identity: 'id', count: 1, fields: [{ name: 'id', type: { kind: 'number', whole: true } }, { name: 'name', type: { kind: 'text' } }] }, filled: new Set<string>(), joins: new Map<string, string>() };
    const projects: GeneratingType = {
      name: 'projects', filled: new Set<string>(), joins: new Map([['owner', 'owner']]),
      def: { name: 'projects', identity: 'id', count: 1, fields: [{ name: 'id', type: { kind: 'number', whole: true } }, { name: 'owner', type: { kind: 'relation', to: 'owners', count: 1 } }] },
    };
    const set = specsOf([owners, projects]);
    const spec = set.specs.find((one) => one.name === 'projects');
    expect(spec?.columns.find((column) => column.name === 'owner')).toMatchObject({ type: { kind: 'integer' } });
    expect(spec?.foreignKeys).toEqual([{ columns: ['owner'], table: 'owners', references: ['id'] }]);
    expect(set.joins.get('projects')?.get('owner')).toBe('owner');
    const names = offeredFns('owners', set, { page: 20, max: 100 }).fns.map((fn) => fn.name);
    expect(names).toContain('projectCount');
  });

  it('offers the hub\'s ops, capped, and never a write by conditions', async () => {
    const { query, set } = await world();
    const notes = offeredFns('shop.Note', set, query.pages);
    const names = notes.fns.map((fn) => fn.name);
    expect(names).toEqual(expect.arrayContaining(['selectPage', 'selectOne', 'create', 'update', 'remove', 'setBoard', 'countByDone', 'countByBoard', 'starsStats']));
    expect(names).not.toContain('updateWhere');
    expect(names).not.toContain('removeWhere');
    expect(notes.fns.length).toBeLessThanOrEqual(GENERATED_FNS_CAP);
    const boards = offeredFns('shop.Board', set, query.pages).fns.map((fn) => fn.name);
    expect(boards).toEqual(expect.arrayContaining(['shopNoteOfBoard', 'shopNoteCountPerShopBoard', 'shopNoteCount']));
  });

  it('joins over the hub\'s relations and reads: a page, counts by a field, a board\'s notes, counts per board, a derived count', async () => {
    const { query, ann, board, source, set } = await world();
    const pages = query.pages;
    const of = (type: string, name: string) => {
      const fn = offeredFns(type, set, pages).fns.find((one) => one.name === name);
      if (fn === undefined) throw new Error(`no ${name}`);
      return generatedPayload('hub', fn, set, typeHash(type, set), {});
    };
    const page = of('shop.Note', 'selectPage');
    // the relation the generator named by its column joins as the hub's relation
    expect(JSON.stringify(page.query)).toContain('"field":"board_record"');
    expect((await run(query, source, ann, page)).length).toBe(3);
    // SQLite reads a JSON bool as 0 or 1; another test driver (Postgres) as a bool
    const flag = (value: boolean): Json => (testDriver() === sqliteDriver ? Number(value) : value);
    expect(await run(query, source, ann, of('shop.Note', 'countByDone'), {})).toEqual(expect.arrayContaining([[flag(false), 2], [flag(true), 1]]));
    expect((await run(query, source, ann, of('shop.Board', 'shopNoteOfBoard'), { board: board.id })).length).toBe(3);
    const perBoard = await run(query, source, ann, of('shop.Board', 'shopNoteCountPerShopBoard'));
    expect(perBoard.flat()).toEqual(expect.arrayContaining(['Launch', 3, 'Later', 0]));
    const counted = await run(query, source, ann, of('shop.Board', 'shopNoteCount'), { id: board.id });
    expect(counted[0]).toContain(3);
  });

  it('rebuilds a fn from its op over the types as they are, and says why one no longer fits', async () => {
    const { query, set } = await world();
    const fn = rebuiltFn({ kind: 'countBy', table: 'shop.Note', column: 'done' }, set, query.pages);
    expect('problem' in fn ? fn.problem : fn.name).toBe('countByDone');
    const gone = rebuiltFn({ kind: 'countBy', table: 'shop.Note', column: 'colour' }, set, query.pages);
    expect(gone).toHaveProperty('problem');
  });

  it('reads what a generated write does to one record off its query', async () => {
    const { query, set } = await world();
    const fns = offeredFns('shop.Note', set, query.pages).fns;
    const write = (name: string) => writeOf(fns.find((fn) => fn.name === name)?.query, 'id');
    const create = write('create');
    expect(create?.kind).toBe('create');
    expect(create?.kind === 'create' ? [...create.fields.keys()] : []).toEqual(expect.arrayContaining(['title', 'stars', 'done', 'board', 'estimate.time']));
    expect(write('update')).toMatchObject({ kind: 'update', id: 'id' });
    expect(write('setBoard')).toMatchObject({ kind: 'update', id: 'id' });
    expect(write('remove')).toEqual({ kind: 'remove', id: 'id' });
    expect(setPath({ title: 'A', estimate: { time: 1, unit: 'h' } }, 'estimate.time', 3)).toEqual({ title: 'A', estimate: { time: 3, unit: 'h' } });
  });
});
