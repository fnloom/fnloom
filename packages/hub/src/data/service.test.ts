import { ActorId, IDS, personalCapabilities, QualifiedName, SystemName, type Filter, type IndexedKind, type RecordChange, type Manifest, type SearchHit, type TypeDecl } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { PeopleRules } from '../access/people.ts';
import { openScope, type AccessScope } from '../access/index.ts';
import { StoreCatalog } from '../catalog/catalog.ts';
import { manifestFor, shop } from '../catalog/fixtures.ts';
import { memoryLog, RecordingBus, testStore } from '../testing.ts';
import { dataEnv } from './env.ts';
import type { DataAsker } from './index.ts';
import { StoreDataService } from './service.ts';

const NOTE = QualifiedName.parse('shop/Note');
const PREFS = QualifiedName.parse('shop/Prefs');
const ANN = ActorId.parse('act_ann');
const BEN = ActorId.parse('act_ben');

/** A member's scope: sees everything, but is no admin. */
const member = (actor: ActorId): AccessScope => ({ ...openScope(actor), admin: false });

async function world(depth?: number, extra: readonly TypeDecl[] = [], people?: PeopleRules, changes: RecordChange[] = []) {
  const store = await testStore();
  const catalog = new StoreCatalog({ store, bus: new RecordingBus(), log: memoryLog().log, clock: () => 1, describer: { describe: () => Promise.resolve({ problems: [] }) } });
  const base = await manifestFor(shop);
  const manifest: Manifest = {
    ...base,
    types: [
      ...base.types,
      {
        name: 'Note', description: 'A note someone keeps.', display: { label: 'Note', title: 'title' }, methods: [],
        def: { name: 'obj', props: { title: { type: { name: 'text' } }, body: { type: { name: 'text' } }, stars: { type: { name: 'num' } }, done: { type: { name: 'bool' } } } },
        records: { shape: 'table', owner: 'shared', search: { text: ['title', 'body'], embed: false } },
      },
      {
        name: 'Prefs', description: 'One person keeps their own preferences.', display: { label: 'Preferences' }, methods: [],
        def: { name: 'obj', props: { theme: { type: { name: 'text' } } } },
        records: { shape: 'value', owner: 'person', search: { text: [], embed: false } },
      },
      ...extra,
    ],
  };
  expect((await catalog.importManifest(manifest)).refused).toEqual([]);
  let now = 100;
  let counter = 0;
  const embedded: Array<{ kind: IndexedKind; key: string }> = [];
  const data = new StoreDataService({
    store, catalog, settings: { ...dataEnv.parse(), ...(depth === undefined ? {} : { FNLOOM_RECORD_SEARCH_DEPTH: depth }) }, clock: () => ++now, random: () => String(++counter).padStart(6, '0'),
    indexer: () => ({ upsert: (items) => { embedded.push(...items); return Promise.resolve(); }, remove: () => Promise.resolve() }),
    search: () => ({ search: (): Promise<SearchHit[]> => Promise.resolve([]) }),
    ...(people === undefined ? {} : { people }),
    changed: (change) => { changes.push(change); },
  });
  const ann: DataAsker = { actor: ANN, access: member(ANN), system: SystemName.parse('shop'), run: IDS.run.parse('run_ann') };
  const ben: DataAsker = { actor: BEN, access: member(BEN) };
  return { store, data, ann, ben, embedded };
}

