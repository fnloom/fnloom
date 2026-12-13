/**
 * Relations as record refs, with the SDK's fake hub (which checks refs and applies removal rules as the hub does) and a
 * real SQLite store: `create`, `relate`, `unrelate` and `cancel` write the refs on the task that holds each relation,
 * and the store's index follows; loops are still refused; an edit made outside the fns (`hub/record_save`, the Data
 * page) reaches the graph; removing a task clears the others' refs to it, and a board with tasks on it isn't removed;
 * repeats keep `repeatOf`; and the relations kept in the store before they were refs move into the records at start,
 * once.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Json, QualifiedName, type DataRecord, type RunInfo } from '@fnloom/core';
import { encodeValue, parseValue } from '@fnloom/sdk';
import { localStoreConnect, testStore, TEST_USER } from '@fnloom/sdk/server/testing';
import { testHub, type TestSystem } from '@fnloom/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { stored, tasks, type NewTask } from '../shared/index.ts';
import { PERSONAL_EDITION } from './access.ts';
import { Dispatcher } from './exec/dispatcher.ts';
import { createTasksImpl } from './impl.ts';
import { linksOf } from './links.ts';
import { TaskStore, tasksMigrations } from './store.ts';

/** Monday 14 December 2026, 09:00 UTC. */
const NOW = Date.UTC(2026, 11, 14, 9);

type Kit = TestSystem<'tasks', (typeof tasks)['defs']>;

interface Served {
  readonly kit: Kit;
  readonly dispatcher: Dispatcher;
  store(): TaskStore;
}

let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) { await step(); }
  cleanup = [];
});

const Obj = z.record(z.string(), z.unknown());
const TASK = QualifiedName.parse('tasks/Task');
const BOARD = QualifiedName.parse('tasks/Board');

async function served(options: { dir?: string; records?: readonly DataRecord[] } = {}): Promise<Served> {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'tasks-refs-'));
  const dispatcher = new Dispatcher({ clock: () => NOW, edition: PERSONAL_EDITION });
  const kit = await testHub(tasks, createTasksImpl({ clock: () => NOW, tick: 0, dispatcher }), {
    serve: { store: { migrations: tasksMigrations } }, host: { storeConnect: localStoreConnect(dir) }, ...(options.records === undefined ? {} : { records: options.records }),
  });
  cleanup.push(async () => { dispatcher.stop(); await kit.stop(); if (options.dir === undefined) { rmSync(dir, { recursive: true, force: true }); } });
  const store = (): TaskStore => { const found = dispatcher.store; if (found === undefined) { throw new Error('the system has not started'); } return found; };
  return { kit, dispatcher, store };
}

function as(s: Served, fn: string): { run: RunInfo } {
  return { run: s.kit.hub.runInfo(QualifiedName.parse(`tasks/${fn}`), { user: TEST_USER, time: { now: NOW, timeZone: TEST_USER.timeZone, local: '' } }) };
}

async function make(s: Served, items: NewTask[], links: Array<{ from: string; kind: 'parent' | 'blocks' | 'related' | 'duplicate' | 'repeat' | 'discovered'; to: string }> = []): Promise<Record<string, string>> {
  const outcome = await s.kit.hub.run(QualifiedName.parse('tasks/create'), encodeValue(tasks.defs.fns.create.args, { tasks: items, links }), as(s, 'create'));
  if (outcome.status !== 'done') { throw new Error(JSON.stringify(outcome)); }
  const result = z.object({ created: z.array(z.object({ key: z.string().optional(), name: z.string(), id: z.string() })) }).parse(outcome.result);
  return Object.fromEntries(result.created.map((c) => [c.key ?? c.name, c.id]));
}

/** A task's record value. */
function valueOf(s: Served, id: string): Record<string, unknown> {
  return Obj.parse(s.kit.hub.data.records.get(id)?.value);
}

