/**
 * The tasks fns with the SDK's fake hub and a real SQLite store: a plan made in one call (keys, parents, blockers,
 * the person's own board made once), refused whole when a link would close a loop; ready, levels, related, search
 * and the critical path read from the store; claims with leases (one winner, renew, release, a lapsed lease taken by
 * another agent); complete with the type's done checks, review for agents' work, open children offered to close,
 * spend from the task's runs, and the estimate history it feeds; cancel unblocking dependents and telling their
 * assignees; board roles for a member; agents' caps; type proposals and their card; and the index rebuilt from a
 * record changed outside the system.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActorId, Json, QualifiedName, Run, RunId, type RunInfo, type UserInfo } from '@fnloom/core';
import { z } from 'zod';
import { localStoreConnect, testStore, TEST_USER } from '@fnloom/sdk/server/testing';
import { testHub, type TestSystem } from '@fnloom/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { tasks, type LimitsInput } from '../shared/index.ts';
import { createTasksImpl } from './impl.ts';
import { instantOf } from './service.ts';
import { onRecordChanged } from './records.ts';
import { TaskStore, tasksMigrations } from './store.ts';

const HOUR = 3_600_000;
/** Monday 14 December 2026, 09:00 UTC. */
const NOW = Date.UTC(2026, 11, 14, 9);

type Kit = TestSystem<'tasks', (typeof tasks)['defs']>;

interface Served {
  readonly kit: Kit;
  readonly clock: { t: number };
  /** What `hub/run_get` says each run has spent. */
  readonly spend: Map<string, number>;
}

let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) { await step(); }
  cleanup = [];
});

async function served(config: LimitsInput = {}): Promise<Served> {
  const clock = { t: NOW };
  const dir = mkdtempSync(join(tmpdir(), 'tasks-fns-'));
  const kit = await testHub(tasks, createTasksImpl({ clock: () => clock.t }), { serve: { store: { migrations: tasksMigrations } }, host: { storeConnect: localStoreConnect(dir) }, config });
  cleanup.push(async () => { await kit.stop(); rmSync(dir, { recursive: true, force: true }); });
  const spend = new Map<string, number>();
  const settle = kit.hub.onCall;
  kit.hub.onCall = (call) => {
    if (call.fn === 'hub/run_get') {
      const run = RunArg.parse(call.args).run;
      return Promise.resolve({ status: 'done', result: runOf(run, spend.get(run) ?? 0) });
    }
    return settle(call);
  };
  return { kit, clock, spend };
}

const RunArg = z.object({ run: z.string() });
const Named = z.object({ name: z.string() });
const Stated = z.object({ state: z.string() });

/** A run as `hub/run_get` gives it, having spent `totalCost`. */
function runOf(id: string, totalCost: number): Json {
  return Json.parse(Run.parse({
    id, fn: 'demo/agent', fnVersion: '1', kind: 'native', system: 'demo', root: id, turn: 'trn_1', key: id, actor: 'act_coder', caller: 'act_tester', args: {},
    status: 'running', allowed: { cancel: true, pause: false, background: true }, cost: 0, totalCost, priority: 'interactive', background: false, attempt: 1,
    errors: [], stateChanges: [], createdAt: NOW,
  }));
}

const MEMBER: UserInfo = { ...TEST_USER, id: ActorId.parse('act_member'), name: 'Mo Member', role: 'member' };

/** A run as the person (the default) or as an agent working in its own run. */
function as(s: Served, fn: string, who: { user?: UserInfo; agent?: string; run?: string } = {}): { run: RunInfo } {
  const user = who.user ?? TEST_USER;
  return {
    run: s.kit.hub.runInfo(QualifiedName.parse(`tasks/${fn}`), {
      user,
      time: { now: s.clock.t, timeZone: user.timeZone, local: '' },
      ...(who.agent === undefined ? {} : { caller: ActorId.parse(who.agent), parent: RunId.parse(who.run ?? 'run_agentwork') }),
    }),
  };
}

const AGENT = { agent: 'act_coder', run: 'run_coder1' };
const OTHER_AGENT = { agent: 'act_writer', run: 'run_writer1' };

