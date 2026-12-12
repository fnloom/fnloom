/**
 * Declared refs on stored types (`RecordStorage.refs`) in the hub: the catalog refuses a ref that can't hold ids or an
 * inverse another system named; a save naming an id that isn't there is refused (records of any system's type, people,
 * groups, resources); a removal applies each ref's rule (refuse, clear, keep) in its own transaction, with versions,
 * changes and an auditable event; the record table links ref columns, names what they name, and leaves a ref to a type
 * the reader can't see as its id; and the store makes an expression index for each declared ref and listed field.
 */
import { ActorId, IDS, QualifiedName, ResourceUri, SystemName, type RecordChange, type SearchHit } from '@fnloom/core';
import { g, manifestOf, system, type } from '@fnloom/sdk';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { openScope, type AccessScope } from '../access/index.ts';
import { StoreCatalog } from '../catalog/catalog.ts';
import { tempDir, testDriver } from '../store/fixtures.ts';
import { recordIndexesOf } from '../store/record-indexes.ts';
import { memoryLog, RecordingBus, testStore } from '../testing.ts';
import { dataEnv } from './env.ts';
import type { DataAsker } from './index.ts';
import { RecordIndexSync, wantedRecordIndexes } from './indexes.ts';
import { StoreDataService, type RefsApplied } from './service.ts';

const ANN = ActorId.parse('act_ann');
const TEAM = ActorId.parse('act_team');
const BOARD = QualifiedName.parse('work/Board');
const TAG = QualifiedName.parse('work/Tag');
const TASK = QualifiedName.parse('work/Task');
const CONTACT = QualifiedName.parse('crm/Contact');
const VAULT = QualifiedName.parse('secret/Vault');

const crm = system('crm', { description: 'Contacts.' }).with({
  types: { Contact: type({ description: 'A person we know.', shape: g.obj({ name: g.text() }), display: { label: 'Contact', title: 'name' }, records: { shape: 'table', owner: 'shared' } }) },
});
const secret = system('secret', { description: 'Secrets.' }).with({
  types: { Vault: type({ description: 'A locked box.', shape: g.obj({ name: g.text() }), display: { label: 'Vault', title: 'name' }, records: { shape: 'table', owner: 'shared' } }) },
});
const work = system('work', { description: 'Tasks on boards.' }).with({
  types: {
    Board: type({ description: 'A board.', shape: g.obj({ name: g.text() }), display: { label: 'Board', title: 'name' }, records: { shape: 'table', owner: 'shared' } }),
    Tag: type({ description: 'A tag.', shape: g.obj({ label: g.text() }), display: { label: 'Tag', title: 'label' }, records: { shape: 'table', owner: 'shared' } }),
    Task: type({
      description: 'A task on a board.',
      shape: g.obj({
        title: g.text(), board: g.text(), tags: g.optional(g.list(g.text())), contact: g.optional(g.text()), vault: g.optional(g.text()),
        assignee: g.optional(g.text()), team: g.optional(g.text()), file: g.optional(g.text()), state: g.optional(g.text()),
      }),
      display: { label: 'Task', title: 'title' },
      records: {
        shape: 'table', owner: 'shared', indexes: ['state'],
        refs: {
          board: { to: BOARD, inverse: 'tasks', onRemove: 'refuse' },
          tags: { to: TAG, many: true, inverse: 'tasks', onRemove: 'clear' },
          contact: { to: CONTACT, inverse: 'tasks', onRemove: 'clear' },
          vault: { to: VAULT },
          assignee: { to: 'person' }, team: { to: 'group' }, file: { to: 'resource' },
        },
      },
    }),
  },
});

/** What a call was refused with: its message, once its code is checked. */
async function refusal(call: Promise<unknown>, code: string): Promise<string> {
  const error: unknown = await call.then(() => undefined, (refused: unknown) => refused);
  const parsed = z.object({ code: z.string(), message: z.string() }).parse(error);
  expect(parsed.code).toBe(code);
  return parsed.message;
}

