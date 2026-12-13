/**
 * A task's type, categories and assignee as record refs, with the SDK's fake hub (which checks refs and applies removal
 * rules as the hub does) and a real SQLite store: keys resolved against the task's board (its own type first, then the
 * shared one) and kept as ids, a move to another board taking that board's type of the same key, filters by key or id,
 * briefs and `get` giving keys beside ids; a removed type or category cleared from its tasks and a removed player's
 * tasks unassigned, with the index following; the hidden assignee refs kept in step by the fns, by edits made outside
 * them and at start; and the one-time move of tasks kept from before (keys to ids, assignee refs, the history), with
 * the store migration it needs, each run twice to show they are idempotent.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Json, QualifiedName, type DataRecord, type RunInfo } from '@fnloom/core';
import { encodeValue } from '@fnloom/sdk';
import { localStoreConnect, testStore, TEST_USER } from '@fnloom/sdk/server/testing';
import { testHub, type TestSystem } from '@fnloom/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { tasks, type NewTask } from '../shared/index.ts';
import { PERSONAL_EDITION } from './access.ts';
import { Dispatcher } from './exec/dispatcher.ts';
import { createTasksImpl } from './impl.ts';
import { TaskStore, tasksMigrations } from './store.ts';
import { assigneeRefsInStep, SetupLookup, TYPE_REFS_MOVE, withAssigneeRefs } from './typerefs.ts';

/** Monday 14 December 2026, 09:00 UTC. */
const NOW = Date.UTC(2026, 11, 14, 9);

type Kit = TestSystem<'tasks', (typeof tasks)['defs']>;

interface Served {
  readonly kit: Kit;
  store(): TaskStore;
}

let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) { await step(); }
  cleanup = [];
});

const Obj = z.record(z.string(), z.unknown());
const TASK = QualifiedName.parse('tasks/Task');
const Id = z.object({ id: z.string() });

async function served(options: { dir?: string; records?: readonly DataRecord[] } = {}): Promise<Served> {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'tasks-typerefs-'));
  const dispatcher = new Dispatcher({ clock: () => NOW, edition: PERSONAL_EDITION });
  const kit = await testHub(tasks, createTasksImpl({ clock: () => NOW, tick: 0, dispatcher }), {
    serve: { store: { migrations: tasksMigrations } }, host: { storeConnect: localStoreConnect(dir) }, ...(options.records === undefined ? {} : { records: options.records }),
  });
  cleanup.push(async () => { dispatcher.stop(); await kit.stop(); if (options.dir === undefined) { rmSync(dir, { recursive: true, force: true }); } });
  const store = (): TaskStore => { const found = dispatcher.store; if (found === undefined) { throw new Error('the system has not started'); } return found; };
  return { kit, store };
}

function as(s: Served, fn: string): { run: RunInfo } {
  return { run: s.kit.hub.runInfo(QualifiedName.parse(`tasks/${fn}`), { user: TEST_USER, time: { now: NOW, timeZone: TEST_USER.timeZone, local: '' } }) };
}

/** Run a setup fn as the person; its result's id. */
async function setup(s: Served, fn: 'board_save' | 'type_save' | 'category_save' | 'player_save', args: Record<string, unknown>): Promise<string> {
  const outcome = await s.kit.hub.run(QualifiedName.parse(`tasks/${fn}`), Json.parse({ review: 'never', fields: [], measures: [], doneChecks: [], ...args }), as(s, fn));
  if (outcome.status !== 'done') { throw new Error(JSON.stringify(outcome)); }
  return Id.parse(outcome.result).id;
}

async function make(s: Served, items: NewTask[]): Promise<Record<string, string>> {
  const outcome = await s.kit.hub.run(QualifiedName.parse('tasks/create'), encodeValue(tasks.defs.fns.create.args, { tasks: items }), as(s, 'create'));
  if (outcome.status !== 'done') { throw new Error(JSON.stringify(outcome)); }
  const result = z.object({ created: z.array(z.object({ key: z.string().optional(), name: z.string(), id: z.string() })) }).parse(outcome.result);
  return Object.fromEntries(result.created.map((c) => [c.key ?? c.name, c.id]));
}