/** The launch plan: copy and design at once, then build, then ship, all under launch. */
async function plan(s: Served): Promise<Record<string, string>> {
  const { result } = await s.kit.call('create', {
    tasks: [
      { key: 'launch', name: 'Launch the pricing page' },
      { key: 'copy', name: 'Write the page copy', parent: 'launch', estimate: { time: 2 * HOUR } },
      { key: 'design', name: 'Design the page', parent: 'launch', estimate: { time: 3 * HOUR } },
      { key: 'build', name: 'Build the page', parent: 'launch', blockedBy: ['copy', 'design'], estimate: { time: 4 * HOUR } },
      { key: 'ship', name: 'Publish it', parent: 'launch', blockedBy: ['build'], estimate: { time: HOUR }, due: '2026-12-14T15:00Z' },
    ],
  }, as(s, 'create'));
  return Object.fromEntries(result.created.map((c) => [c.key ?? c.name, c.id]));
}

describe('create', () => {
  it('makes a whole plan in one call on the person\'s own board, with what is ready', async () => {
    const s = await served();
    const { result } = await s.kit.call('create', { tasks: [{ key: 'a', name: 'A' }, { key: 'b', name: 'B', blockedBy: ['a'] }] }, as(s, 'create'));
    expect(result.created.map((c) => [c.key, c.ready])).toEqual([['a', true], ['b', false]]);
    expect(result.relations).toBe(1);
    const boards = s.kit.records('Board');
    expect(boards.map((b) => Named.parse(b.value).name)).toEqual(['My tasks']);
    // a second call uses the same board
    await s.kit.call('create', { tasks: [{ name: 'C' }] }, as(s, 'create'));
    expect(s.kit.records('Board')).toHaveLength(1);
    const ids = await plan(s);
    expect(Object.keys(ids)).toEqual(['launch', 'copy', 'design', 'build', 'ship']);
  });

  it('refuses the whole call when a link would close a loop, saving nothing', async () => {
    const s = await served();
    const run = await s.kit.run('create', {
      tasks: [{ key: 'a', name: 'A' }, { key: 'b', name: 'B', blockedBy: ['a'] }],
      links: [{ from: 'b', kind: 'blocks', to: 'a' }],
    }, as(s, 'create'));
    expect(run.outcome.status).toBe('invalid-input');
    expect(JSON.stringify(run.outcome)).toContain('That would make a loop');
    expect(s.kit.records('Task')).toHaveLength(0);
  });

  it('refuses unknown keys, types and categories with the path to fix', async () => {
    const s = await served();
    const unknown = await s.kit.run('create', { tasks: [{ name: 'A', blockedBy: ['nope'] }] }, as(s, 'create'));
    expect(JSON.stringify(unknown.outcome)).toContain('tasks.0.blockedBy.0');
    const type = await s.kit.run('create', { tasks: [{ name: 'A', type: 'bug' }] }, as(s, 'create'));
    expect(JSON.stringify(type.outcome)).toContain('no task type');
    const category = await s.kit.run('create', { tasks: [{ name: 'A', categories: ['marketing'] }] }, as(s, 'create'));
    expect(JSON.stringify(category.outcome)).toContain('No such categories for this board: marketing');
  });

  it('reads a whole day as the end of that day in the person\'s zone', () => {
    expect(instantOf('2026-12-20', 'America/New_York')).toEqual({ at: new Date(Date.UTC(2026, 11, 21, 4, 59, 59, 999)), allDay: true });
    expect(instantOf('2026-12-20T17:00', 'Europe/Paris').at.toISOString()).toBe('2026-12-20T16:00:00.000Z');
    expect(instantOf('2026-12-20T17:00Z', 'Europe/Paris').at.toISOString()).toBe('2026-12-20T17:00:00.000Z');
  });
});

