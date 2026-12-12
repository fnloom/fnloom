/**
 * Sub-statuses and styles with the SDK's fake hub and a real SQLite store: a sub-status set only from its state's list
 * (kept in its configured spelling) by `set_sub_status`, `update` and `create`, recorded in the history; reset to the
 * new state's default on every state change (set_state, start, claim, release, a lapsed claim swept by a fn and by
 * the dispatcher, complete, fail, cancel, reopen, an edit made outside the fns, and the catch-up at start); kept and
 * flagged as unlisted when the config drops it; filtered and grouped by text across states; the config's styles in
 * `setup_records`; and the store migration that adds the columns.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActorId, Json, QualifiedName, Run, RunId, type DataRecord, type RunInfo, type RunSettled } from '@fnloom/core';
import { encodeValue } from '@fnloom/sdk';
import { localStoreConnect, testStore, TEST_USER } from '@fnloom/sdk/server/testing';
import { testHub, type TestSystem } from '@fnloom/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { subStatusGroups, tasks, type LimitsInput, type NewTask } from '../shared/index.ts';
import { PERSONAL_EDITION } from './access.ts';
import { Dispatcher } from './exec/dispatcher.ts';
import { createTasksImpl } from './impl.ts';
import { TaskStore, tasksMigrations } from './store.ts';

const MINUTE = 60_000;
/** Monday 14 December 2026, 09:00 UTC. */
const NOW = Date.UTC(2026, 11, 14, 9);

type Kit = TestSystem<'tasks', (typeof tasks)['defs']>;

/** Open starts at "Triage"; active has "Coding" (its default) and "Waiting on vendor", which open has too. */
const CONFIG: LimitsInput = {
  states: [
    { state: 'open', subStatuses: [{ text: 'Triage' }, { text: 'Waiting on vendor', color: '#aa0000' }], defaultSubStatus: 'Triage' },
    { state: 'active', subStatuses: [{ text: 'Coding' }, { text: 'waiting on vendor' }], defaultSubStatus: 'coding' },
    { state: 'waiting', subStatuses: [{ text: 'Customer' }] },
    { state: 'failed', subStatuses: [{ text: 'Needs a person' }], defaultSubStatus: 'Needs a person' },
  ],
  priorities: [{ priority: 'urgent', color: '#ff0000', icon: 'warning' }],
  markers: { overdue: '#000000' },
};

interface Served {
  readonly kit: Kit;
  readonly clock: { t: number };
  readonly dispatcher: Dispatcher;
  store(): TaskStore;
}

let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) { await step(); }
  cleanup = [];
});

const RunArg = z.object({ run: z.string() });
const Obj = z.record(z.string(), z.unknown());

async function served(config: LimitsInput = CONFIG, options: { dir?: string; records?: readonly DataRecord[] } = {}): Promise<Served> {
  const clock = { t: NOW };
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'tasks-sub-'));
  const dispatcher = new Dispatcher({ clock: () => clock.t, edition: PERSONAL_EDITION });
  const kit = await testHub(tasks, createTasksImpl({ clock: () => clock.t, tick: 0, dispatcher }), {
    serve: { store: { migrations: tasksMigrations } }, host: { storeConnect: localStoreConnect(dir) }, config, ...(options.records === undefined ? {} : { records: options.records }),
  });
  cleanup.push(async () => { dispatcher.stop(); await kit.stop(); if (options.dir === undefined) { rmSync(dir, { recursive: true, force: true }); } });
  const settle = kit.hub.onCall;
  kit.hub.onCall = async (call): Promise<RunSettled> => {
    if (call.fn === 'hub/run_get') {
      const run = RunArg.parse(call.args).run;
      return { status: 'done', result: Json.parse(Run.parse({
        id: run, fn: 'demo/agent', fnVersion: '1', kind: 'native', system: 'demo', root: run, turn: 'trn_1', key: run, actor: 'act_coder', caller: 'act_tester', args: {},
        status: 'running', allowed: { cancel: true, pause: false, background: true }, cost: 0, totalCost: 0, priority: 'interactive', background: false, attempt: 1, errors: [], stateChanges: [], createdAt: NOW,
      })) };
    }
    return settle(call);
  };
  const store = (): TaskStore => { const found = dispatcher.store; if (found === undefined) { throw new Error('the system has not started'); } return found; };
  return { kit, clock, dispatcher, store };
}