/** A task's record value. */
function valueOf(s: Served, id: string): Record<string, unknown> {
  return Obj.parse(s.kit.hub.data.records.get(id)?.value);
}

/** A task record changed as `hub/record_save` would (a new version), and the system told. */
async function saveOutside(s: Served, id: string, change: (value: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
  const record = s.kit.hub.data.records.get(id);
  if (record === undefined) { throw new Error(`no record ${id}`); }
  const before = Json.parse(Obj.parse(record.value));
  const after = Json.parse(change({ ...Obj.parse(record.value) }));
  const saved = s.kit.hub.data.save({ type: TASK, id, value: after, expect: record.version });
  await s.kit.recordChanged('Task', { id, change: 'updated', version: saved.version, before, after, by: TEST_USER.id });
}

/** Two boards with a `bug` type each, a shared `chore` type, a board's own `web` category and a shared one of the same key. */
async function twoBoards(s: Served): Promise<{ a: string; b: string; bugA: string; bugB: string; chore: string; webA: string; web: string }> {
  const a = await setup(s, 'board_save', { name: 'Alpha' });
  const b = await setup(s, 'board_save', { name: 'Beta' });
  return {
    a, b,
    bugA: await setup(s, 'type_save', { key: 'bug', label: 'Alpha bug', board: a }),
    bugB: await setup(s, 'type_save', { key: 'bug', label: 'Beta bug', board: b }),
    chore: await setup(s, 'type_save', { key: 'chore', label: 'Chore' }),
    webA: await setup(s, 'category_save', { key: 'web', label: 'Alpha web', board: a }),
    web: await setup(s, 'category_save', { key: 'web', label: 'Web' }),
  };
}

describe('types and categories by key, kept as ids', () => {
  it('resolves a key against the task\'s board first, then the shared one, and keeps the id', async () => {
    const s = await served();
    const t = await twoBoards(s);
    const ids = await make(s, [
      { key: 'x', name: 'On Alpha', board: t.a, type: 'bug', categories: ['web'] },
      { key: 'y', name: 'On Beta', board: t.b, type: 'bug', categories: ['web'] },
      { key: 'z', name: 'A chore', board: t.b, type: 'chore' },
      { key: 'w', name: 'By id', board: t.a, type: t.chore, categories: [t.web] },
    ]);
    expect(valueOf(s, ids['x'] ?? '')).toMatchObject({ type: t.bugA, categories: [t.webA] });
    expect(valueOf(s, ids['y'] ?? '')).toMatchObject({ type: t.bugB, categories: [t.web] });
    expect(valueOf(s, ids['z'] ?? '')).toMatchObject({ type: t.chore });
    expect(valueOf(s, ids['w'] ?? '')).toMatchObject({ type: t.chore, categories: [t.web] });
    // the index holds ids too
    expect((await s.store().row(ids['x'] ?? ''))?.type).toBe(t.bugA);
    expect((await s.store().categoriesOf([ids['x'] ?? ''])).get(ids['x'] ?? '')).toEqual([t.webA]);
    // another board's type, by id, isn't the board's to use
    const wrong = await s.kit.run('create', { tasks: [{ name: 'Wrong', board: t.b, type: t.bugA }] }, as(s, 'create'));
    expect(JSON.stringify(wrong.outcome)).toContain('no task type');
  });

  it('gives keys beside ids, filters by key (every board\'s) or id, and moves a task\'s type to its new board\'s of the same key', async () => {
    const s = await served();
    const t = await twoBoards(s);
    const ids = await make(s, [{ key: 'x', name: 'On Alpha', board: t.a, type: 'bug', categories: ['web'] }, { key: 'y', name: 'On Beta', board: t.b, type: 'bug' }]);
    const x = ids['x'] ?? '';
    const byKey = await s.kit.call('search', { types: ['bug'] }, as(s, 'search'));
    expect(byKey.result.tasks.map((task) => task.name).sort()).toEqual(['On Alpha', 'On Beta']);
    expect(byKey.result.tasks.map((task) => task.typeKey)).toEqual(['bug', 'bug']);
    const byId = await s.kit.call('search', { types: [t.bugB] }, as(s, 'search'));
    expect(byId.result.tasks.map((task) => task.name)).toEqual(['On Beta']);
    const byCategory = await s.kit.call('graph', { categories: ['web'] }, as(s, 'graph'));
    expect(byCategory.result.tasks.map((task) => task.name)).toEqual(['On Alpha']);
    const got = await s.kit.call('get', { task: x }, as(s, 'get'));
    expect(got.result.view.task.type).toBe(t.bugA);
    expect(got.result.type?.key).toBe('bug');
    expect(got.result.categories).toEqual([{ id: t.webA, key: 'web', label: 'Alpha web' }]);
    // moved to Beta: Beta's bug, and the shared web (Alpha's own isn't Beta's)
    const moved = await s.kit.call('update', { tasks: [{ id: x, board: t.b }] }, as(s, 'update'));
    expect(valueOf(s, x)).toMatchObject({ board: t.b, type: t.bugB, categories: [t.web] });
    expect(moved.result.updated[0]).toMatchObject({ type: t.bugB, typeKey: 'bug' });
    // an update by key or by id
    await s.kit.call('update', { tasks: [{ id: x, type: 'chore', categories: [] }] }, as(s, 'update'));
    expect(valueOf(s, x)).toMatchObject({ type: t.chore, categories: [] });
    const unknown = await s.kit.run('update', { tasks: [{ id: x, categories: ['nope'] }] }, as(s, 'update'));
    expect(JSON.stringify(unknown.outcome)).toContain('No such categories');
  });

  it('learns estimates by type id, whichever way the type is named', async () => {
    const s = await served();
    const t = await twoBoards(s);
    const ids = await make(s, [{ key: 'x', name: 'Fix the login', board: t.a, type: 'bug', estimate: { time: 3_600_000 } }]);
    await s.kit.call('start', { task: ids['x'] ?? '' }, as(s, 'start'));
    await s.kit.call('complete', { task: ids['x'] ?? '', actual: { time: 7_200_000 } }, as(s, 'complete'));
    const history = await s.store().db.selectFrom('history').select(['task', 'type']).execute();
    expect(history).toEqual([{ task: ids['x'], type: t.bugA }]);
    const byKey = await s.kit.call('estimate', { name: 'Fix the signup', type: 'bug', estimate: { time: 3_600_000 } }, as(s, 'estimate'));
    const time = byKey.result.suggestions.find((one) => one.measure === 'time');
    expect(time?.basedOn).toBe(1);
  });
});

describe('removal rules', () => {
  it('clears a removed type and category from the tasks that had them, and the index follows', async () => {
    const s = await served();
    const t = await twoBoards(s);
    const ids = await make(s, [{ key: 'x', name: 'On Alpha', board: t.a, type: 'bug', categories: ['web'] }]);
    const x = ids['x'] ?? '';
    expect((await s.kit.call('setup_remove', { kind: 'types', id: t.bugA }, as(s, 'setup_remove'))).result.removed).toBe(true);
    expect((await s.kit.call('setup_remove', { kind: 'categories', id: t.webA }, as(s, 'setup_remove'))).result.removed).toBe(true);
    expect(valueOf(s, x)['type']).toBeUndefined();
    expect(valueOf(s, x)['categories']).toEqual([]);
    expect((await s.store().row(x))?.type).toBeNull();
    expect((await s.store().categoriesOf([x])).get(x) ?? []).toEqual([]);
    // the task still saves (no ref names what is gone)
    await s.kit.call('update', { tasks: [{ id: x, priority: 'high' }] }, as(s, 'update'));
  });

  it('unassigns the tasks of a removed player', async () => {
    const s = await served();
    const player = await setup(s, 'player_save', { name: 'Fibrelink' });
    const ids = await make(s, [{ key: 'x', name: 'Install the line', assignee: { kind: 'player', id: player, name: 'Fibrelink' } }]);
    const x = ids['x'] ?? '';
    expect(valueOf(s, x)).toMatchObject({ assigneePlayer: player });
    await s.kit.call('setup_remove', { kind: 'players', id: player }, as(s, 'setup_remove'));
    expect(valueOf(s, x)['assignee']).toBeUndefined();
    expect(valueOf(s, x)['assigneePlayer']).toBeUndefined();
    expect((await s.store().row(x))?.assignee).toBeNull();
  });

  it('refuses a type or category that isn\'t there, as the hub does', async () => {
    const s = await served();
    const ids = await make(s, [{ key: 'x', name: 'X' }]);
    expect(() => s.kit.hub.data.save({ type: TASK, id: ids['x'] ?? '', value: Json.parse({ ...valueOf(s, ids['x'] ?? ''), type: 'rec_nope' }) })).toThrow(/type: no tasks\/TaskType rec_nope/);
  });
});

describe('the assignee as refs', () => {
  it('follows the assignee on every save by the fns', async () => {
    const s = await served();
    const player = await setup(s, 'player_save', { name: 'Hart & Co' });
    const ids = await make(s, [{ key: 'x', name: 'X', assignee: { kind: 'person', id: TEST_USER.id } }, { key: 'y', name: 'Y', assignee: { kind: 'agent', id: 'code/builder' } }]);
    const x = ids['x'] ?? '';
    expect(valueOf(s, x)).toMatchObject({ assigneePerson: TEST_USER.id });
    expect(valueOf(s, ids['y'] ?? '')['assigneePerson']).toBeUndefined();
    await s.kit.call('update', { tasks: [{ id: x, assignee: { kind: 'player', id: player } }] }, as(s, 'update'));
    expect(valueOf(s, x)).toMatchObject({ assigneePlayer: player });
    expect(valueOf(s, x)['assigneePerson']).toBeUndefined();
    await s.kit.call('update', { tasks: [{ id: x, clear: ['assignee'] }] }, as(s, 'update'));
    expect(valueOf(s, x)['assigneePlayer']).toBeUndefined();
  });

  it('puts them back in step when the assignee is changed outside the fns, and leaves a gone player\'s task unassigned', async () => {
    const s = await served();
    const ids = await make(s, [{ key: 'x', name: 'X', assignee: { kind: 'person', id: TEST_USER.id } }]);
    const x = ids['x'] ?? '';
    await saveOutside(s, x, (v) => ({ ...v, assignee: { kind: 'group', id: 'act_team' } }));
    expect(valueOf(s, x)).toMatchObject({ assigneeGroup: 'act_team' });
    expect(valueOf(s, x)['assigneePerson']).toBeUndefined();
    expect((await s.store().row(x))?.assignee).toBe('group:act_team');
    // the hidden field taken off by hand comes back
    await saveOutside(s, x, (v) => { const { assigneeGroup: _gone, ...rest } = v; return rest; });
    expect(valueOf(s, x)).toMatchObject({ assigneeGroup: 'act_team' });
    // a player removed on the Data page: the hub clears the ref, and the task is left unassigned
    const player = await setup(s, 'player_save', { name: 'Fibrelink' });
    await saveOutside(s, x, (v) => ({ ...v, assignee: { kind: 'player', id: player } }));
    expect(valueOf(s, x)).toMatchObject({ assigneePlayer: player });
    const before = Json.parse(valueOf(s, x));
    s.kit.hub.data.remove({ type: QualifiedName.parse('tasks/Player'), id: player });
    const record = s.kit.hub.data.records.get(x);
    await s.kit.recordChanged('Task', { id: x, change: 'updated', version: record?.version ?? 0, before, after: Json.parse(record?.value ?? null), by: TEST_USER.id });
    expect(valueOf(s, x)['assignee']).toBeUndefined();
    expect(valueOf(s, x)['assigneePlayer']).toBeUndefined();
  });

  it('works them out from the assignee alone', () => {
    const base = { name: 'X', state: 'open' as const, board: 'rec_b', categories: [], priority: 'normal' as const, createdBy: { actor: 'act_1', by: 'person' as const }, source: { how: 'made' as const } };
    expect(withAssigneeRefs({ ...base, assignee: { kind: 'person', id: 'act_1' } })).toMatchObject({ assigneePerson: 'act_1' });
    expect(withAssigneeRefs({ ...base, assignee: { kind: 'chat', id: 'ses_1' }, assigneePerson: 'act_1' })).not.toHaveProperty('assigneePerson');
    const inStep = { ...base, assignee: { kind: 'group' as const, id: 'act_g' }, assigneeGroup: 'act_g' };
    expect(assigneeRefsInStep(inStep)).toBe(true);
    expect(withAssigneeRefs(inStep)).toBe(inStep);
  });
});

describe('a lookup of types and categories', () => {
  it('turns a record\'s keys into ids for its board and leaves out what names nothing', () => {
    const owner = 'act_1';
    const lookup = new SetupLookup(
      [
        { id: 'rec_bug_a', value: { key: 'bug', label: 'Bug A', board: 'rec_a', owner, fields: [], measures: [], doneChecks: [], review: 'never' } },
        { id: 'rec_bug', value: { key: 'bug', label: 'Bug', owner, fields: [], measures: [], doneChecks: [], review: 'never' } },
      ],
      [{ id: 'rec_web', value: { key: 'web', label: 'Web', owner } }],
    );
    const base = { name: 'X', state: 'open' as const, priority: 'normal' as const, createdBy: { actor: owner, by: 'person' as const }, source: { how: 'made' as const } };
    expect(lookup.withIds({ ...base, board: 'rec_a', type: 'bug', categories: ['web', 'gone'] })).toMatchObject({ type: 'rec_bug_a', categories: ['rec_web'] });
    expect(lookup.withIds({ ...base, board: 'rec_b', type: 'bug', categories: [] })).toMatchObject({ type: 'rec_bug' });
    expect(lookup.withIds({ ...base, board: 'rec_b', type: 'gone', categories: [] })).not.toHaveProperty('type');
    const already = { ...base, board: 'rec_a', type: 'rec_bug_a', categories: ['rec_web'] };
    expect(lookup.withIds(already)).toBe(already);
    expect(lookup.typeIds(['bug', 'rec_x'])).toEqual(['rec_bug_a', 'rec_bug', 'rec_x']);
  });
});

describe('the move at start', () => {
  it('writes ids and assignee refs into the tasks kept with keys, moves the history\'s keys, and does it once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tasks-typerefs-'));
    cleanup.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
    const first = await served({ dir });
    const t = await twoBoards(first);
    const ids = await make(first, [
      { key: 'x', name: 'On Alpha', board: t.a, type: 'bug', categories: ['web'], assignee: { kind: 'person', id: TEST_USER.id } },
      { key: 'y', name: 'On Beta', board: t.b, type: 'bug', categories: ['web'] },
      { key: 'z', name: 'Gone type', board: t.b },
    ]);
    const x = ids['x'] ?? '';
    const y = ids['y'] ?? '';
    const z2 = ids['z'] ?? '';
    // as a hub from before refs: keys on the records and in the index and history, no assignee refs, no move noted
    const legacy = (id: string, change: Record<string, unknown>): void => {
      const record = first.kit.hub.data.records.get(id);
      if (record === undefined) { throw new Error(id); }
      const { assigneePerson: _p, ...rest } = Obj.parse(record.value);
      first.kit.hub.data.records.set(id, { ...record, value: Json.parse({ ...rest, ...change }) });
    };
    legacy(x, { type: 'bug', categories: ['web'] });
    legacy(y, { type: 'bug', categories: ['web', 'missing'] });
    legacy(z2, { type: 'removed-type' });
    const db = first.store().db;
    await db.updateTable('tasks').set({ type: 'bug' }).where('id', 'in', [x, y]).execute();
    await db.insertInto('history').values([
      { task: 'rec_old_1', type: 'bug', assignee: null, board: t.a, text: 'old', embedding: null, estimate: '{}', actual: '{}', est_time: null, act_time: 3_600_000, done_at: NOW },
      { task: 'rec_old_2', type: 'bug', assignee: null, board: t.b, text: 'old', embedding: null, estimate: '{}', actual: '{}', est_time: null, act_time: 3_600_000, done_at: NOW },
      { task: 'rec_old_3', type: 'nothing', assignee: null, board: t.b, text: 'old', embedding: null, estimate: '{}', actual: '{}', est_time: null, act_time: 3_600_000, done_at: NOW },
    ]).execute();
    await db.deleteFrom('moves').execute();
    const records = [...first.kit.hub.data.records.values()];
    await first.kit.stop();

    const again = await served({ dir, records });
    expect(valueOf(again, x)).toMatchObject({ type: t.bugA, categories: [t.webA], assigneePerson: TEST_USER.id });
    expect(valueOf(again, y)).toMatchObject({ type: t.bugB, categories: [t.web] });
    expect(valueOf(again, z2)['type']).toBeUndefined();
    expect((await again.store().row(x))?.type).toBe(t.bugA);
    expect((await again.store().categoriesOf([y])).get(y)).toEqual([t.web]);
    const history = await again.store().db.selectFrom('history').select(['task', 'type']).where('task', 'like', 'rec_old_%').orderBy('task').execute();
    expect(history).toEqual([{ task: 'rec_old_1', type: t.bugA }, { task: 'rec_old_2', type: t.bugB }, { task: 'rec_old_3', type: null }]);
    expect(await again.store().moveDone(TYPE_REFS_MOVE)).toBe(true);
    const versions = [x, y, z2].map((id) => again.kit.hub.data.records.get(id)?.version);
    const moved = [...again.kit.hub.data.records.values()];
    await again.kit.stop();

    // a second start, even with the note gone, finds nothing to change: no record saved again
    const store = await testStore(tasksMigrations, { dir });
    await new TaskStore(store.store).db.deleteFrom('moves').execute();
    await store.close();
    const third = await served({ dir, records: moved });
    expect([x, y, z2].map((id) => third.kit.hub.data.records.get(id)?.version)).toEqual(versions);
    expect(await third.store().moveDone(TYPE_REFS_MOVE)).toBe(true);
  });

  it('adds the moves table and the type index in the store migration, over a store from before', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tasks-typerefs-'));
    cleanup.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
    const before = await testStore(tasksMigrations.slice(0, 4), { dir });
    await new TaskStore(before.store).db.insertInto('history').values({ task: 'rec_h', type: 'bug', assignee: null, board: 'rec_b', text: 'old', embedding: null, estimate: '{}', actual: '{}', est_time: null, act_time: null, done_at: NOW }).execute();
    await before.close();
    const after = await testStore(tasksMigrations, { dir });
    cleanup.push(() => after.close());
    const store = new TaskStore(after.store);
    expect(await store.moveDone(TYPE_REFS_MOVE)).toBe(false);
    await store.markMove(TYPE_REFS_MOVE, NOW);
    await store.markMove(TYPE_REFS_MOVE, NOW);
    expect(await store.moveDone(TYPE_REFS_MOVE)).toBe(true);
    // the history's keys resolve once; a second pass changes nothing
    expect(await store.historyTypesToIds((key, board) => (key === 'bug' && board === 'rec_b' ? 'rec_bug' : undefined))).toBe(1);
    expect(await store.historyTypesToIds(() => 'rec_other')).toBe(0);
  });
});