describe('the graph: ready, levels, related, critical path', () => {
  it('gives the ready steps, the levels, and the parent last', async () => {
    const s = await served();
    const ids = await plan(s);
    const ready = await s.kit.call('ready', { parent: ids['launch'] ?? '' }, as(s, 'ready'));
    expect(ready.result.tasks.map((t) => t.name).sort()).toEqual(['Design the page', 'Write the page copy']);
    const levels = await s.kit.call('levels', { parent: ids['launch'] ?? '' }, as(s, 'levels'));
    expect(levels.result.levels.map((l) => l.tasks.map((t) => t.name).sort())).toEqual([['Design the page', 'Write the page copy'], ['Build the page'], ['Publish it']]);
    expect(levels.result.levels[1]?.tasks[0]?.blockedBy?.sort()).toEqual([ids['copy'], ids['design']].sort());
    const all = await s.kit.call('levels', {}, as(s, 'levels'));
    expect(all.result.levels.at(-1)?.tasks.map((t) => t.name)).toEqual(['Launch the pricing page']);
  });

  it('walks every direction from a task, to a depth', async () => {
    const s = await served();
    const ids = await plan(s);
    const { result } = await s.kit.call('related', { task: ids['build'] ?? '', directions: ['parent', 'dependencies', 'dependents', 'children'] }, as(s, 'related'));
    const names = Object.fromEntries(result.groups.map((g) => [g.direction, g.tasks.map((t) => t.name).sort()]));
    expect(names).toEqual({ parent: ['Launch the pricing page'], dependencies: ['Design the page', 'Write the page copy'], dependents: ['Publish it'], children: [] });
    const deep = await s.kit.call('related', { task: ids['copy'] ?? '', directions: ['dependents'], depth: 1 }, as(s, 'related'));
    expect(deep.result.groups[0]?.tasks.map((t) => t.name)).toEqual(['Build the page']);
    const desc = await s.kit.call('related', { task: ids['launch'] ?? '', directions: ['descendants'] }, as(s, 'related'));
    expect(desc.result.groups[0]?.tasks).toHaveLength(4);
  });

  it('works out the critical path, slack and lateness from estimates', async () => {
    const s = await served();
    const ids = await plan(s);
    const { result } = await s.kit.call('critical_path', { parent: ids['launch'] ?? '' }, as(s, 'critical_path'));
    // design (3h) then build (4h) then ship (1h): 8 hours; copy has an hour of slack
    expect(result.path.map((t) => t.name)).toEqual(['Design the page', 'Build the page', 'Publish it']);
    expect(result.finish.getTime()).toBe(NOW + 8 * HOUR);
    expect(result.late.map((t) => [t.name, t.lateBy])).toEqual([['Publish it', 2 * HOUR]]);
    const found = await s.kit.call('search', { critical: true }, as(s, 'search'));
    expect(found.result.tasks.map((t) => t.name).sort()).toEqual(['Build the page', 'Design the page', 'Launch the pricing page', 'Publish it']);
  });

  it('refuses a relation that would close a loop, with its path, and unrelates', async () => {
    const s = await served();
    const ids = await plan(s);
    const loop = await s.kit.run('relate', { from: ids['ship'] ?? '', kind: 'blocks', to: ids['copy'] ?? '' }, as(s, 'relate'));
    expect(loop.outcome.status).toBe('invalid-input');
    expect(JSON.stringify(loop.outcome)).toContain('\\"Publish it\\" (');
    const removed = await s.kit.call('unrelate', { from: ids['build'] ?? '', kind: 'blocks', to: ids['ship'] ?? '' }, as(s, 'unrelate'));
    expect(removed.result.removed).toBe(true);
    expect(removed.result.ready).toContain(ids['ship']);
  });
});