/** A member who sees every type but the secret system's (`secret/Vault`). */
const member = (actor: ActorId): AccessScope => ({ ...openScope(actor), admin: false, seesType: (record) => record.system !== 'secret' });

const sqlite = testDriver().name === 'sqlite';
const dir = tempDir();
afterAll(() => { dir.dispose(); });

async function world(file?: string) {
  const store = await testStore(file === undefined ? {} : { file });
  const bus = new RecordingBus();
  const catalog = new StoreCatalog({ store, bus, log: memoryLog().log, clock: () => 1, describer: { describe: () => Promise.resolve({ problems: [] }) } });
  for (const contract of [crm, secret, work]) {
    expect((await catalog.importManifest(await manifestOf(contract, { version: '1.0.0', resources: false }))).refused).toEqual([]);
  }
  let now = 100;
  let counter = 0;
  const changes: RecordChange[] = [];
  const applied: RefsApplied[] = [];
  const data = new StoreDataService({
    store, catalog, settings: { ...dataEnv.parse(), FNLOOM_RECORD_CLEAR_MAX: 3 }, clock: () => ++now, random: () => String(++counter).padStart(6, '0'),
    indexer: () => ({ upsert: () => Promise.resolve(), remove: () => Promise.resolve() }),
    search: () => ({ search: (): Promise<SearchHit[]> => Promise.resolve([]) }),
    changed: (change) => { changes.push(change); }, refsApplied: (event) => { applied.push(event); },
  });
  const ann: DataAsker = { actor: ANN, access: member(ANN), system: SystemName.parse('work'), run: IDS.run.parse('run_ann') };
  await store.table('actors').put({ id: ANN, kind: 'user', name: 'Ann', about: '', email: 'ann@example.com', role: 'member', createdAt: 0, disabled: false });
  await store.table('actors').put({ id: TEAM, kind: 'group', name: 'The team', about: '', createdAt: 0, disabled: false });
  const board = await data.save({ type: BOARD, value: { name: 'Launch' } }, ann);
  return { store, bus, catalog, data, ann, changes, applied, board };
}

describe('declaring refs in the hub', () => {
  it("refuses a type whose refs can't hold ids, at the SDK and on import", async () => {
    expect(() => type({
      description: 'x', shape: g.obj({ n: g.num() }), display: { label: 'X' }, records: { shape: 'table', owner: 'shared', refs: { n: { to: BOARD } } },
    })).toThrow('n is a ref: the field must be text (an id)');
    const { catalog } = await world();
    const manifest = await manifestOf(system('bad', { description: 'Bad refs.' }).with({ types: { Thing: type({ description: 'x', shape: g.obj({ n: g.text() }), display: { label: 'X' } }) } }), { version: '1.0.0', resources: false });
    const [thing] = manifest.types;
    if (thing === undefined) { throw new Error('no type'); }
    // sent by a system that didn't check (an older SDK, a hand-made manifest): the hub checks the same
    const report = await catalog.importManifest({ ...manifest, types: [{ ...thing, records: { shape: 'table', owner: 'shared', search: { text: [], embed: false }, refs: { missing: { to: BOARD } } } }] });
    expect(report.refused).toEqual([{ name: 'bad/Thing', problems: ['records.refs.missing: missing is not a top-level field of the type'] }]);
  });

  it("refuses an inverse another system named on the same type, or one that is a field of the target", async () => {
    const { catalog } = await world();
    const other = system('other', { description: 'Also tasks.' }).with({
      types: {
        Chore: type({ description: 'x', shape: g.obj({ board: g.text() }), display: { label: 'Chore' }, records: { shape: 'table', owner: 'shared', refs: { board: { to: BOARD, inverse: 'tasks' } } } }),
        Item: type({ description: 'x', shape: g.obj({ board: g.text() }), display: { label: 'Item' }, records: { shape: 'table', owner: 'shared', refs: { board: { to: BOARD, inverse: 'name' } } } }),
      },
    });
    const report = await catalog.importManifest(await manifestOf(other, { version: '1.0.0', resources: false }));
    expect(report.refused.map((r) => [r.name, r.problems])).toEqual([
      ['other/Chore', ['records.refs.board.inverse: work/Task.board names work/Board.tasks already']],
      ['other/Item', ['records.refs.board.inverse: work/Board has a field name already']],
    ]);
  });
});