/** A run as the person, or as an agent in its own run. */
function as(s: Served, fn: string, who: { agent?: string; run?: string } = {}): { run: RunInfo } {
  return {
    run: s.kit.hub.runInfo(QualifiedName.parse(`tasks/${fn}`), {
      user: TEST_USER, time: { now: s.clock.t, timeZone: TEST_USER.timeZone, local: '' },
      ...(who.agent === undefined ? {} : { caller: ActorId.parse(who.agent), parent: RunId.parse(who.run ?? 'run_agentwork') }),
    }),
  };
}
const AGENT = { agent: 'act_coder', run: 'run_coder1' };
const OTHER = { agent: 'act_writer', run: 'run_writer1' };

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

/** A task's sub-status: on its record, and in its index row. */
async function subOf(s: Served, id: string): Promise<[unknown, string | null | undefined]> {
  return [valueOf(s, id)['subStatus'], (await s.store().row(id))?.sub_status];
}

/** A task record as the hub keeps it, changed by `change` (as the Data page would). */
function changed(s: Served, id: string, change: (value: Record<string, unknown>) => Record<string, unknown>): { before: Json; after: Json; version: number } {
  const record = s.kit.hub.data.records.get(id);
  if (record === undefined) { throw new Error(`no record ${id}`); }
  const before = Obj.parse(record.value);
  const after = Json.parse(change({ ...before }));
  s.kit.hub.data.records.set(id, { ...record, value: after, version: record.version + 1 });
  return { before: Json.parse(before), after, version: record.version + 1 };
}

describe('setting a sub-status', () => {
  it('takes only its state\'s sub-statuses, in their configured spelling, and records the change', async () => {
    const s = await served();
    const ids = await make(s, [{ key: 'a', name: 'A' }]);
    const a = ids['a'] ?? '';
    // a new task starts at its state's default
    expect(await subOf(s, a)).toEqual(['Triage', 'Triage']);
    const set = await s.kit.call('set_sub_status', { task: a, subStatus: '  WAITING on vendor ', note: 'Asked them.' }, as(s, 'set_sub_status'));
    expect(set.result.task.subStatus).toBe('Waiting on vendor');
    expect(await subOf(s, a)).toEqual(['Waiting on vendor', 'Waiting on vendor']);
    const wrong = await s.kit.run('set_sub_status', { task: a, subStatus: 'Coding' }, as(s, 'set_sub_status'));
    expect(JSON.stringify(wrong.outcome)).toContain('\\"Coding\\" is not a sub-status of open (Open); it is one of \\"Triage\\", \\"Waiting on vendor\\"');
    await s.kit.call('set_sub_status', { task: a }, as(s, 'set_sub_status'));
    expect(await subOf(s, a)).toEqual([undefined, null]);
    const history = await s.kit.call('history', { task: a }, as(s, 'history'));
    expect(history.result.transitions.map((t) => [t.from, t.to, t.fromSubStatus, t.subStatus, t.note])).toEqual([
      [undefined, 'open', undefined, 'Triage', 'Made.'],
      ['open', 'open', 'Triage', 'Waiting on vendor', 'Asked them.'],
      ['open', 'open', 'Waiting on vendor', undefined, undefined],
    ]);
  });

  it('is set and cleared by update and create too, checked against the task\'s state', async () => {
    const s = await served();
    const ids = await make(s, [{ key: 'a', name: 'A', subStatus: 'waiting on vendor' }, { key: 'd', name: 'Draft', state: 'draft' }]);
    expect(await subOf(s, ids['a'] ?? '')).toEqual(['Waiting on vendor', 'Waiting on vendor']);
    // draft has no sub-statuses
    expect(await subOf(s, ids['d'] ?? '')).toEqual([undefined, null]);
    const refused = await s.kit.run('create', { tasks: [{ name: 'B', subStatus: 'Coding' }] }, as(s, 'create'));
    expect(JSON.stringify(refused.outcome)).toContain('not a sub-status of open');
    await s.kit.call('update', { tasks: [{ id: ids['a'] ?? '', subStatus: 'triage' }] }, as(s, 'update'));
    expect(await subOf(s, ids['a'] ?? '')).toEqual(['Triage', 'Triage']);
    const bad = await s.kit.run('update', { tasks: [{ id: ids['a'] ?? '', subStatus: 'Customer' }] }, as(s, 'update'));
    expect(JSON.stringify(bad.outcome)).toContain('not a sub-status of open');
    await s.kit.call('update', { tasks: [{ id: ids['a'] ?? '', clear: ['subStatus'] }] }, as(s, 'update'));
    expect(await subOf(s, ids['a'] ?? '')).toEqual([undefined, null]);
    const setup = await s.kit.call('setup', { kinds: [] }, as(s, 'setup'));
    expect(setup.result.subStatuses).toEqual([
      { state: 'open', subStatuses: ['Triage', 'Waiting on vendor'], default: 'Triage' },
      { state: 'active', subStatuses: ['Coding', 'waiting on vendor'], default: 'Coding' },
      { state: 'waiting', subStatuses: ['Customer'] },
      { state: 'failed', subStatuses: ['Needs a person'], default: 'Needs a person' },
    ]);
  });
});