describe('claims and states', () => {
  it('gives a ready task to one agent under a lease; another waits; renew and release', async () => {
    const s = await served();
    const ids = await plan(s);
    const copy = ids['copy'] ?? '';
    const claimed = await s.kit.call('claim', { task: copy }, as(s, 'claim', AGENT));
    expect(claimed.result.task.state).toBe('active');
    expect(claimed.result.until.getTime()).toBe(NOW + 30 * 60_000);
    const second = await s.kit.run('claim', { task: copy }, as(s, 'claim', OTHER_AGENT));
    expect(second.outcome).toMatchObject({ status: 'failed', error: { code: 'claimed' } });
    const blocked = await s.kit.run('claim', { task: ids['build'] ?? '' }, as(s, 'claim', OTHER_AGENT));
    expect(JSON.stringify(blocked.outcome)).toContain('it waits for');
    s.clock.t += 10 * 60_000;
    const renewed = await s.kit.call('renew', { task: copy }, as(s, 'renew', AGENT));
    expect(renewed.result.until.getTime()).toBe(s.clock.t + 30 * 60_000);
    const released = await s.kit.call('release', { task: copy, note: 'Need the brand guide.' }, as(s, 'release', AGENT));
    expect(released.result.task.state).toBe('open');
    expect(s.kit.records('Comment')).toHaveLength(1);
  });

  it('sends a task whose claim ran out back to open, for another agent', async () => {
    const s = await served();
    const ids = await plan(s);
    await s.kit.call('claim', { task: ids['copy'] ?? '', lease: 60_000 }, as(s, 'claim', AGENT));
    s.clock.t += 2 * 60_000;
    const ready = await s.kit.call('ready', {}, as(s, 'ready'));
    expect(ready.result.tasks.map((t) => t.id)).toContain(ids['copy']);
    const taken = await s.kit.call('claim', { task: ids['copy'] ?? '' }, as(s, 'claim', OTHER_AGENT));
    expect(taken.result.task.claimedBy).toBe('act_writer');
  });

  it('completes with the type\'s done checks, sends agents\' work to review, and frees what waited', async () => {
    const s = await served();
    await s.kit.call('type_save', { key: 'page', label: 'Page work', doneChecks: [{ key: 'live', check: 'It loads on the site.' }], review: 'agents' }, as(s, 'type_save'));
    const { result } = await s.kit.call('create', { tasks: [{ key: 'a', name: 'Write copy', type: 'page' }, { key: 'b', name: 'Build', blockedBy: ['a'] }] }, as(s, 'create'));
    const [a, b] = result.created.map((c) => c.id);
    await s.kit.call('claim', { task: a ?? '' }, as(s, 'claim', AGENT));
    const missing = await s.kit.run('complete', { task: a ?? '' }, as(s, 'complete', AGENT));
    expect(missing.outcome.status).toBe('invalid-input');
    expect(JSON.stringify(missing.outcome)).toContain('Answer the done check \\"live\\"');
    const inReview = await s.kit.call('complete', { task: a ?? '', result: 'Done.', checks: [{ check: 'live', passed: true, note: 'Opened it.' }] }, as(s, 'complete', AGENT));
    expect(inReview.result.task.state).toBe('review');
    expect(inReview.result.nowReady).toEqual([]);
    const accepted = await s.kit.call('set_state', { task: a ?? '', state: 'done' }, as(s, 'set_state'));
    expect(accepted.result.task.state).toBe('done');
    const ready = await s.kit.call('ready', {}, as(s, 'ready'));
    expect(ready.result.tasks.map((t) => t.id)).toEqual([b]);
  });

  it('offers to close a parent\'s open children, and fills its cost from its runs\' spend', async () => {
    const s = await served();
    const ids = await plan(s);
    const launch = ids['launch'] ?? '';
    const refused = await s.kit.run('complete', { task: launch }, as(s, 'complete'));
    expect(JSON.stringify(refused.outcome)).toContain('children: \\"done\\"');
    s.spend.set('run_coder1', 0.5);
    await s.kit.call('claim', { task: ids['copy'] ?? '' }, as(s, 'claim', AGENT));
    s.spend.set('run_coder1', 0.75);
    s.clock.t += HOUR;
    const done = await s.kit.call('complete', { task: ids['copy'] ?? '', result: 'Copy written.' }, as(s, 'complete', AGENT));
    expect(done.result.task.state).toBe('done');
    const record = s.kit.records('Task').find((r) => r.id === ids['copy']);
    expect(record?.value).toMatchObject({ spent: 0.25, actual: { time: HOUR } });
    const all = await s.kit.call('complete', { task: launch, children: 'cancel' }, as(s, 'complete'));
    expect(all.result.task.state).toBe('done');
    const states = s.kit.records('Task').map((r) => Stated.parse(r.value).state).sort();
    expect(states).toEqual(['cancelled', 'cancelled', 'cancelled', 'done', 'done']);
  });

  it('cancels a blocker: its dependent is unblocked and its assignee told', async () => {
    const s = await served();
    const { result } = await s.kit.call('create', {
      tasks: [{ key: 'a', name: 'Get the quote' }, { key: 'b', name: 'Sign the contract', blockedBy: ['a'], assignee: { kind: 'person', id: 'act_member', name: 'Mo' } }],
    }, as(s, 'create'));
    const [a, b] = result.created.map((c) => c.id);
    const cancelled = await s.kit.call('cancel', { task: a ?? '', reason: 'We have a price.' }, as(s, 'cancel'));
    expect(cancelled.result.unblocked.map((t) => t.id)).toEqual([b]);
    expect(cancelled.result.unblocked[0]?.ready).toBe(true);
    // an agent cancelling a blocker of the person's own task tells them
    const mine = await s.kit.call('create', {
      tasks: [{ key: 'x', name: 'Order the parts' }, { key: 'y', name: 'Assemble', blockedBy: ['x'], assignee: { kind: 'person', id: TEST_USER.id } }],
    }, as(s, 'create'));
    await s.kit.call('cancel', { task: mine.result.created[0]?.id ?? '', reason: 'Parts are in stock.' }, as(s, 'cancel', AGENT));
    expect(s.kit.hub.runNotices.map((n) => n.notice.title)).toEqual(['Unblocked: Assemble']);
  });
});

