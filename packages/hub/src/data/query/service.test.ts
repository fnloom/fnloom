/**
 * The hub data query over a real store: one test per access path (a type's audience, a person-owned type, an admin,
 * a system reading its own types outside a run, a join to a type the asker can't see, which can't be written at all),
 * the owner filter on every occurrence of a person-owned type (joins too), read only, the time and cost limits, text
 * search through the hub's own index, rows that open as records, stale saved queries, unindexed joins, the `types`
 * answer over hub data and databases, and the seam declared refs plug into.
 */
import { ActorId, IDS, Json, QualifiedName, SystemName, type Manifest, type RecordsQueryEffective, type SearchHit, type TypeDecl } from '@fnloom/core';
import type { QueryPayload } from '@fnloom/sdk/query';
import { describe, expect, it } from 'vitest';
import { letsIn } from '../../access/scope.ts';
import { openScope, type AccessScope } from '../../access/index.ts';
import { StoreCatalog } from '../../catalog/catalog.ts';
import { manifestFor, shop } from '../../catalog/fixtures.ts';
import { memoryLog, RecordingBus, testStore } from '../../testing.ts';
import { dataEnv } from '../env.ts';
import type { DataAsker } from '../index.ts';
import { StoreDataService } from '../service.ts';
import type { LinkService, SystemConnection } from '../../link/index.ts';
import { QUERY_FEATURE, type QueryRunRequest, type QueryValidateRequest } from '@fnloom/core';
import { acting, type ActingPerson } from '../../store/acting.ts';
import { DataQueryService, readsAsHub } from './service.ts';

const NOTE = QualifiedName.parse('shop/Note');
const BOARD = QualifiedName.parse('shop/Board');
const SECRET = QualifiedName.parse('shop/Secret');
const PREFS = QualifiedName.parse('shop/Prefs');
const ANN = ActorId.parse('act_ann');
const BEN = ActorId.parse('act_ben');
const BOSS = ActorId.parse('act_boss');
const SHOP_ACTOR = ActorId.parse('act_shop');

/** A member's scope: sees a type only as its audience lets them in (no audience: everyone), and is no admin. */
const member = (actor: ActorId): AccessScope => ({
  ...openScope(actor), admin: false,
  seesType: (type) => type.audience === undefined || letsIn(type.audience, actor, new Set()),
});

const ref = (source: string, field: string) => ({ kind: 'field-ref', source, field });

/** The stored types of the shop: notes on boards, a secret only admins see, and each person's own preferences. */
const TYPES: TypeDecl[] = [
  {
    name: 'Note', description: 'A note someone keeps.', display: { label: 'Note', title: 'title' }, methods: [],
    def: {
      name: 'obj', props: {
        title: { type: { name: 'text' } }, body: { type: { name: 'text' } }, stars: { type: { name: 'num' } }, done: { type: { name: 'bool' } },
        board: { type: { name: 'optional', generic: { T: { name: 'text' } } }, docs: 'The board it is on (a board record id).' },
        secret: { type: { name: 'optional', generic: { T: { name: 'text' } } }, docs: 'A secret it names (a secret record id).' },
        estimate: { type: { name: 'optional', generic: { T: { name: 'obj', props: { time: { type: { name: 'num' } } } } } } },
      },
    },
    // declared refs: a note is on a board (each board has its notes), and may name a secret only admins see
    records: { shape: 'table', owner: 'shared', search: { text: ['title', 'body'], embed: false }, refs: { board: { to: BOARD, inverse: 'notes' }, secret: { to: SECRET } } },
  },
  {
    name: 'Board', description: 'A board notes are pinned on.', display: { label: 'Board', title: 'name' }, methods: [],
    def: { name: 'obj', props: { name: { type: { name: 'text' } } } },
    records: { shape: 'table', owner: 'shared', search: { text: ['name'], embed: false } },
  },
  {
    name: 'Secret', description: 'Something only admins see.', display: { label: 'Secret', title: 'code' }, methods: [],
    def: { name: 'obj', props: { code: { type: { name: 'text' } } } },
    records: { shape: 'table', owner: 'shared', search: { text: [], embed: false } },
    audience: { visibility: 'private', with: [] },
  },
  {
    name: 'Prefs', description: 'One person keeps their own preferences.', display: { label: 'Preferences' }, methods: [],
    def: { name: 'obj', props: { theme: { type: { name: 'text' } } } },
    records: { shape: 'table', owner: 'person', search: { text: [], embed: false } },
  },
];