describe('checking refs on save', () => {
  it("refuses an id that isn't a record of the target type, in this system's or another's", async () => {
    const { data, ann, board } = await world();
    const contact = await data.save({ type: CONTACT, value: { name: 'Bo' } }, ann);
    // a cross-system ref, to a type of crm's
    const task = await data.save({ type: TASK, value: { title: 'Ship', board: board.id, contact: contact.id } }, ann);
    expect(task.value).toEqual({ title: 'Ship', board: board.id, contact: contact.id });
    expect(await refusal(data.save({ type: TASK, value: { title: 'Lost', board: 'rec_nope' } }, ann), 'RECORD_REF_MISSING')).toContain('board: no work/Board rec_nope');
    // a record of another type is not one of the target's
    await expect(data.save({ type: TASK, value: { title: 'Wrong', board: contact.id } }, ann)).rejects.toMatchObject({ code: 'RECORD_REF_MISSING' });
    expect(await refusal(data.save({ type: TASK, value: { title: 'Tagged', board: board.id, tags: ['rec_gone'] } }, ann), 'RECORD_REF_MISSING')).toContain('tags: no work/Tag rec_gone');
    // the hub fns ask before anyone approves the write
    expect(await data.problems({ type: TASK, id: task.id, set: { board: 'rec_nope' } }, ann)).toEqual([{ path: 'set.board', message: 'no work/Board rec_nope' }]);
    expect(await data.problems({ type: TASK, value: { title: 'Ok', board: board.id } }, ann)).toEqual([]);
  });

  it('checks people, groups and resources the hub knows', async () => {
    const { data, ann, board, store } = await world();
    const uri = ResourceUri.parse('fs://docs/plan.md');
    await store.table('resources').put({ uri, system: SystemName.parse('fs'), stat: { uri, name: 'plan.md', type: 'file', version: '1' }, links: [], seenAt: 1 });
    const task = await data.save({ type: TASK, value: { title: 'Plan', board: board.id, assignee: ANN, team: TEAM, file: uri } }, ann);
    expect(task.version).toBe(1);
    expect(await refusal(data.save({ type: TASK, value: { title: 'x', board: board.id, assignee: TEAM } }, ann), 'RECORD_REF_MISSING')).toContain('assignee: no person act_team');
    expect(await refusal(data.save({ type: TASK, value: { title: 'x', board: board.id, team: ANN } }, ann), 'RECORD_REF_MISSING')).toContain('team: no group act_ann');
    expect(await refusal(data.save({ type: TASK, value: { title: 'x', board: board.id, file: 'fs://docs/gone.md' } }, ann), 'RECORD_REF_MISSING')).toContain('file: no resource fs://docs/gone.md');
  });
});