describe('the data system', () => {
  it('saves records checked against their type, with a version per change, and refuses a stale change', async () => {
    const { data, ann, store } = await world();
    const saved = await data.save({ type: NOTE, value: { title: 'Oslo trip', body: 'Book the train.', stars: 3, done: false } }, ann);
    expect(saved).toMatchObject({ type: NOTE, title: 'Oslo trip', version: 1, updatedBy: ANN, updatedBySystem: 'shop' });
    await expect(data.save({ type: NOTE, value: { title: 'x', body: 'y', stars: 'many', done: false } }, ann)).rejects.toMatchObject({ code: 'RECORD_INVALID' });
    const changed = await data.save({ type: NOTE, id: saved.id, value: { title: 'Oslo trip', body: 'Train booked.', stars: 4, done: true }, expect: 1 }, ann);
    expect(changed.version).toBe(2);
    await expect(data.save({ type: NOTE, id: saved.id, value: { title: 'Oslo', body: 'b', stars: 1, done: false }, expect: 1 }, ann)).rejects.toMatchObject({ code: 'RECORD_MOVED_ON' });
    const history = await data.versions({ type: NOTE, id: saved.id }, ann);
    expect(history.items.map((v) => [v.number, v.change])).toEqual([[2, 'updated'], [1, 'created']]);
    expect(await data.remove({ type: NOTE, id: saved.id }, ann)).toBe(true);
    expect(await data.get({ type: NOTE, id: saved.id }, ann)).toBeUndefined();
    expect((await data.versions({ type: NOTE, id: saved.id }, ann)).items[0]?.change).toBe('removed');
    expect(await store.table('records').count()).toBe(0);
  });

  it('filters, sorts, searches and pages in the database, refusing unknown fields', async () => {
    const { data, ann } = await world();
    const notes: ReadonlyArray<readonly [string, number, boolean]> = [['Alpha', 1, false], ['Bravo', 5, true], ['Charlie', 3, false], ['Delta oslo', 4, false]];
    for (const [title, stars, done] of notes) {
      await data.save({ type: NOTE, value: { title, body: `About ${title}`, stars, done } }, ann);
    }
    const open = await data.find({ type: NOTE, query: { filters: [{ field: 'done', op: 'is', value: false }], sort: [{ field: 'stars', dir: 'desc' }], limit: 2 } }, ann);
    expect(open.items.map((r) => r.title)).toEqual(['Delta oslo', 'Charlie']);
    const next = await data.find({ type: NOTE, query: { filters: [{ field: 'done', op: 'is', value: false }], sort: [{ field: 'stars', dir: 'desc' }], limit: 2, cursor: open.cursor } }, ann);
    expect(next.items.map((r) => r.title)).toEqual(['Alpha']);
    expect(next.cursor).toBeUndefined();
    expect((await data.find({ type: NOTE, query: { filters: [{ field: 'stars', op: 'between', from: 3, to: 4 }] } }, ann)).items).toHaveLength(2);
    expect((await data.find({ type: NOTE, search: 'oslo' }, ann)).items.map((r) => r.title)).toEqual(['Delta oslo']);
    await expect(data.find({ type: NOTE, query: { filters: [{ field: 'secret', op: 'is', value: 1 }] } }, ann)).rejects.toMatchObject({ code: 'BAD_RECORD_QUERY' });
    await expect(data.find({ type: NOTE, query: { sort: [{ field: 'body); drop table records; --', dir: 'asc' }] } }, ann)).rejects.toMatchObject({ code: 'BAD_RECORD_QUERY' });
    const table = await data.table({ type: NOTE, query: { sort: [{ field: 'title', dir: 'asc' }] }, limit: 3 }, ann);
    expect(table.columns.map((c) => [c.name, c.kind])).toEqual([['title', 'text'], ['body', 'text'], ['stars', 'number'], ['done', 'boolean'], ['id', 'text']]);
    expect(table.columns.at(-1)?.ref).toBe(NOTE);
    expect(table.rows.map((row) => row[0])).toEqual(['Alpha', 'Bravo', 'Charlie']);
    expect(table.truncated).toBe(true);
  });

  it('keeps a person-owned type to each person, one value each, and counts what each sees', async () => {
    const { data, ann, ben } = await world();
    const mine = await data.save({ type: PREFS, value: { theme: 'dark' } }, ann);
    const again = await data.save({ type: PREFS, value: { theme: 'light' } }, ann);
    expect(again.id).toBe(mine.id);
    expect(again.version).toBe(2);
    await data.save({ type: PREFS, value: { theme: 'blue' } }, ben);
    expect((await data.find({ type: PREFS }, ben)).items.map((r) => r.value)).toEqual([{ theme: 'blue' }]);
    expect(await data.get({ type: PREFS, id: mine.id }, ben)).toBeUndefined();
    await expect(data.save({ type: PREFS, id: mine.id, value: { theme: 'red' } }, ben)).rejects.toMatchObject({ code: 'RECORD_NOT_FOUND' });
    const admin: DataAsker = { actor: IDS.actor.parse('act_admin'), access: openScope(IDS.actor.parse('act_admin')) };
    expect((await data.find({ type: PREFS }, admin)).items).toHaveLength(2);
    const sets = await data.sets({}, ben);
    expect(sets.items.map((s) => [s.type, s.records])).toEqual([['shop/Note', 0], ['shop/Prefs', 1]]);
    await expect(data.find({ type: QualifiedName.parse('shop/Product') }, ann)).rejects.toMatchObject({ code: 'NO_STORED_TYPE' });
  });

  // the claude system keeps each person's session record up to date as Claude works, outside any run
  it('lets a system keep every record of its own person-owned types outside a run, keeping each owner', async () => {
    const { data, ben } = await world();
    const bens = await data.save({ type: PREFS, value: { theme: 'blue' } }, ben);
    const shop: DataAsker = { actor: ActorId.parse('act_shop'), access: member(ActorId.parse('act_shop')), system: SystemName.parse('shop') };
    expect((await data.find({ type: PREFS }, shop)).items.map((r) => r.id)).toEqual([bens.id]);
    const kept = await data.update({ type: PREFS, id: bens.id, set: { theme: 'green' } }, shop);
    expect(kept).toMatchObject({ owner: BEN, value: { theme: 'green' }, updatedBySystem: 'shop' });
    // another system, or the same one in a run, still sees only its person's records
    const other: DataAsker = { ...shop, system: SystemName.parse('mail') };
    expect((await data.find({ type: PREFS }, other)).items).toEqual([]);
  });

  // the schedule system records a firing that never became a run (missed, refused) as its owner's, outside any run
  it('lets a system name the owner of a new record of its own person-owned type outside a run, and no one else', async () => {
    const { data, ann, ben } = await world();
    const shop: DataAsker = { actor: ActorId.parse('act_shop'), access: member(ActorId.parse('act_shop')), system: SystemName.parse('shop') };
    const made = await data.save({ type: PREFS, value: { theme: 'grey' }, owner: BEN }, shop);
    expect(made.owner).toBe(BEN);
    expect((await data.find({ type: PREFS }, ben)).items.map((r) => r.id)).toEqual([made.id]);
    // in a run, from another system, or from a person, naming an owner is refused
    for (const asker of [ann, { ...shop, system: SystemName.parse('mail') }, ben]) {
      await expect(data.save({ type: PREFS, value: { theme: 'red' }, owner: BEN }, asker)).rejects.toMatchObject({ status: 403, code: 'RECORD_OWNER_REFUSED' });
    }
  });

  it('on a hub for one person, lets a system name only the owner as the owner of a record', async () => {
    // the people rules read who is who (Ann made first, the owner; Ben kept) from a store of their own
    const store = await testStore();
    await store.table('actors').insert({ id: ANN, kind: 'user', name: 'Ann', about: '', email: 'ann@example.com', role: 'admin', createdAt: 1, disabled: false });
    await store.table('actors').insert({ id: BEN, kind: 'user', name: 'Ben', about: '', email: 'ben@example.com', role: 'member', createdAt: 2, disabled: false });
    const { data } = await world(undefined, [], new PeopleRules({ store, capabilities: personalCapabilities() }));
    const shop: DataAsker = { actor: ActorId.parse('act_shop'), access: member(ActorId.parse('act_shop')), system: SystemName.parse('shop') };
    await expect(data.save({ type: PREFS, value: { theme: 'red' }, owner: BEN }, shop)).rejects.toMatchObject({ status: 403, code: 'PEOPLE_OFF' });
    await expect(data.save({ type: PREFS, value: { theme: 'red' }, owner: ANN }, shop)).resolves.toMatchObject({ owner: ANN });
  });

  it('searches within one type and the asker’s own records, so other matches never use up the depth', async () => {
    const { data, ann, ben } = await world(10);
    for (let n = 0; n < 12; n += 1) { await data.save({ type: NOTE, value: { title: `oslo ${String(n)}`, body: 'oslo oslo', stars: n, done: false } }, ann); }
    const annPrefs = await data.save({ type: PREFS, value: { theme: 'oslo' } }, ann);
    const benPrefs = await data.save({ type: PREFS, value: { theme: 'oslo' }, run: IDS.run.parse('run_forged') }, ben);
    expect((await data.find({ type: PREFS, search: 'oslo' }, ben)).items.map((r) => r.id)).toEqual([benPrefs.id]);
    expect((await data.find({ type: PREFS, search: 'oslo' }, ann)).items.map((r) => r.id)).toEqual([annPrefs.id]);
    // the run of a change is the asker's, never one named in the input
    expect(benPrefs.run).toBeUndefined();
  });

  it('gives a record table its key, editable fields and record type, and changes fields in place', async () => {
    const { data, ann, ben } = await world();
    const saved = await data.save({ type: NOTE, value: { title: 'Oslo', body: 'Train.', stars: 3, done: false } }, ann);
    const table = await data.table({ type: NOTE, limit: 10 }, ann);
    expect(table.records).toEqual({ type: NOTE, id: 'id' });
    expect(table.columns.map((c) => [c.name, c.editable ?? false, c.key ?? false])).toEqual([['title', true, false], ['body', true, false], ['stars', true, false], ['done', true, false], ['id', false, true]]);
    const changed = await data.update({ type: NOTE, id: saved.id, set: { done: true } }, ben);
    expect(changed).toMatchObject({ version: 2, value: { title: 'Oslo', body: 'Train.', stars: 3, done: true }, updatedBy: BEN });
    await expect(data.update({ type: NOTE, id: saved.id, set: { done: false }, expect: 1 }, ann)).rejects.toMatchObject({ code: 'RECORD_MOVED_ON' });
    await expect(data.update({ type: NOTE, id: saved.id, set: { colour: 'red' } }, ann)).rejects.toMatchObject({ code: 'RECORD_INVALID' });
    await expect(data.update({ type: NOTE, id: saved.id, set: { stars: 'many' } }, ann)).rejects.toMatchObject({ code: 'RECORD_INVALID' });
  });

  // security review H7/M9: a record that grants something (an API service's base URL, its private-address switch, who
  // sees it) is changed only by an admin or the type's own system, never by a member or their agent's hub/record_save
  it('lets only admins and the type\'s own system change a type whose records only admins write', async () => {
    const LINK = QualifiedName.parse('shop/Link');
    const { data, ben } = await world(undefined, [{
      name: 'Link', description: 'Where requests go.', display: { label: 'Link', title: 'url' }, methods: [],
      def: { name: 'obj', props: { url: { type: { name: 'text' } }, allowPrivate: { type: { name: 'bool' } } } },
      records: { shape: 'table', owner: 'shared', writers: 'admins', search: { text: ['url'], embed: false } },
    }]);
    const admin: DataAsker = { actor: IDS.actor.parse('act_admin'), access: openScope(IDS.actor.parse('act_admin')) };
    const shopRun: DataAsker = { actor: BEN, access: member(BEN), system: SystemName.parse('shop'), run: IDS.run.parse('run_ben') };
    const benAgent: DataAsker = { ...ben, run: IDS.run.parse('run_agent') };
    const kept = await data.save({ type: LINK, value: { url: 'https://example.test', allowPrivate: false } }, admin);
    const repoint = { type: LINK, id: kept.id, value: { url: 'http://169.254.169.254', allowPrivate: true } };
    for (const asker of [ben, benAgent]) {
      await expect(data.save(repoint, asker)).rejects.toMatchObject({ status: 403, code: 'RECORD_ADMINS_ONLY' });
      await expect(data.update({ type: LINK, id: kept.id, set: { allowPrivate: true } }, asker)).rejects.toMatchObject({ code: 'RECORD_ADMINS_ONLY' });
      await expect(data.save({ type: LINK, value: { url: 'http://127.0.0.1', allowPrivate: true } }, asker)).rejects.toMatchObject({ code: 'RECORD_ADMINS_ONLY' });
      await expect(data.remove({ type: LINK, id: kept.id }, asker)).rejects.toMatchObject({ code: 'RECORD_ADMINS_ONLY' });
      // refused before anyone is asked to approve the write
      expect(await data.problems(repoint, asker)).toEqual([{ path: 'type', message: 'only an admin changes shop/Link records' }]);
    }
    // a member still reads them
    expect((await data.find({ type: LINK }, ben)).items.map((record) => record.value)).toEqual([{ url: 'https://example.test', allowPrivate: false }]);
    // the system that owns the type writes them in its person's run (its own code decides what), and an admin always may
    expect(await data.save({ type: LINK, value: { url: 'https://other.test', allowPrivate: false } }, shopRun)).toMatchObject({ updatedBySystem: 'shop' });
    expect(await data.save(repoint, admin)).toMatchObject({ version: 2, value: { allowPrivate: true } });
  });

  it('filters a list-of-text field by its values (has, any, all, none, contains, empty), never sorting by it', async () => {
    const TASK = QualifiedName.parse('shop/Task');
    const task: TypeDecl = {
      name: 'Task', description: 'Something to do.', display: { label: 'Task', title: 'title' }, methods: [],
      def: {
        name: 'obj', props: {
          title: { type: { name: 'text' } },
          categories: { type: { name: 'list', generic: { V: { name: 'text' } } } },
          labels: { type: { name: 'optional', generic: { T: { name: 'list', generic: { V: { name: 'enum', generic: { V: { name: 'text' } }, options: { values: { bug: 'bug', idea: 'idea' } } } } } } } },
        },
      },
      records: { shape: 'table', owner: 'shared', search: { text: ['title'], embed: false } },
    };
    const { data, ann } = await world(undefined, [task]);
    const rows: ReadonlyArray<readonly [string, readonly string[], readonly string[] | undefined]> = [
      ['Paint', ['home', 'weekend'], ['idea']], ['Taxes', ['money'], undefined], ['Fix sink', ['home', 'money'], ['bug']], ['Read', [], undefined],
    ];
    for (const [title, categories, labels] of rows) {
      await data.save({ type: TASK, value: { title, categories: [...categories], ...(labels === undefined ? {} : { labels: [...labels] }) } }, ann);
    }
    const titles = async (filter: Filter): Promise<string[]> => (await data.find({ type: TASK, query: { filters: [filter], sort: [{ field: 'title', dir: 'asc' }] } }, ann)).items.map((r) => r.title);
    expect(await titles({ field: 'categories', op: 'has', value: 'home' })).toEqual(['Fix sink', 'Paint']);
    expect(await titles({ field: 'categories', op: 'hasAny', values: ['weekend', 'money'] })).toEqual(['Fix sink', 'Paint', 'Taxes']);
    expect(await titles({ field: 'categories', op: 'hasAll', values: ['home', 'money'] })).toEqual(['Fix sink']);
    expect(await titles({ field: 'categories', op: 'hasNone', values: ['home'] })).toEqual(['Read', 'Taxes']);
    expect(await titles({ field: 'categories', op: 'contains', value: 'MON' })).toEqual(['Fix sink', 'Taxes']);
    expect(await titles({ field: 'categories', op: 'empty' })).toEqual(['Read']);
    expect(await titles({ field: 'categories', op: 'notEmpty' })).toEqual(['Fix sink', 'Paint', 'Taxes']);
    // an optional list of a text enum, absent on some records
    expect(await titles({ field: 'labels', op: 'hasNone', values: ['bug'] })).toEqual(['Paint', 'Read', 'Taxes']);
    expect(await titles({ field: 'labels', op: 'has', value: 'idea' })).toEqual(['Paint']);
    // values compare exactly, and a list is never sorted nor compared as more or less
    expect(await titles({ field: 'categories', op: 'has', value: 'HOME' })).toEqual([]);
    await expect(data.find({ type: TASK, query: { sort: [{ field: 'categories', dir: 'asc' }] } }, ann)).rejects.toMatchObject({ code: 'BAD_RECORD_QUERY' });
    await expect(data.find({ type: TASK, query: { filters: [{ field: 'categories', op: 'gt', value: 'a' }] } }, ann)).rejects.toMatchObject({ code: 'BAD_RECORD_QUERY' });
    // a scalar field takes no list operators
    await expect(data.find({ type: TASK, query: { filters: [{ field: 'title', op: 'has', value: 'Read' }] } }, ann)).rejects.toMatchObject({ code: 'BAD_RECORD_QUERY' });
  });

  it('tells of each committed change with the version, the values before and after, and who made it', async () => {
    const changes: RecordChange[] = [];
    const { data, ann, ben } = await world(undefined, [], undefined, changes);
    const saved = await data.save({ type: NOTE, value: { title: 'Oslo', body: 'Train.', stars: 3, done: false } }, ann);
    await data.update({ type: NOTE, id: saved.id, set: { done: true } }, ben);
    await expect(data.save({ type: NOTE, value: { title: 'x', body: 'y', stars: 'many', done: false } }, ann)).rejects.toMatchObject({ code: 'RECORD_INVALID' });
    expect(await data.remove({ type: NOTE, id: saved.id }, ben)).toBe(true);
    expect(changes.map((c) => [c.change, c.version, c.by, c.bySystem, c.run])).toEqual([
      ['created', 1, ANN, 'shop', 'run_ann'], ['updated', 2, BEN, undefined, undefined], ['removed', 3, BEN, undefined, undefined],
    ]);
    expect(changes[0]).toMatchObject({ type: NOTE, id: saved.id, after: { title: 'Oslo' } });
    expect(changes[0]?.before).toBeUndefined();
    expect(changes[1]).toMatchObject({ before: { done: false }, after: { done: true } });
    // a removal is the remover's, not the last writer's (shop's), and keeps the value it had
    expect(changes[2]).toMatchObject({ before: { done: true } });
    expect(changes[2]?.after).toBeUndefined();
  });
});