/** The limits a test reads with (the defaults, unless it says otherwise). */
const LIMITS: RecordsQueryEffective = { timeLimit: 10, costLimit: 1_000_000, typesBudget: 50_000 };

async function world(options: { limits?: Partial<RecordsQueryEffective>; clock?: () => number; extra?: TypeDecl[]; link?: () => Pick<LinkService, 'connection'> } = {}) {
  const store = await testStore();
  const catalog = new StoreCatalog({ store, bus: new RecordingBus(), log: memoryLog().log, clock: () => 1, describer: { describe: () => Promise.resolve({ problems: [] }) } });
  const base = await manifestFor(shop);
  const manifest: Manifest = { ...base, types: [...base.types, ...TYPES, ...(options.extra ?? [])] };
  expect((await catalog.importManifest(manifest)).refused).toEqual([]);
  let now = 100;
  let counter = 0;
  const settings = dataEnv.parse();
  const search = () => ({ search: (): Promise<SearchHit[]> => Promise.resolve([]) });
  const data = new StoreDataService({
    store, catalog, settings, clock: () => ++now, random: () => String(++counter).padStart(6, '0'),
    indexer: () => ({ upsert: () => Promise.resolve(), remove: () => Promise.resolve() }), search,
  });
  const query = new DataQueryService({
    store, catalog, search, settings, limits: () => Promise.resolve({ ...LIMITS, ...options.limits }), clock: options.clock ?? (() => Date.now()),
    ...(options.link === undefined ? {} : { link: options.link }),
  });
  const shopSystem = SystemName.parse('shop');
  const ann: DataAsker = { actor: ANN, access: member(ANN), system: shopSystem, run: IDS.run.parse('run_ann') };
  const ben: DataAsker = { actor: BEN, access: member(BEN) };
  const boss: DataAsker = { actor: BOSS, access: openScope(BOSS) };
  // the shop system itself, outside any run (it keeps its own types' records for everyone)
  const shopItself: DataAsker = { actor: SHOP_ACTOR, access: member(SHOP_ACTOR), system: shopSystem };
  const board = await data.save({ type: BOARD, value: { name: 'Launch' } }, ann);
  for (const [title, stars, done] of [['Alpha', 1, false], ['Bravo', 5, true], ['Charlie oslo', 3, false], ['Delta', 4, false]] as const) {
    await data.save({ type: NOTE, value: { title, body: `About ${title}`, stars, done, board: board.id, estimate: { time: stars * 2 } } }, ann);
  }
  await data.save({ type: SECRET, value: { code: 'xyzzy' } }, boss);
  await data.save({ type: PREFS, value: { theme: 'Alpha' } }, ann);
  await data.save({ type: PREFS, value: { theme: 'Bravo' } }, ben);
  return { store, data, query, ann, ben, boss, shopItself, board };
}