/** The ids `key` maps to, for comparing refs. */
const idsOf = (ids: Record<string, string>, ...keys: string[]): string[] => keys.map((key) => ids[key] ?? key);
/** The id one key maps to. */
const idOf = (ids: Record<string, string>, key: string): string => ids[key] ?? key;

/** The store's relations touching some tasks, sorted, as `from kind to` by key. */
async function indexed(s: Served, ids: Record<string, string>): Promise<string[]> {
  const keyOf = new Map(Object.entries(ids).map(([key, id]) => [id, key]));
  return (await s.store().relationsTouching(Object.values(ids))).map((r) => {
    const ends = [keyOf.get(r.from) ?? r.from, keyOf.get(r.to) ?? r.to];
    // a related pair reads the same either way: its keys in order
    const [from, to] = r.kind === 'related' ? ends.sort() : ends;
    return `${from ?? ''} ${r.kind} ${to ?? ''}`;
  }).sort();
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

describe('relations on the records', () => {
  it('writes a plan\'s relations as refs on the tasks that hold them, saving a task again only when it names a later one', async () => {
    const s = await served();
    const ids = await make(s, [
      { key: 'launch', name: 'Launch' },
      { key: 'copy', name: 'Copy', parent: 'launch' },
      { key: 'build', name: 'Build', parent: 'launch', blockedBy: ['copy'], related: ['launch'] },
      { key: 'bug', name: 'Bug', discoveredFrom: 'launch' },
    ], [{ from: 'bug', kind: 'blocks', to: 'copy' }]);
    expect(valueOf(s, ids['copy'] ?? '')).toMatchObject({ parent: ids['launch'], waitsFor: idsOf(ids, 'bug') });
    expect(valueOf(s, ids['build'] ?? '')).toMatchObject({ parent: ids['launch'], waitsFor: idsOf(ids, 'copy'), related: idsOf(ids, 'launch') });
    expect(valueOf(s, ids['bug'] ?? '')).toMatchObject({ discoveredFrom: ids['launch'] });
    expect(valueOf(s, ids['launch'] ?? '')['related']).toBeUndefined();
    // copy names bug (given after it), so it was saved after bug: every task once
    expect(Object.values(ids).map((id) => s.kit.hub.data.records.get(id)?.version)).toEqual([1, 1, 1, 1]);
    expect(await indexed(s, ids)).toEqual(['bug blocks copy', 'bug discovered launch', 'build related launch', 'copy blocks build', 'launch parent build', 'launch parent copy']);
    const tree = await s.kit.call('related', { task: ids['launch'] ?? '', directions: ['children', 'related'] }, as(s, 'related'));
    expect(tree.result.groups.map((g) => g.tasks.map((t) => t.name).sort())).toEqual([['Build', 'Copy'], ['Build']]);
  });

  it('saves a task again when a plan\'s links make two new tasks name each other', async () => {
    const s = await served();
    // a is b's parent (b names a) and a was found while doing b (a names b): no loop, but neither can be saved first
    const ids = await make(s, [{ key: 'a', name: 'A', discoveredFrom: 'b' }, { key: 'b', name: 'B', parent: 'a' }]);
    expect(valueOf(s, ids['a'] ?? '')).toMatchObject({ discoveredFrom: ids['b'] });
    expect(valueOf(s, ids['b'] ?? '')).toMatchObject({ parent: ids['a'] });
    expect(Object.values(ids).map((id) => s.kit.hub.data.records.get(id)?.version)).toEqual([2, 1]);
    expect(await indexed(s, ids)).toEqual(['a discovered b', 'a parent b']);
  });

  it('relates and unrelates by writing the holder\'s refs, either side of a related pair, refusing loops and a second one-only link', async () => {
    const s = await served();
    const ids = await make(s, [{ key: 'a', name: 'A' }, { key: 'b', name: 'B' }, { key: 'c', name: 'C' }]);
    const a = idOf(ids, 'a');
    const b = idOf(ids, 'b');
    const c = idOf(ids, 'c');
    await s.kit.call('relate', { from: a, kind: 'blocks', to: b }, as(s, 'relate'));
    expect(valueOf(s, b)['waitsFor']).toEqual([a]);
    await s.kit.call('relate', { from: b, kind: 'blocks', to: c }, as(s, 'relate'));
    const loop = await s.kit.run('relate', { from: c, kind: 'blocks', to: a }, as(s, 'relate'));
    expect(JSON.stringify(loop.outcome)).toContain('That would make a loop');
    expect(valueOf(s, a)['waitsFor']).toBeUndefined();
    const parentLoop = await s.kit.run('relate', { from: c, kind: 'parent', to: a }, as(s, 'relate'));
    expect(JSON.stringify(parentLoop.outcome)).toContain('loop');
    await s.kit.call('relate', { from: c, kind: 'duplicate', to: a }, as(s, 'relate'));
    expect(valueOf(s, c)['duplicateOf']).toBe(a);
    const second = await s.kit.run('relate', { from: c, kind: 'duplicate', to: b }, as(s, 'relate'));
    expect(JSON.stringify(second.outcome)).toContain('already duplicates');
    // a related pair held by the other side (an edit on the Data page) comes off too
    await saveOutside(s, c, (v) => ({ ...v, related: [a] }));
    expect(await s.store().relationsTouching([a], ['related'])).toHaveLength(1);
    const off = await s.kit.call('unrelate', { from: a, kind: 'related', to: c }, as(s, 'unrelate'));
    expect(off.result.removed).toBe(true);
    expect(valueOf(s, c)['related']).toBeUndefined();
    await s.kit.call('unrelate', { from: a, kind: 'blocks', to: b }, as(s, 'unrelate'));
    expect(valueOf(s, b)['waitsFor']).toBeUndefined();
    expect(await s.store().relationsTouching([a], ['blocks'])).toEqual([]);
    const ready = await s.kit.call('ready', {}, as(s, 'ready'));
    expect(ready.result.tasks.map((t) => t.name)).toContain('B');
  });

  it('cancels a duplicate with its duplicateOf ref', async () => {
    const s = await served();
    const ids = await make(s, [{ key: 'a', name: 'A' }, { key: 'b', name: 'B' }]);
    await s.kit.call('cancel', { task: ids['b'] ?? '', duplicateOf: ids['a'] ?? '' }, as(s, 'cancel'));
    expect(valueOf(s, ids['b'] ?? '')).toMatchObject({ state: 'cancelled', duplicateOf: ids['a'] });
    const dupes = await s.kit.call('related', { task: ids['a'] ?? '', directions: ['duplicates'], states: ['cancelled'] }, as(s, 'related'));
    expect(dupes.result.groups[0]?.tasks.map((t) => t.name)).toEqual(['B']);
  });
});

describe('edits made outside the fns', () => {
  it('reach the graph: a blocker added on the record holds its task up, and taken off frees it', async () => {
    const s = await served();
    const ids = await make(s, [{ key: 'a', name: 'A' }, { key: 'b', name: 'B' }]);
    const a = idOf(ids, 'a');
    const b = idOf(ids, 'b');
    await saveOutside(s, b, (v) => ({ ...v, waitsFor: [a] }));
    let ready = await s.kit.call('ready', {}, as(s, 'ready'));
    expect(ready.result.tasks.map((t) => t.name)).toEqual(['A']);
    const got = await s.kit.call('get', { task: b }, as(s, 'get'));
    expect(got.result.view.blockedBy).toEqual([a]);
    await saveOutside(s, b, (v) => { const { waitsFor: _gone, ...rest } = v; return rest; });
    ready = await s.kit.call('ready', {}, as(s, 'ready'));
    expect(ready.result.tasks.map((t) => t.name).sort()).toEqual(['A', 'B']);
  });

  it('refuses a ref to a task that isn\'t there, as the hub does', () => {
    return served().then(async (s) => {
      const ids = await make(s, [{ key: 'a', name: 'A' }]);
      expect(() => s.kit.hub.data.save({ type: TASK, id: ids['a'] ?? '', value: Json.parse({ ...valueOf(s, ids['a'] ?? ''), waitsFor: ['rec_nope'] }) })).toThrow(/waitsFor: no tasks\/Task rec_nope/);
    });
  });
});

describe('removal rules', () => {
  it('clears the refs to a removed task from the tasks that held them, and the index follows', async () => {
    const s = await served();
    const ids = await make(s, [{ key: 'a', name: 'A' }, { key: 'b', name: 'B', blockedBy: ['a'], related: ['a'] }, { key: 'c', name: 'C', parent: 'a' }]);
    const a = idOf(ids, 'a');
    const b = idOf(ids, 'b');
    const c = idOf(ids, 'c');
    const before = new Map([b, c].map((id) => [id, Json.parse(Obj.parse(s.kit.hub.data.records.get(id)?.value))]));
    s.kit.hub.data.remove({ type: TASK, id: a });
    expect(valueOf(s, b)['waitsFor']).toEqual([]);
    expect(valueOf(s, b)['related']).toEqual([]);
    expect(valueOf(s, c)['parent']).toBeUndefined();
    await s.kit.recordChanged('Task', { id: a, change: 'removed', version: 2, by: TEST_USER.id });
    for (const id of [b, c]) {
      const record = s.kit.hub.data.records.get(id);
      await s.kit.recordChanged('Task', { id, change: 'updated', version: record?.version ?? 0, before: before.get(id) ?? null, after: Json.parse(record?.value ?? null), by: TEST_USER.id });
    }
    expect(await s.store().relationsTouching([a, b, c])).toEqual([]);
    const ready = await s.kit.call('ready', {}, as(s, 'ready'));
    expect(ready.result.tasks.map((t) => t.name).sort()).toEqual(['B', 'C']);
  });

  it('refuses to remove a board with tasks on it, here and on the hub', async () => {
    const s = await served();
    await make(s, [{ key: 'a', name: 'A' }]);
    const board = s.kit.records('Board')[0]?.id ?? '';
    const run = await s.kit.run('setup_remove', { kind: 'boards', id: board }, as(s, 'setup_remove'));
    expect(JSON.stringify(run.outcome)).toContain('still has tasks');
    expect(() => s.kit.hub.data.remove({ type: BOARD, id: board })).toThrow(/refuse its removal/);
  });
});

describe('repeats', () => {
  it('keeps a repeat\'s repeatOf ref, and walks the series by it', async () => {
    const s = await served();
    const first = await make(s, [{ key: 'w1', name: 'Water the plants' }]);
    const next = await make(s, [{ key: 'w2', name: 'Water the plants', repeatOf: first['w1'] ?? '' }]);
    const after = await make(s, [{ key: 'w3', name: 'Water the plants', repeatOf: next['w2'] ?? '' }]);
    expect(valueOf(s, after['w3'] ?? '')).toMatchObject({ repeatOf: next['w2'], source: { how: 'repeat', from: next['w2'] } });
    const series = await s.kit.call('related', { task: first['w1'] ?? '', directions: ['repeats'] }, as(s, 'related'));
    expect(series.result.groups[0]?.tasks.map((t) => t.id)).toEqual([next['w2'], after['w3']]);
  });
});

describe('moving the store\'s relations into the records', () => {
  it('writes the old table\'s relations into the records that hold them at start, once, dropping what names a task that is gone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tasks-refs-'));
    cleanup.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
    const first = await served({ dir });
    const ids = await make(first, [{ key: 'a', name: 'A' }, { key: 'b', name: 'B' }, { key: 'c', name: 'C' }, { key: 'd', name: 'D' }]);
    const a = idOf(ids, 'a');
    const b = idOf(ids, 'b');
    const c = idOf(ids, 'c');
    const d = idOf(ids, 'd');
    // as a hub from before refs: the relations in the store's old table, none on the records, and the index
    // filled from the old table (as the 004 migration does)
    const legacy = [
      { from_id: a, to_id: b, kind: 'parent' }, { from_id: a, to_id: c, kind: 'blocks' }, { from_id: b, to_id: c, kind: 'blocks' },
      { from_id: a < d ? a : d, to_id: a < d ? d : a, kind: 'related' }, { from_id: d, to_id: a, kind: 'duplicate' }, { from_id: d, to_id: b, kind: 'duplicate' },
      { from_id: c, to_id: 'rec_gone', kind: 'discovered' },
    ];
    await first.store().db.insertInto('relations').values(legacy.map((r) => ({ ...r, created_by: 'act_tester', at: NOW }))).execute();
    await first.store().db.insertInto('links').values(legacy.map((r) => ({ holder: ['parent', 'blocks'].includes(r.kind) ? r.to_id : r.from_id, ...r, at: NOW }))).execute();
    const records = [...first.kit.hub.data.records.values()];
    await first.kit.stop();

    const again = await served({ dir, records });
    expect(valueOf(again, b)).toMatchObject({ parent: a });
    expect(valueOf(again, c)['waitsFor']).toEqual(expect.arrayContaining([a, b]));
    expect(valueOf(again, a < d ? a : d)['related']).toEqual([a < d ? d : a]);
    // one duplicate kept, the other dropped (a task duplicates one other); the gone task's link dropped
    expect(valueOf(again, d)['duplicateOf']).toBe(a);
    expect(valueOf(again, c)['discoveredFrom']).toBeUndefined();
    expect(await again.store().legacyRelations()).toEqual([]);
    // the index is the records' now, the dropped links gone from it
    const held = [a, b, c, d].flatMap((id) => linksOf(id, parseValue(stored.Task, again.kit.hub.data.records.get(id)?.value))).map((r) => `${r.from} ${r.kind} ${r.to}`).sort();
    expect((await again.store().relationsTouching([a, b, c, d])).map((r) => `${r.from} ${r.kind} ${r.to}`).sort()).toEqual(held);
    const versions = [a, b, c, d].map((id) => again.kit.hub.data.records.get(id)?.version);
    const moved = [...again.kit.hub.data.records.values()];
    await again.kit.stop();

    // a second start finds nothing left to move: no record saved again
    const third = await served({ dir, records: moved });
    expect([a, b, c, d].map((id) => third.kit.hub.data.records.get(id)?.version)).toEqual(versions);
    const ready = await third.kit.call('ready', {}, as(third, 'ready'));
    expect(ready.result.tasks.map((t) => t.name).sort()).toEqual(['B', 'D']);
  });

  it('fills the links index from the old table in the store migration', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tasks-refs-'));
    cleanup.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
    const before = await testStore(tasksMigrations.slice(0, 3), { dir });
    await new TaskStore(before.store).db.insertInto('relations').values([
      { from_id: 'rec_p', to_id: 'rec_c', kind: 'parent', created_by: 'act_tester', at: NOW },
      { from_id: 'rec_x', to_id: 'rec_y', kind: 'blocks', created_by: 'act_tester', at: NOW },
      { from_id: 'rec_x', to_id: 'rec_z', kind: 'related', created_by: 'act_tester', at: NOW },
    ]).execute();
    await before.close();
    const after = await testStore(tasksMigrations, { dir });
    cleanup.push(() => after.close());
    const store = new TaskStore(after.store);
    expect((await store.heldBy('rec_c')).map((r) => r.kind)).toEqual(['parent']);
    expect((await store.heldBy('rec_y')).map((r) => r.kind)).toEqual(['blocks']);
    expect((await store.heldBy('rec_x')).map((r) => r.kind)).toEqual(['related']);
    expect(await store.orderingRelations()).toHaveLength(2);
  });
});