describe('removing a record that refs name', () => {
  it('refuses the removal while a refuse ref names it, and changes nothing', async () => {
    const { data, ann, board, applied } = await world();
    await data.save({ type: TASK, value: { title: 'Ship', board: board.id } }, ann);
    expect(await refusal(data.remove({ type: BOARD, id: board.id }, ann), 'RECORD_REFERENCED')).toContain('named by 1 work/Task record (board)');
    expect(await data.get({ type: BOARD, id: board.id }, ann)).toBeDefined();
    expect(applied).toEqual([expect.objectContaining({ type: BOARD, id: board.id, outcome: 'refused', by: ANN })]);
  });

  it('clears a clear ref from every record that names it (a list loses the id, a single ref goes), each a new version', async () => {
    const { data, ann, board, changes, applied } = await world();
    const urgent = await data.save({ type: TAG, value: { label: 'urgent' } }, ann);
    const later = await data.save({ type: TAG, value: { label: 'later' } }, ann);
    const contact = await data.save({ type: CONTACT, value: { name: 'Bo' } }, ann);
    const one = await data.save({ type: TASK, value: { title: 'One', board: board.id, tags: [urgent.id, later.id], contact: contact.id } }, ann);
    const two = await data.save({ type: TASK, value: { title: 'Two', board: board.id, tags: [urgent.id] } }, ann);
    expect(await data.remove({ type: TAG, id: urgent.id }, ann)).toBe(true);
    expect((await data.get({ type: TASK, id: one.id }, ann))?.value).toEqual({ title: 'One', board: board.id, tags: [later.id], contact: contact.id });
    expect((await data.get({ type: TASK, id: two.id }, ann))).toMatchObject({ value: { title: 'Two', board: board.id, tags: [] }, version: 2, updatedBy: ANN });
    expect((await data.versions({ type: TASK, id: two.id }, ann)).items.map((v) => v.change)).toEqual(['updated', 'created']);
    expect(changes.slice(-3).map((c) => [c.type, c.change])).toEqual([[TASK, 'updated'], [TASK, 'updated'], [TAG, 'removed']]);
    expect(applied.at(-1)).toMatchObject({ type: TAG, id: urgent.id, outcome: 'cleared', refs: [{ type: TASK, field: 'tags', records: 2 }] });
    // a single ref that clears is left out of the value
    expect(await data.remove({ type: CONTACT, id: contact.id }, ann)).toBe(true);
    expect((await data.get({ type: TASK, id: one.id }, ann))?.value).toEqual({ title: 'One', board: board.id, tags: [later.id] });
  });

  it('refuses to clear more records than the hub allows at once', async () => {
    const { data, ann, board } = await world();
    const tag = await data.save({ type: TAG, value: { label: 'all' } }, ann);
    for (const title of ['a', 'b', 'c', 'd']) { await data.save({ type: TASK, value: { title, board: board.id, tags: [tag.id] } }, ann); }
    expect(await refusal(data.remove({ type: TAG, id: tag.id }, ann), 'RECORD_REFERENCED')).toContain('more than the 3 a removal clears');
  });

  it('keeps a keep ref as it was: the id then names nothing', async () => {
    const { data, ann, board } = await world();
    const vault = await data.save({ type: VAULT, value: { name: 'Box' } }, { ...ann, access: openScope(ANN) });
    const task = await data.save({ type: TASK, value: { title: 'Open it', board: board.id, vault: vault.id } }, ann);
    expect(await data.remove({ type: VAULT, id: vault.id }, { ...ann, access: openScope(ANN) })).toBe(true);
    expect((await data.get({ type: TASK, id: task.id }, ann))).toMatchObject({ value: { vault: vault.id }, version: 1 });
  });
});

describe('ref columns in the record table', () => {
  it('links a ref to a type the reader sees, names what each names, and leaves a hidden type its id', async () => {
    const { data, ann, board } = await world();
    const vault = await data.save({ type: VAULT, value: { name: 'Box' } }, { ...ann, access: openScope(ANN) });
    const tag = await data.save({ type: TAG, value: { label: 'urgent' } }, ann);
    await data.save({ type: TASK, value: { title: 'Ship', board: board.id, tags: [tag.id], vault: vault.id, assignee: ANN } }, ann);
    const table = await data.table({ type: TASK }, ann);
    const column = (name: string) => table.columns.find((c) => c.name === name);
    expect(column('board')).toMatchObject({ ref: BOARD, editable: true });
    expect(column('tags')).toMatchObject({ ref: TAG, refMany: true, editable: true });
    expect(column('assignee')).toMatchObject({ refHub: 'person' });
    // the reader can't see secret/Vault: the cell is its id, no link, no name
    expect(column('vault')?.ref).toBeUndefined();
    expect(table.titles).toEqual({ [board.id]: 'Launch', [tag.id]: 'urgent', [ANN]: 'Ann' });
    expect(table.rows[0]).toContain(vault.id);
  });

  it('clears an optional ref when an inline edit sets it to null', async () => {
    const { data, ann, board } = await world();
    const contact = await data.save({ type: CONTACT, value: { name: 'Bo' } }, ann);
    const task = await data.save({ type: TASK, value: { title: 'Ship', board: board.id, contact: contact.id } }, ann);
    const updated = await data.update({ type: TASK, id: task.id, set: { contact: null } }, ann);
    expect(updated.value).toEqual({ title: 'Ship', board: board.id });
  });
});