describe('every state change resets the sub-status', () => {
  it('through set_state, start, complete, reopen, fail and cancel', async () => {
    const s = await served();
    const ids = await make(s, [{ key: 'a', name: 'A' }, { key: 'b', name: 'B' }, { key: 'c', name: 'C' }]);
    const a = ids['a'] ?? '';
    await s.kit.call('set_sub_status', { task: a, subStatus: 'Waiting on vendor' }, as(s, 'set_sub_status'));
    // the same text is listed under active, but a move carrying it over still resets to active's default
    await s.kit.call('start', { task: a }, as(s, 'start'));
    expect(await subOf(s, a)).toEqual(['Coding', 'Coding']);
    await s.kit.call('set_state', { task: a, state: 'waiting' }, as(s, 'set_state'));
    expect(await subOf(s, a)).toEqual([undefined, null]);
    await s.kit.call('set_sub_status', { task: a, subStatus: 'customer' }, as(s, 'set_sub_status'));
    await s.kit.call('set_state', { task: a, state: 'open' }, as(s, 'set_state'));
    expect(await subOf(s, a)).toEqual(['Triage', 'Triage']);
    await s.kit.call('complete', { task: a, result: 'Done.' }, as(s, 'complete'));
    expect(await subOf(s, a)).toEqual([undefined, null]);
    await s.kit.call('set_state', { task: a, state: 'open' }, as(s, 'set_state'));
    expect(await subOf(s, a)).toEqual(['Triage', 'Triage']);
    const history = await s.kit.call('history', { task: a }, as(s, 'history'));
    expect(history.result.transitions.filter((t) => t.from !== t.to).map((t) => [t.to, t.fromSubStatus, t.subStatus])).toEqual([
      ['open', undefined, 'Triage'], ['active', 'Waiting on vendor', 'Coding'], ['waiting', 'Coding', undefined], ['open', 'Customer', 'Triage'], ['done', 'Triage', undefined], ['open', undefined, 'Triage'],
    ]);
    const b = ids['b'] ?? '';
    await s.kit.call('start', { task: b }, as(s, 'start'));
    await s.kit.call('fail', { task: b, reason: 'Broke.' }, as(s, 'fail'));
    expect(await subOf(s, b)).toEqual(['Needs a person', 'Needs a person']);
    await s.kit.call('cancel', { task: ids['c'] ?? '' }, as(s, 'cancel'));
    expect(await subOf(s, ids['c'] ?? '')).toEqual([undefined, null]);
  });

  it('through claim, release, and a lapsed claim swept by a fn and by the dispatcher', async () => {
    const s = await served();
    const ids = await make(s, [{ key: 'a', name: 'A' }, { key: 'b', name: 'B' }]);
    const a = ids['a'] ?? '';
    const b = ids['b'] ?? '';
    await s.kit.call('claim', { task: a, lease: 10 * MINUTE }, as(s, 'claim', AGENT));
    expect(await subOf(s, a)).toEqual(['Coding', 'Coding']);
    await s.kit.call('release', { task: a }, as(s, 'release', AGENT));
    expect(await subOf(s, a)).toEqual(['Triage', 'Triage']);
    // a lapsed claim, swept by another agent's claim
    await s.kit.call('claim', { task: a, lease: 10 * MINUTE }, as(s, 'claim', AGENT));
    await s.kit.call('set_sub_status', { task: a, subStatus: 'Waiting on vendor' }, as(s, 'set_sub_status', AGENT));
    s.clock.t += 20 * MINUTE;
    await s.kit.call('claim', { task: b, lease: 10 * MINUTE }, as(s, 'claim', OTHER));
    expect(await subOf(s, a)).toEqual(['Triage', 'Triage']);
    // a lapsed claim, swept by the dispatcher
    s.clock.t += 20 * MINUTE;
    await s.dispatcher.tick();
    expect(await subOf(s, b)).toEqual(['Triage', 'Triage']);
    expect((await s.store().transitions(b)).at(-1)).toMatchObject({ from_state: 'active', to_state: 'open', from_sub: 'Coding', to_sub: 'Triage' });
  });

  it('through an edit made outside the fns, saving the record again; a change that picks a listed one keeps it', async () => {
    const s = await served();
    const ids = await make(s, [{ key: 'a', name: 'A' }, { key: 'b', name: 'B' }]);
    const a = ids['a'] ?? '';
    const moved = changed(s, a, (v) => ({ ...v, state: 'active' }));
    await s.kit.recordChanged('Task', { id: a, change: 'updated', version: moved.version, before: moved.before, after: moved.after, by: TEST_USER.id });
    expect(await subOf(s, a)).toEqual(['Coding', 'Coding']);
    expect((await s.store().transitions(a)).at(-1)).toMatchObject({ from_state: 'open', to_state: 'active', from_sub: 'Triage', to_sub: 'Coding' });
    const b = ids['b'] ?? '';
    const picked = changed(s, b, (v) => ({ ...v, state: 'active', subStatus: 'waiting on vendor' }));
    await s.kit.recordChanged('Task', { id: b, change: 'updated', version: picked.version, before: picked.before, after: picked.after, by: TEST_USER.id });
    expect(await subOf(s, b)).toEqual(['waiting on vendor', 'waiting on vendor']);
  });

  it('through the catch-up at start, for a task moved while the system was away', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tasks-sub-'));
    cleanup.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
    const first = await served(CONFIG, { dir });
    const ids = await make(first, [{ key: 'a', name: 'A' }]);
    const a = ids['a'] ?? '';
    changed(first, a, (v) => ({ ...v, state: 'waiting' }));
    const records = [...first.kit.hub.data.records.values()];
    await first.kit.stop();
    const again = await served(CONFIG, { dir, records });
    await again.dispatcher.tick();
    expect(await subOf(again, a)).toEqual([undefined, null]);
    expect(await again.store().row(a)).toMatchObject({ state: 'waiting', version: again.kit.hub.data.records.get(a)?.version });
  });
});