describe('estimates', () => {
  it('learns from finished tasks of the same type and wording', async () => {
    const s = await served();
    await s.kit.call('type_save', { key: 'notes', label: 'Release notes' }, as(s, 'type_save'));
    for (const [name, hours] of [['Write release notes for 1.1', 2], ['Write release notes for 1.2', 4]] as const) {
      const { result } = await s.kit.call('create', { tasks: [{ name, type: 'notes', estimate: { time: HOUR } }] }, as(s, 'create'));
      const id = result.created[0]?.id ?? '';
      await s.kit.call('start', { task: id }, as(s, 'start'));
      s.clock.t += hours * HOUR;
      await s.kit.call('complete', { task: id }, as(s, 'complete'));
    }
    const { result } = await s.kit.call('estimate', { name: 'Write release notes for 1.3', type: 'notes' }, as(s, 'estimate'));
    const time = result.suggestions.find((x) => x.measure === 'time');
    expect(time).toMatchObject({ how: 'actuals', basedOn: 2, value: 2 * HOUR, high: 4 * HOUR });
    const ratio = await s.kit.call('estimate', { name: 'Write release notes for 1.3', type: 'notes', estimate: { time: HOUR } }, as(s, 'estimate'));
    expect(ratio.result.suggestions.find((x) => x.measure === 'time')).toMatchObject({ how: 'ratio', ratio: 2 });
  });
});