/** The record indexes in a SQLite file, and the plan of a statement there, read beside the store. */
function peek(file: string) {
  const db = new Database(file, { readonly: true });
  const Row = z.object({ name: z.string(), sql: z.string() });
  return {
    indexes: () => db.prepare("select name, sql from sqlite_master where type = 'index' and name like 'ixr_%' order by name").all().map((row) => Row.parse(row)),
    plan: (statement: string, ...params: string[]) => db.prepare(`explain query plan ${statement}`).all(...params).map((row) => z.object({ detail: z.string() }).parse(row).detail).join(' | '),
    close: () => { db.close(); },
  };
}

describe('record indexes', () => {
  it('lists the indexes stored types want: each declared ref and listed field once', async () => {
    const { catalog } = await world();
    const wanted = await wantedRecordIndexes(catalog);
    expect(wanted).toEqual([
      { field: 'assignee', list: false }, { field: 'board', list: false }, { field: 'contact', list: false }, { field: 'file', list: false },
      { field: 'state', list: false }, { field: 'tags', list: true }, { field: 'team', list: false }, { field: 'vault', list: false },
    ]);
  });

  it.runIf(sqlite)('makes an expression index for each declared ref and listed field, which a ref check uses, and drops the ones no type wants', async () => {
    const file = dir.file('indexes.db');
    const { store, catalog } = await world(file);
    const sync = new RecordIndexSync({ catalog, store, bus: new RecordingBus(), log: memoryLog().log });
    await sync.sync();
    const db = peek(file);
    const made = db.indexes();
    // SQLite has no index on a list's values: the list ref reads its type's rows
    expect(made.map((index) => index.name.replace(/_[0-9a-f]{8}$/, ''))).toEqual([
      'ixr_records__type__value.assignee', 'ixr_records__type__value.board', 'ixr_records__type__value.contact', 'ixr_records__type__value.file',
      'ixr_records__type__value.state', 'ixr_records__type__value.team', 'ixr_records__type__value.vault',
    ]);
    expect(made[1]?.sql).toContain(`("type", (json_extract("value", '$.board'))) where (json_extract("value", '$.board')) is not null`);
    // a check of a board ref finds its rows through the index
    expect(db.plan(`select id from records where type = ? and json_extract("value", '$.board') = ?`, TASK, 'rec_x')).toContain('ixr_records__type__value.board');
    // no type asks any more: the indexes go
    await store.recordIndexes(recordIndexesOf([]));
    expect(db.indexes()).toEqual([]);
    db.close();
    await store.close();
  });

  it.runIf(sqlite)('follows the catalog as types come and go', async () => {
    const file = dir.file('follow.db');
    const { store, catalog, bus } = await world(file);
    const sync = new RecordIndexSync({ catalog, store, bus, log: memoryLog().log });
    sync.start();
    await sync.sync();
    const db = peek(file);
    const count = () => db.indexes().length;
    expect(count()).toBe(7);
    const plain = system('work', { description: 'Tasks, no refs.' }).with({
      types: { Task: type({ description: 'A task.', shape: g.obj({ title: g.text() }), display: { label: 'Task' }, records: { shape: 'table', owner: 'shared' } }) },
    });
    await catalog.importManifest(await manifestOf(plain, { version: '2.0.0', resources: false }));
    await sync.sync();
    expect(count()).toBe(0);
    await sync.stop();
    db.close();
    await store.close();
  });
});