describe('when the config changes', () => {
  it('keeps a sub-status its state no longer lists, flagged, until the next state change', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tasks-sub-'));
    cleanup.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
    const first = await served(CONFIG, { dir });
    const ids = await make(first, [{ key: 'a', name: 'A' }]);
    const a = ids['a'] ?? '';
    const records = [...first.kit.hub.data.records.values()];
    await first.kit.stop();
    const again = await served({ states: [{ state: 'open', subStatuses: [{ text: 'Fresh' }], defaultSubStatus: 'Fresh' }] }, { dir, records });
    const graph = await again.kit.call('graph', {}, as(again, 'graph'));
    expect(graph.result.tasks.map((t) => [t.subStatus, t.subStatusUnlisted])).toEqual([['Triage', true]]);
    const got = await again.kit.call('get', { task: a }, as(again, 'get'));
    expect(got.result.view.subStatusUnlisted).toBe(true);
    await again.kit.call('start', { task: a }, as(again, 'start'));
    await again.kit.call('set_state', { task: a, state: 'open' }, as(again, 'set_state'));
    expect(await subOf(again, a)).toEqual(['Fresh', 'Fresh']);
  });
});

describe('grouping and filtering by text', () => {
  it('finds the same sub-status under different states as one, and groups them as one column', async () => {
    const s = await served();
    const ids = await make(s, [{ key: 'a', name: 'Open one' }, { key: 'b', name: 'Active one' }, { key: 'c', name: 'Triage one' }]);
    await s.kit.call('set_sub_status', { task: ids['a'] ?? '', subStatus: 'Waiting on vendor' }, as(s, 'set_sub_status'));
    await s.kit.call('start', { task: ids['b'] ?? '' }, as(s, 'start'));
    await s.kit.call('set_sub_status', { task: ids['b'] ?? '', subStatus: 'WAITING ON VENDOR' }, as(s, 'set_sub_status'));
    const found = await s.kit.call('search', { subStatuses: [' waiting on Vendor'], sort: 'name' }, as(s, 'search'));
    expect(found.result.tasks.map((t) => [t.name, t.state, t.subStatus])).toEqual([['Active one', 'active', 'waiting on vendor'], ['Open one', 'open', 'Waiting on vendor']]);
    const sorted = await s.kit.call('search', { sort: 'subStatus' }, as(s, 'search'));
    // by text: "triage" before "waiting on vendor" (both spellings together)
    expect(sorted.result.tasks.map((t) => t.subStatus?.toLowerCase())).toEqual(['triage', 'waiting on vendor', 'waiting on vendor']);
    const graph = await s.kit.call('graph', { subStatuses: ['waiting on vendor'] }, as(s, 'graph'));
    expect(graph.result.tasks).toHaveLength(2);
    const groups = subStatusGroups(CONFIG, graph.result.tasks.map((t) => t.subStatus));
    expect(groups.find((g) => g.key === 'waiting on vendor')).toMatchObject({ label: 'Waiting on vendor', states: ['open', 'active'] });
    const table = await s.kit.call('table', {}, as(s, 'table'));
    const column = table.result.columns.findIndex((c) => c.name === 'sub_status');
    expect(table.result.rows.map((row) => row[column]).sort()).toEqual(['Triage', 'Waiting on vendor', 'waiting on vendor']);
  });

  it('gives the pages the config\'s styles, without the limits', async () => {
    const s = await served({ ...CONFIG, lease: 5 * MINUTE });
    const records = await s.kit.call('setup_records', {}, as(s, 'setup_records'));
    expect(records.result.styles).toEqual({ states: CONFIG.states, priorities: CONFIG.priorities, markers: CONFIG.markers });
  });
});