describe('access, caps and setup', () => {
  it('keeps a board to its people: a member with no role sees nothing and can\'t change it', async () => {
    const s = await served();
    const ids = await plan(s);
    const get = await s.kit.run('get', { task: ids['copy'] ?? '' }, as(s, 'get', { user: MEMBER }));
    expect(get.outcome).toMatchObject({ status: 'failed', error: { code: 'no-access' } });
    const board = s.kit.records('Board')[0]?.id ?? '';
    await s.kit.call('board_save', { id: board, members: [{ actor: 'act_member', kind: 'person', role: 'viewer' }] }, as(s, 'board_save'));
    const seen = await s.kit.call('get', { task: ids['copy'] ?? '' }, as(s, 'get', { user: MEMBER }));
    expect(seen.result.view.task.name).toBe('Write the page copy');
    const change = await s.kit.run('update', { tasks: [{ id: ids['copy'] ?? '', priority: 'urgent' }] }, as(s, 'update', { user: MEMBER }));
    expect(JSON.stringify(change.outcome)).toContain('ask its owner for the editor role');
    // agents may not change who is on a board
    const byAgent = await s.kit.run('board_save', { id: board, members: [] }, as(s, 'board_save', AGENT));
    expect(byAgent.outcome).toMatchObject({ status: 'failed', error: { code: 'people-only' } });
  });

  it('caps an agent\'s changes per run, never the person\'s', async () => {
    const s = await served({ agentChangesPerRun: 3 });
    const two = await s.kit.run('create', { tasks: [{ name: 'A' }, { name: 'B' }] }, as(s, 'create', AGENT));
    expect(two.outcome.status).toBe('done');
    const more = await s.kit.run('create', { tasks: [{ name: 'C' }, { name: 'D' }] }, as(s, 'create', AGENT));
    expect(more.outcome).toMatchObject({ status: 'failed', error: { code: 'cap-run' } });
    const person = await s.kit.run('create', { tasks: [{ name: 'E' }, { name: 'F' }, { name: 'G' }, { name: 'H' }] }, as(s, 'create'));
    expect(person.outcome.status).toBe('done');
  });

  it('lists the setup, shows a proposed type on its card, and checks a type holds together', async () => {
    const s = await served();
    await s.kit.call('category_save', { key: 'marketing', label: 'Marketing' }, as(s, 'category_save'));
    await s.kit.call('create', { tasks: [{ name: 'Post', categories: ['marketing'] }, { name: 'Other' }] }, as(s, 'create'));
    const found = await s.kit.call('search', { categories: ['marketing'] }, as(s, 'search'));
    expect(found.result.tasks.map((t) => t.name)).toEqual(['Post']);
    const setup = await s.kit.call('setup', {}, as(s, 'setup'));
    expect(setup.result.boards.map((b) => b.name)).toEqual(['My tasks']);
    expect(setup.result.categories.map((c) => c.key)).toEqual(['marketing']);
    const bad = await s.kit.run('type_save', { key: 'x', label: 'X', fields: [{ key: 'f', label: 'F', kind: 'choice' }], measures: [{ key: 'time', label: 'T' }] }, as(s, 'type_save'));
    expect(JSON.stringify(bad.outcome)).toContain('a choice field lists its choices');
  });
});

describe('records changed elsewhere', () => {
  it('rebuilds a task\'s index row from its record, and forgets a removed one with its relations', async () => {
    const opened = await testStore(tasksMigrations);
    const store = opened.store;
    cleanup.push(() => opened.close());
    const index = new TaskStore(store);
    const value = { name: 'Edited on the Data page', state: 'open', board: 'rec_board', categories: ['ops'], priority: 'high', createdBy: { actor: 'act_tester', by: 'person' }, source: { how: 'made' }, due: '2026-12-20T00:00:00.000Z' };
    const data = { get: () => Promise.resolve(undefined), find: () => Promise.resolve({ items: [] }), table: () => Promise.reject(new Error('unused')), save: () => Promise.reject(new Error('unused')), remove: () => Promise.resolve(false), getMany: () => Promise.resolve(new Map()), saveMany: () => Promise.reject(new Error('unused')), removeMany: () => Promise.resolve([]) };
    await onRecordChanged({ type: 'tasks/Task', id: 'rec_t1', change: 'saved', version: 3, value }, { store: index, data, now: () => NOW });
    expect(await index.row('rec_t1')).toMatchObject({ name: 'Edited on the Data page', priority: 'high', version: 3, due: Date.UTC(2026, 11, 20) });
    expect((await index.categoriesOf(['rec_t1'])).get('rec_t1')).toEqual(['ops']);
    await index.putLinks('rec_t1', [{ from: 'rec_t0', to: 'rec_t1', kind: 'blocks' }], NOW);
    await onRecordChanged({ type: 'tasks/Task', id: 'rec_t1', change: 'removed' }, { store: index, data, now: () => NOW });
    expect(await index.row('rec_t1')).toBeUndefined();
    expect(await index.relationsTouching(['rec_t1'])).toEqual([]);
  });
});