/** Read a query's rows as an asker (the error message when it is refused). */
async function rows(query: DataQueryService, asker: DataAsker, def: unknown, args: Record<string, Json> = {}): Promise<Json[][] | string> {
  const engine = await query.engineFor(asker);
  const compiled = query.compile(engine, { query: Json.parse(def) });
  if (!('query' in compiled)) { return compiled.problems.join(' '); }
  try {
    return (await query.read(engine, compiled, args, [], asker)).table.rows;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const selectThemes = { kind: 'select', fields: [{ expr: ref('shop.Prefs', 'theme'), as: 'theme' }], from: { kind: 'type', type: 'shop.Prefs' }, order: [{ expr: ref('shop.Prefs', 'theme'), dir: 'asc' }] };

describe('the hub data query', () => {
  it('audience: a type the asker may not see is not in their engine; an admin sees it', async () => {
    const { query, ben, boss } = await world();
    const secrets = { kind: 'select', fields: [{ expr: ref('shop.Secret', 'code'), as: 'code' }], from: { kind: 'type', type: 'shop.Secret' } };
    expect((await query.engineFor(ben)).types.has('shop.Secret')).toBe(false);
    expect(await rows(query, ben, secrets)).toContain('shop.Secret');
    expect(await rows(query, boss, secrets)).toEqual([['xyzzy']]);
  });

  it('person-owned: a member reads only their own records; an admin reads everyone\'s', async () => {
    const { query, ann, ben, boss } = await world();
    expect(await rows(query, ann, selectThemes)).toEqual([['Alpha']]);
    expect(await rows(query, ben, selectThemes)).toEqual([['Bravo']]);
    expect(await rows(query, boss, selectThemes)).toEqual([['Alpha'], ['Bravo']]);
    // counted as each sees them, so the cost estimate is theirs too
    expect((await query.engineFor(ann)).types.get('shop.Prefs')?.def.count).toBe(1);
    expect((await query.engineFor(boss)).types.get('shop.Prefs')?.def.count).toBe(2);
  });

  it('a system outside a run reads every record of its own types, as on the Data page', async () => {
    const { store, query, shopItself, ann, boss } = await world();
    // who the store reads for: a person as themselves (row-level security applies on Postgres); the system, no person,
    // as the hub, so a store that keeps person-owned rows apart still gives it its own types' records
    const port = store.dataQuery;
    if (port === undefined) { throw new Error('the test store serves no data query'); }
    const readers: Array<ActingPerson | undefined> = [];
    Object.defineProperty(store, 'dataQuery', { value: { dialect: port.dialect, read: (...args: Parameters<typeof port.read>) => { readers.push(acting()); return port.read(...args); } } });
    expect(await rows(query, shopItself, selectThemes)).toEqual([['Alpha'], ['Bravo']]);
    await rows(query, ann, selectThemes);
    await rows(query, boss, selectThemes);
    expect(readers).toEqual([undefined, { actor: ANN }, { actor: BOSS, admin: true }]);
    expect(readsAsHub(shopItself)).toBe(true);
    expect(readsAsHub(ann)).toBe(false);
  });

  it('ANDs the owner filter into every occurrence of a person-owned type, joins included', async () => {
    const { query, ann, boss } = await world();
    // notes joined to preferences on a matching field (no declared ref): Ann's theme matches Alpha only
    const joined = {
      kind: 'select', fields: [{ expr: ref('shop.Note', 'title'), as: 'title' }, { expr: ref('shop.Prefs', 'theme'), as: 'theme' }],
      from: { kind: 'type', type: 'shop.Note' },
      joins: [{ on: { kind: 'type', type: 'shop.Prefs' }, and: { kind: 'comparison', op: '=', left: ref('shop.Prefs', 'theme'), right: ref('shop.Note', 'title') }, joinType: 'inner' }],
      order: [{ expr: ref('shop.Note', 'title'), dir: 'asc' }],
    };
    expect(await rows(query, ann, joined)).toEqual([['Alpha', 'Alpha']]);
    expect(await rows(query, boss, joined)).toEqual([['Alpha', 'Alpha'], ['Bravo', 'Bravo']]);
    // a join with no declared ref runs, noted as unindexed
    const engine = await query.engineFor(ann);
    const compiled = query.compile(engine, { query: joined });
    expect('query' in compiled && compiled.notes.join(' ')).toContain('unindexed');
  });

  it('a join to a type the asker can\'t see can\'t be written: by hand, or over a declared ref', async () => {
    // notes declare a ref to the secret type, which only admins see
    const { query, ben, boss } = await world();
    const byHand = {
      kind: 'select', fields: [{ expr: ref('shop.Note', 'title'), as: 'title' }, { expr: ref('shop.Secret', 'code'), as: 'code' }],
      from: { kind: 'type', type: 'shop.Note' },
      joins: [{ on: { kind: 'type', type: 'shop.Secret' }, and: { kind: 'comparison', op: '=', left: ref('shop.Secret', 'code'), right: ref('shop.Note', 'title') } }],
    };
    expect(await rows(query, ben, byHand)).toContain('shop.Secret');
    const overRef = {
      kind: 'select', fields: [{ expr: ref('shop.Note', 'title'), as: 'title' }, { expr: ref('secret', 'code'), as: 'code' }],
      from: { kind: 'type', type: 'shop.Note' }, joins: [{ on: { kind: 'relation', source: 'shop.Note', field: 'secret_record', as: 'secret' } }],
    };
    // for Ben the ref stays a plain id field: there is no relation to join over
    const benEngine = await query.engineFor(ben);
    expect(benEngine.types.get('shop.Note')?.def.fields.find((field) => field.name === 'secret')?.type.kind).toBe('text');
    expect(benEngine.types.get('shop.Note')?.def.fields.some((field) => field.name === 'secret_record')).toBe(false);
    expect(typeof await rows(query, ben, overRef)).toBe('string');
    // for an admin it is a relation the query joins by name
    expect((await query.engineFor(boss)).types.get('shop.Note')?.def.fields.find((field) => field.name === 'secret_record')?.type).toMatchObject({ kind: 'relation', to: 'shop.Secret' });
    expect(Array.isArray(await rows(query, boss, overRef))).toBe(true);
  });

  it('joins over a declared ref to a visible type by name, both ways (the inverse is the board\'s has-many)', async () => {
    const { query, ben } = await world();
    const perBoard = {
      kind: 'select', fields: [{ expr: ref('board', 'name'), as: 'board' }, { expr: { kind: 'aggregate', function: 'count', args: {} }, as: 'notes' }],
      from: { kind: 'type', type: 'shop.Note' }, joins: [{ on: { kind: 'relation', source: 'shop.Note', field: 'board_record', as: 'board' }, joinType: 'inner' }],
      groupBy: [ref('board', 'name')],
    };
    expect(await rows(query, ben, perBoard)).toEqual([['Launch', 4]]);
    // from the board's side, over the declared inverse
    const notesOf = {
      kind: 'select', fields: [{ expr: ref('shop.Board', 'name'), as: 'board' }, { expr: { kind: 'aggregate', function: 'count', args: {} }, as: 'notes' }],
      from: { kind: 'type', type: 'shop.Board' }, joins: [{ on: { kind: 'relation', source: 'shop.Board', field: 'notes', as: 'note' }, joinType: 'inner' }],
      groupBy: [ref('shop.Board', 'name')],
    };
    expect(await rows(query, ben, notesOf)).toEqual([['Launch', 4]]);
    // a ref column of a plain read says what it refers to, so its cells link to the record
    const engine = await query.engineFor(ben);
    const plain = query.compile(engine, { query: { kind: 'select', fields: [{ expr: ref('shop.Note', 'id'), as: 'id' }, { expr: ref('shop.Note', 'board'), as: 'board' }], from: { kind: 'type', type: 'shop.Note' } } });
    if (!('query' in plain)) throw new Error(plain.problems.join(' '));
    expect((await query.read(engine, plain, {}, [], ben)).table.columns[1]).toMatchObject({ name: 'board', ref: BOARD });
  });

  it('only reads: a query that writes is refused before it runs', async () => {
    const { query, boss } = await world();
    const wipe = { kind: 'delete', from: 'shop.Note' };
    expect(await rows(query, boss, wipe)).toMatch(/Only reads here|not|delet/i);
  });

  it('refuses a query estimated over the admin\'s cost limit, before it runs', async () => {
    const { query, ben } = await world({ limits: { costLimit: 2 } });
    const all = { kind: 'select', fields: [{ expr: ref('shop.Note', 'title'), as: 'title' }], from: { kind: 'type', type: 'shop.Note' } };
    expect(await rows(query, ben, all)).toContain('an admin allows');
  });

  it('stops a query that runs past the admin\'s time limit', async () => {
    let now = 0;
    // every look at the clock is two seconds on: past a one-second limit by the first row
    const { query, ben } = await world({ limits: { timeLimit: 1 }, clock: () => (now += 2_000) });
    const all = { kind: 'select', fields: [{ expr: ref('shop.Note', 'title'), as: 'title' }], from: { kind: 'type', type: 'shop.Note' } };
    expect(await rows(query, ben, all)).toContain('ran past the 1 s an admin allows');
  });

  it('reads fields at one level of nesting, filters, groups, and gives rows of one type as records that open on the Data page', async () => {
    const { query, ben } = await world();
    const engine = await query.engineFor(ben);
    const note = engine.types.get('shop.Note');
    expect(note?.def.fields.map((field) => field.name)).toEqual(['title', 'body', 'stars', 'done', 'board', 'secret', 'estimate.time', 'id', 'createdAt', 'updatedAt', 'board_record']);
    const open = {
      kind: 'select', fields: [{ expr: ref('shop.Note', 'id'), as: 'id' }, { expr: ref('shop.Note', 'title'), as: 'title' }, { expr: ref('shop.Note', 'estimate.time'), as: 'time' }],
      from: { kind: 'type', type: 'shop.Note' },
      where: [{ kind: 'comparison', op: '=', left: ref('shop.Note', 'done'), right: { kind: 'param', name: 'done' } }],
      order: [{ expr: ref('shop.Note', 'estimate.time'), dir: 'desc' }],
    };
    const compiled = query.compile(engine, { query: open });
    if (!('query' in compiled)) throw new Error(compiled.problems.join(' '));
    const { table } = await query.read(engine, compiled, { done: false }, [], ben);
    expect(table.rows.map((row) => [row[1], row[2]])).toEqual([['Delta', 8], ['Charlie oslo', 6], ['Alpha', 2]]);
    expect(table.records).toEqual({ type: NOTE, id: 'id' });
    expect(table.columns[0]).toMatchObject({ name: 'id', ref: NOTE, key: true });
    // a grouped read is no list of records
    const grouped = { kind: 'select', fields: [{ expr: ref('shop.Note', 'done'), as: 'done' }, { expr: { kind: 'aggregate', function: 'count', args: {} }, as: 'n' }], from: { kind: 'type', type: 'shop.Note' }, groupBy: [ref('shop.Note', 'done')] };
    const counted = query.compile(engine, { query: grouped });
    if (!('query' in counted)) throw new Error(counted.problems.join(' '));
    const read = await query.read(engine, counted, {}, [], ben);
    expect(read.table.records).toBeUndefined();
    expect(read.table.rows.length).toBe(2);
  });

  it('searches words through the hub\'s own text index', async () => {
    const { query, ben } = await world();
    const found = {
      kind: 'select', fields: [{ expr: ref('shop.Note', 'title'), as: 'title' }], from: { kind: 'type', type: 'shop.Note' },
      where: [{ kind: 'text-search', source: 'shop.Note', query: 'oslo' }],
    };
    expect(await rows(query, ben, found)).toEqual([['Charlie oslo']]);
    expect(await rows(query, ben, { ...found, where: [{ kind: 'text-search', source: 'shop.Note', query: 'nowhere' }] })).toEqual([]);
  });

  it('knows a saved query is stale when a type it reads changed', async () => {
    const { query, ben } = await world();
    const engine = await query.engineFor(ben);
    const def = { kind: 'select', fields: [{ expr: ref('shop.Note', 'title'), as: 'title' }], from: { kind: 'type', type: 'shop.Note' } };
    const compiled = query.compile(engine, { query: def });
    if (!('query' in compiled)) throw new Error(compiled.problems.join(' '));
    const payload: QueryPayload = { source: 'hub', description: 'titles', query: def, sorters: [], list: true, types: query.hashes(engine, compiled) };
    expect(query.staleTypes(engine, payload)).toEqual([]);
    expect(query.staleTypes(engine, { ...payload, types: { 'shop.Note': 'an older shape' } })).toEqual(['shop.Note']);
  });

  it('answers types: the hub\'s data by system and the databases the asker may use, within the budget the admin allows', async () => {
    const { query, ben, boss } = await world({ limits: { typesBudget: 20_000 } });
    const answer = await query.types({}, ben);
    expect(answer.places.map((place) => place.source)).toEqual(['hub']);
    expect(answer.text).toContain('# Hub data: shop');
    expect(answer.text).not.toContain('shop.Secret');
    expect(answer.level).toBe(1);
    expect((await query.types({}, boss)).text).toContain('shop.Secret');
    // a call's own budget is capped by the admin's
    expect((await query.types({ budget: 900_000 }, ben)).budget).toBe(20_000);
    const small = await query.types({ budget: 1_000 }, ben);
    expect(small.level).toBeGreaterThan(1);
    expect(small.more?.length).toBeGreaterThan(0);
    expect((await query.types({ source: 'hub', fields: ['shop.Note.estimate.time'] }, ben)).shown).toEqual({ types: 1, fields: 1 });
  });
it('reads a system source the hub authors queries for: its declared types, checked and run by the system as the person', async () => {
    const order: TypeDecl = {
      name: 'main.orders', description: 'An order in the Shop database.', display: { label: 'orders' }, methods: [],
      def: { name: 'obj', props: { id: { type: { name: 'num' } }, total: { type: { name: 'num' } }, status: { type: { name: 'text' } } } },
      query: {
        def: { name: 'orders', identity: 'id', count: 3, fields: [{ name: 'id', type: { kind: 'number', whole: true } }, { name: 'total', type: { kind: 'number' } }, { name: 'status', type: { kind: 'text', values: [{ value: 'open' }, { value: 'paid' }] } }, { name: 'internal', type: { kind: 'text' } }] },
        visibility: { internal: 'user' },
      },
    };
    const secretTable: TypeDecl = { ...order, name: 'main.ledger', description: 'Admins only.', audience: { visibility: 'private', with: [] }, query: { def: { name: 'ledger', count: 1, fields: [{ name: 'id', type: { kind: 'text' } }] } } };
    const validated: QueryValidateRequest[] = [];
    const ran: QueryRunRequest[] = [];
    let refuse: string[] = [];
    const peer = {
      call: (endpoint: string, body: QueryValidateRequest & QueryRunRequest) => {
        if (endpoint === 'queryValidate') { validated.push(body); return Promise.resolve({ problems: refuse }); }
        ran.push(body);
        return Promise.resolve({ columns: ['id', 'total', '$total'], rows: [[1, 120.5, 2], [3, 15, 2]] });
      },
    };
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a connection that serves only the query calls
    const connection = { system: 'shop', instance: 'main', boot: 'b', connectedAt: 1, signal: new AbortController().signal, features: [QUERY_FEATURE], peer } as unknown as SystemConnection;
    const { query, ben, boss } = await world({ extra: [order, secretTable], link: () => ({ connection: () => connection }) });
    const map = await query.types({}, ben);
    expect(map.places.map((place) => place.source)).toEqual(['hub', 'shop/main']);
    expect(map.text).toContain('## orders');
    // a field only people see is left out of what the model reads; a type the asker may not see isn't there
    expect(map.text).not.toContain('internal');
    expect(map.text).not.toContain('ledger');
    expect((await query.types({}, boss)).text).toContain('ledger');
    const source = await query.sourceFor(ben, 'main');
    if (source === undefined) throw new Error('no source');
    expect(source.key).toBe('shop/main');
    const paid = { kind: 'select', fields: [{ expr: ref('orders', 'id'), as: 'id' }, { expr: ref('orders', 'total'), as: 'total' }], from: { kind: 'type', type: 'orders' }, where: [{ kind: 'comparison', op: '=', left: ref('orders', 'status'), right: { kind: 'param', name: 'status' } }] };
    const compiled = query.compile(source, { query: paid });
    if (!('query' in compiled)) throw new Error(compiled.problems.join(' '));
    const { table } = await query.read(source, compiled, { status: 'paid' }, [], { ...ben, user: { id: BEN, name: 'Ben', email: '', role: 'member', groups: [], timeZone: 'UTC', locale: 'en' } });
    expect(table).toMatchObject({ rows: [[1, 120.5], [3, 15]], total: 2 });
    // the system got the paged query, its values and who it is for, and checked it first
    expect(validated).toHaveLength(1);
    expect(ran[0]).toMatchObject({ params: { status: 'paid', limit: 50, offset: 0 }, includeTotal: true, maxRows: 501, timeout: 10_000, as: { user: { id: BEN } } });
    // the system's own refusal stops the run
    refuse = ['A write on a read-only database.'];
    await expect(query.read(source, compiled, { status: 'paid' }, [], ben)).rejects.toThrow('read-only database');
    // a query naming a type the asker can't see in this source is refused by the hub before the system is asked
    expect(query.compile(source, { query: { kind: 'select', fields: [{ expr: ref('ledger', 'id'), as: 'id' }], from: { kind: 'type', type: 'ledger' } } })).toHaveProperty('problems');
  });
});