describe('the store migration', () => {
  it('adds the sub-status columns to the index and the transitions', async () => {
    const opened = await testStore(tasksMigrations);
    cleanup.push(() => opened.close());
    const index = new TaskStore(opened.store);
    await index.putTask({
      id: 'rec_t1', board: 'rec_b', name: 'T', state: 'open', sub_status: 'Waiting on vendor', sub_key: 'waiting on vendor', type: null, assignee: null, executor: null, priority: 'normal',
      due: null, start_at: null, scheduled: null, est_time: null, created: NOW, updated: NOW, done_at: null, version: 1,
    }, []);
    expect(await index.row('rec_t1')).toMatchObject({ sub_status: 'Waiting on vendor', sub_key: 'waiting on vendor' });
    expect((await index.find({ subKeys: ['waiting on vendor'] }, 'urgency', { offset: 0, limit: 10 })).rows.map((r) => r.id)).toEqual(['rec_t1']);
    expect((await index.find({ subKeys: ['triage'] }, 'urgency', { offset: 0, limit: 10 })).rows).toEqual([]);
    await index.addTransition({ task: 'rec_t1', from: 'open', to: 'open', fromSub: 'Triage', toSub: 'Waiting on vendor', by: 'act_tester', run: undefined, note: undefined, at: NOW });
    expect(await index.transitions('rec_t1')).toMatchObject([{ from_sub: 'Triage', to_sub: 'Waiting on vendor' }]);
  });
});
