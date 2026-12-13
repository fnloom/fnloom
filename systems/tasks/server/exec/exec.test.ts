/**
 * Executors, the dispatcher, run_level and repeats on the SDK's fake hub with a real SQLite store. The fake hub keeps
 * what the dispatcher starts (`ctx.runs.start`); `runner` plays the hub's part: it runs each started executor or series
 * fn as its kind (`runKind`), then sends the run's settled event, so a test sees the whole loop: trigger → start →
 * claim → target → finish → report.
 *
 * Covered: the three trigger modes; leases held, renewed while the target works, and lapsed back to open; the four
 * limits and the kill switch; run_level's parallelism and its failure policy; repeats on both anchors, the skip while
 * the last is open, the check fn and the condition; notices to other people through the hub; and a plan worked to done
 * level by level by a scripted agent.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActorId, Json, mintId, QualifiedName, Run, RunId, type DataRecord, type LlmForwardChunk, type RunInfo, type RunSettled, type UserInfo } from '@fnloom/core';
import { encodeValue, parseValue } from '@fnloom/sdk';
import { localStoreConnect, TEST_USER } from '@fnloom/sdk/server/testing';
import { testHub, type TestSystem } from '@fnloom/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ExecutorPayload, SeriesPayload, tasks, type ExecutorTarget, type LimitsInput, type NewTask } from '../../shared/index.ts';
import { PERSONAL_EDITION, type TaskEdition } from '../access.ts';
import { createTasksImpl } from '../impl.ts';
import { tasksMigrations, type TaskStore } from '../store.ts';
import { Dispatcher } from './dispatcher.ts';
import { execOf } from './store.ts';

const HOUR = 3_600_000;
/** Monday 14 December 2026, 09:00 UTC. */
const NOW = Date.UTC(2026, 11, 14, 9);

type Kit = TestSystem<'tasks', (typeof tasks)['defs']>;
/** How a scripted target answers a call: its result, or a failure. */
type Answer = { result: Json } | { fail: string };

interface Served {
  readonly kit: Kit;
  readonly clock: { t: number };
  readonly dispatcher: Dispatcher;
  /** Scripted answers of target fns, by fn name; each call gets the task text. */
  readonly targets: Map<string, (text: string, args: Record<string, unknown>) => Answer | Promise<Answer>>;
  /** Every target call, in order. */
  readonly called: Array<{ fn: string; args: Record<string, unknown> }>;
  /** What `hub/run_get` says each run spent. */
  readonly spend: Map<string, number>;
  /** The store, to read and set rows. */
  store(): TaskStore;
  /** Run the dispatcher's loop once, and the runs it started, to the end. */
  settle(): Promise<void>;
}

let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) { await step(); }
  cleanup = [];
});

const SYSTEM_CALLER = ActorId.parse('act_tasks_system');
const Obj = z.record(z.string(), z.unknown());
const RunArg = z.object({ run: z.string() });

/** A run as `hub/run_get` gives it, having spent `totalCost`. */
function runOf(id: string, totalCost: number): Json {
  return Json.parse(Run.parse({
    id, fn: 'tasks/executor_x', fnVersion: '1', kind: 'native', system: 'tasks', root: id, turn: 'trn_1', key: id, actor: 'act_coder', caller: 'act_tester', args: {},
    status: 'running', allowed: { cancel: true, pause: false, background: true }, cost: 0, totalCost, priority: 'interactive', background: false, attempt: 1,
    errors: [], stateChanges: [], createdAt: NOW,
  }));
}

async function served(config: LimitsInput = {}, options: { edition?: TaskEdition; dir?: string; records?: readonly DataRecord[] } = {}): Promise<Served> {
  const clock = { t: NOW };
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'tasks-exec-'));
  const dispatcher = new Dispatcher({ clock: () => clock.t, edition: options.edition ?? PERSONAL_EDITION });
  const kit = await testHub(tasks, createTasksImpl({ clock: () => clock.t, tick: 0, dispatcher, ...(options.edition === undefined ? {} : { edition: options.edition }) }), {
    serve: { store: { migrations: tasksMigrations } }, host: { storeConnect: localStoreConnect(dir) }, config, ...(options.records === undefined ? {} : { records: options.records }),
  });
  cleanup.push(async () => { dispatcher.stop(); await kit.stop(); if (options.dir === undefined) { rmSync(dir, { recursive: true, force: true }); } });
  const targets = new Map<string, (text: string, args: Record<string, unknown>) => Answer | Promise<Answer>>();
  const called: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const spend = new Map<string, number>();
  const settleFn = kit.hub.onCall;
  /** The run each call came from: a series run calls tasks/create as itself. */
  kit.hub.onCall = async (call): Promise<RunSettled> => {
    if (call.fn === 'hub/run_get') {
      const run = RunArg.parse(call.args).run;
      return { status: 'done', result: runOf(run, spend.get(run) ?? 0) };
    }
    if (call.fn === 'hub/fns_allow_runs') {
      const args = Obj.parse(call.args);
      return { status: 'done', result: Json.parse({ fn: args['fn'], allowed: args['allow'] === true }) };
    }
    if (call.fn === 'schedule/add') {
      const args = Obj.parse(call.args);
      return { status: 'done', result: Json.parse({ schedule: 'schedule/water_plants', fn: args['fn'], says: 'Mondays at 8', zone: 'UTC', notify: 'failed', next: [] }) };
    }
    if (call.fn === 'tasks/create') {
      const outcome = await kit.hub.run(QualifiedName.parse('tasks/create'), call.args, { run: runInfo(kit, 'create', clock.t, { agent: true }) });
      return outcome.status === 'done' ? { status: 'done', result: outcome.result } : { status: 'failed', error: { class: 'caller', message: JSON.stringify(outcome).slice(0, 300) } };
    }
    const target = targets.get(call.fn);
    if (target !== undefined) {
      const args = Obj.parse(call.args);
      called.push({ fn: call.fn, args });
      const text = [args['task'], args['text'], args['prompt']].find((v): v is string => typeof v === 'string') ?? '';
      const answer = await target(text, args);
      return 'fail' in answer ? { status: 'failed', error: { class: 'fatal', message: answer.fail } } : { status: 'done', result: answer.result };
    }
    return settleFn(call);
  };
  // the hub's part: run what the dispatcher started, then say it settled
  const pending: Array<Promise<void>> = [];
  kit.hub.onStartRun = (start) => {
    pending.push(new Promise<void>((resolve) => { setTimeout(resolve, 0); }).then(async () => {
      const started = kit.hub.startedRuns.get(start.key);
      const fn = kit.hub.kindFns.find((item) => item.fn === start.fn);
      if (started === undefined || fn === undefined) { return; }
      const local = fn.fn.split('/')[1] ?? '';
      const run = { run: runInfo(kit, local, clock.t, { agent: true, id: started.run }) };
      const { outcome } = fn.kind === 'tasks/executor'
        ? await kit.runKind('executor', local, parseValue(ExecutorPayload, fn.payload), start.args, run)
        : await kit.runKind('series', local, parseValue(SeriesPayload, fn.payload), start.args, run);
      await kit.hub.peer().call('event', { type: 'run', run: started.run, fn: fn.fn, update: { type: 'status', status: outcome.status } });
    }));
  };
  const store = (): TaskStore => { const found = dispatcher.store; if (found === undefined) { throw new Error('the system has not started'); } return found; };
  return {
    kit, clock, dispatcher, targets, called, spend, store,
    async settle() {
      for (let round = 0; round < 10; round++) {
        await dispatcher.tick();
        const now = pending.splice(0);
        if (now.length === 0) { return; }
        await Promise.all(now);
      }
    },
  };
}

const MEMBER: UserInfo = { ...TEST_USER, id: ActorId.parse('act_member'), name: 'Mo Member', role: 'member' };

/** A run of a fn, as the person or as an agent working in its own run. */
function runInfo(kit: Kit, fn: string, now: number, who: { user?: UserInfo; agent?: boolean; id?: string } = {}): RunInfo {
  const user = who.user ?? TEST_USER;
  return kit.hub.runInfo(QualifiedName.parse(`tasks/${fn}`), {
    user, time: { now, timeZone: user.timeZone, local: '' },
    ...(who.id === undefined ? {} : { id: RunId.parse(who.id) }),
    ...(who.agent === true ? { caller: SYSTEM_CALLER } : {}),
  });
}

const as = (s: Served, fn: string, who: { user?: UserInfo; agent?: boolean } = {}) => ({ run: runInfo(s.kit, fn, s.clock.t, who) });

/** Save an executor and list its fn as the hub would (`kindFns`). */
async function executor(s: Served, input: { name?: string; fn?: `${string}/${string}`; trigger: 'when-ready' | 'on-request' | 'at-scheduled-time'; limits?: { spendPerRun?: number; runsPerDay?: number; concurrency?: number }; target?: ExecutorTarget }): Promise<string> {
  const { result } = await s.kit.call('executor_save', {
    name: input.name ?? 'Worker', target: input.target ?? { kind: 'fn', fn: input.fn ?? 'demo/worker' }, trigger: input.trigger, approval: 'never', limits: input.limits ?? {},
  }, as(s, 'executor_save'));
  syncKindFns(s);
  return result.id;
}

/** The kind fns the fake hub keeps, listed as `kindFns` gives them. */
function syncKindFns(s: Served): void {
  s.kit.hub.kindFns.splice(0);
  for (const kept of s.kit.hub.fns.kept.values()) {
    s.kit.hub.kindFns.push({ fn: kept.fn, kind: QualifiedName.parse(kept.saved.kind), owner: TEST_USER.id, title: kept.saved.description, version: kept.version, payload: Json.parse(kept.saved.payload), removed: false, updatedAt: NOW });
  }
}

/** Make tasks; the store is known from then on. */
async function make(s: Served, items: NewTask[]): Promise<Record<string, string>> {
  const run = as(s, 'create');
  const outcome = await s.kit.hub.run(QualifiedName.parse('tasks/create'), encodeValue(tasks.defs.fns.create.args, { tasks: items }), run);
  if (outcome.status !== 'done') { throw new Error(JSON.stringify(outcome)); }
  const created = z.object({ created: z.array(z.object({ key: z.string().optional(), id: z.string(), name: z.string() })) }).parse(outcome.result).created;
  return Object.fromEntries(created.map((c) => [c.key ?? c.name, c.id]));
}

const Stated = z.object({ state: z.string(), result: z.string().optional(), spent: z.number().optional(), reason: z.string().optional() });
function stateOf(s: Served, id: string): z.infer<typeof Stated> {
  const record = s.kit.records('Task').find((r) => r.id === id);
  return Stated.parse(record?.value);
}

describe('triggers', () => {
  it('when-ready starts by itself; on-request waits for tasks/run; at-scheduled-time waits for its time', async () => {
    const s = await served();
    s.targets.set('demo/worker', () => ({ result: 'Done it.' }));
    const auto = await executor(s, { name: 'Auto', trigger: 'when-ready' });
    const asked = await executor(s, { name: 'Asked', trigger: 'on-request' });
    const timed = await executor(s, { name: 'Timed', trigger: 'at-scheduled-time' });
    const ids = await make(s, [
      { key: 'a', name: 'Auto task', executor: auto },
      { key: 'b', name: 'Asked task', executor: asked },
      { key: 'c', name: 'Timed task', executor: timed, scheduled: '2026-12-14T11:00Z' },
    ]);
    await s.settle();
    expect(stateOf(s, ids['a'] ?? '').state).toBe('done');
    expect(stateOf(s, ids['a'] ?? '').result).toBe('Done it.');
    expect(stateOf(s, ids['b'] ?? '').state).toBe('open');
    expect(stateOf(s, ids['c'] ?? '').state).toBe('open');

    const { result } = await s.kit.call('run', { task: ids['b'] ?? '' }, as(s, 'run'));
    expect(result).toMatchObject({ queued: true, executor: asked });
    await s.settle();
    expect(stateOf(s, ids['b'] ?? '').state).toBe('done');

    s.clock.t = Date.UTC(2026, 11, 14, 11, 1);
    await s.settle();
    expect(stateOf(s, ids['c'] ?? '').state).toBe('done');
    // the target got the task written out, with how to finish
    expect(String(s.called[0]?.args['task'])).toContain('# Task: Auto task');
  });
});

describe('leases', () => {
  it('holds the task while the target works, renews the lease, and lets a lapsed claim go back to open', async () => {
    const s = await served({ lease: 3_000 });
    let release: () => void = () => undefined;
    const working = new Promise<void>((resolve) => { release = resolve; });
    let leaseSeen: { holder: string | null; until: number | null } | undefined;
    s.targets.set('demo/worker', async () => {
      const id = [...s.kit.records('Task')].map((r) => r.id)[0] ?? '';
      const before = await s.store().row(id);
      // time passes while it works: the renewal pushes the lease on from the clock
      s.clock.t += 2_500;
      await new Promise((resolve) => setTimeout(resolve, 1_300));
      const after = await s.store().row(id);
      leaseSeen = { holder: after?.lease_holder ?? null, until: after?.lease_until ?? null };
      expect(after?.lease_until ?? 0).toBeGreaterThan(before?.lease_until ?? 0);
      await working;
      return { result: 'ok' };
    });
    const ex = await executor(s, { trigger: 'on-request' });
    const ids = await make(s, [{ key: 'a', name: 'Long job', executor: ex }]);
    await s.kit.call('run', { task: ids['a'] ?? '' }, as(s, 'run'));
    const done = s.settle();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    release();
    await done;
    expect(leaseSeen?.holder).toBe(`executor:${ex}`);
    expect(stateOf(s, ids['a'] ?? '').state).toBe('done');
    expect((await s.store().row(ids['a'] ?? ''))?.lease_holder).toBeNull();
  });

  it('sends a task whose claim ran out back to open', async () => {
    const s = await served({ lease: 60_000 });
    const ids = await make(s, [{ key: 'a', name: 'Claimed and dropped' }]);
    await s.kit.call('claim', { task: ids['a'] ?? '' }, as(s, 'claim', { agent: true }));
    expect(stateOf(s, ids['a'] ?? '').state).toBe('active');
    s.clock.t += 61_000;
    await s.settle();
    expect(stateOf(s, ids['a'] ?? '').state).toBe('open');
    const transitions = await s.store().transitions(ids['a'] ?? '');
    expect(transitions.at(-1)?.note).toContain('ran out');
  });
});

describe('limits', () => {
  it('runs per day and how many at once wait; a paused board, a switched-off executor and the board cap refuse', async () => {
    const s = await served();
    s.targets.set('demo/worker', () => ({ result: 'ok' }));
    const ex = await executor(s, { trigger: 'on-request', limits: { runsPerDay: 1, spendPerRun: 0.5 } });
    const ids = await make(s, [{ key: 'a', name: 'One', executor: ex }, { key: 'b', name: 'Two', executor: ex }]);
    await s.kit.call('run', { task: ids['a'] ?? '' }, as(s, 'run'));
    await s.kit.call('run', { task: ids['b'] ?? '' }, as(s, 'run'));
    await s.settle();
    expect(stateOf(s, ids['a'] ?? '').state).toBe('done');
    // the second waits for tomorrow, still asked for
    expect(stateOf(s, ids['b'] ?? '').state).toBe('open');
    expect((await execOf(s.store()).requests()).map((r) => r.task)).toEqual([ids['b']]);
    // spend per run went to the hub as the run's maxSpend
    expect(s.kit.hub.starts[0]?.maxSpend).toBe(0.5);
    s.clock.t += 24 * HOUR;
    await s.settle();
    expect(stateOf(s, ids['b'] ?? '').state).toBe('done');

    // the board's cap: what its executors spent is counted
    const board = s.kit.records('Board')[0]?.id ?? '';
    await execOf(s.store()).update((await execOf(s.store()).runsOfTask(ids['a'] ?? ''))[0]?.id ?? '', { spent: 3 });
    await s.kit.call('board_save', { id: board, spendCap: 2 }, as(s, 'board_save'));
    const more = await make(s, [{ key: 'c', name: 'Three', executor: ex }]);
    s.clock.t += 24 * HOUR;
    await s.kit.call('run', { task: more['c'] ?? '' }, as(s, 'run'));
    await s.settle();
    const refused = (await execOf(s.store()).runsOfTask(more['c'] ?? ''))[0];
    expect(refused?.status).toBe('refused');
    expect(refused?.note).toContain('cap');
    expect(s.kit.hub.ownerNotices.at(-1)?.notice.title).toContain('Didn\'t start');
  });

  it('how many at once: a second run waits until the first ends', async () => {
    const s = await served();
    let active = 0;
    let most = 0;
    s.targets.set('demo/worker', async () => {
      active += 1; most = Math.max(most, active);
      await new Promise((resolve) => setTimeout(resolve, 50));
      active -= 1;
      return { result: 'ok' };
    });
    const ex = await executor(s, { trigger: 'when-ready', limits: { concurrency: 1 } });
    await make(s, [{ key: 'a', name: 'One', executor: ex }, { key: 'b', name: 'Two', executor: ex }, { key: 'c', name: 'Three', executor: ex }]);
    await s.settle();
    expect(most).toBe(1);
    expect(s.kit.records('Task').map((r) => Stated.parse(r.value).state)).toEqual(['done', 'done', 'done']);
  });

  it('refuses a switched-off executor on request, and never starts on a paused board', async () => {
    const s = await served();
    s.targets.set('demo/worker', () => ({ result: 'ok' }));
    const ex = await executor(s, { trigger: 'when-ready' });
    const board = (await s.kit.call('board_save', { name: 'Paused', paused: true }, as(s, 'board_save'))).result.id;
    const ids = await make(s, [{ key: 'a', name: 'On a paused board', executor: ex, board }]);
    await s.settle();
    expect(stateOf(s, ids['a'] ?? '').state).toBe('open');
    expect(s.kit.hub.starts).toHaveLength(0);
    await s.kit.call('executor_save', { id: ex, enabled: false }, as(s, 'executor_save'));
    const refused = await s.kit.run('run', { task: ids['a'] ?? '' }, as(s, 'run'));
    expect(refused.outcome.status).toBe('failed');
  });
});

describe('done proof', () => {
  it('done only when the type\'s done checks are answered; otherwise review, and a failure fails the task', async () => {
    const s = await served();
    await s.kit.call('type_save', { key: 'page', label: 'Page', doneChecks: [{ key: 'live', check: 'The page loads.' }] }, as(s, 'type_save'));
    s.targets.set('demo/worker', (text) => (text.includes('Proved') ? { result: { text: 'Published.', checks: [{ check: 'live', passed: true, note: 'Opened it.' }] } } : text.includes('Broken') ? { fail: 'The deploy key was refused.' } : { result: 'Published, I think.' }));
    const ex = await executor(s, { trigger: 'when-ready' });
    const ids = await make(s, [
      { key: 'a', name: 'Proved', type: 'page', executor: ex, assignee: { kind: 'person', id: 'act_member', name: 'Mo' } },
      { key: 'b', name: 'Unproved', type: 'page', executor: ex },
      { key: 'c', name: 'Broken', type: 'page', executor: ex, assignee: { kind: 'person', id: 'act_member', name: 'Mo' } },
    ]);
    s.spend.set('run_started1', 0.25);
    await s.settle();
    expect(stateOf(s, ids['a'] ?? '')).toMatchObject({ state: 'done', result: 'Published.' });
    expect(stateOf(s, ids['b'] ?? '').state).toBe('review');
    expect(stateOf(s, ids['c'] ?? '')).toMatchObject({ state: 'failed', reason: 'The deploy key was refused.' });
    // the assignee hears how it went, through the outbox
    const notices = await s.store().db.selectFrom('outbox').selectAll().execute();
    expect(notices.map((n) => n.title)).toEqual(expect.arrayContaining([expect.stringContaining('Done: Proved'), expect.stringContaining('Task failed: Broken')]));
  });
});

describe('run_level', () => {
  it('runs a level at most levelParallel at once; a failure finishes the level but doesn\'t start the next', async () => {
    const s = await served({ levelParallel: 2 });
    let active = 0;
    let most = 0;
    s.targets.set('demo/worker', async (text) => {
      active += 1; most = Math.max(most, active);
      await new Promise((resolve) => setTimeout(resolve, 30));
      active -= 1;
      return text.includes('# Task: B') ? { fail: 'B broke.' } : { result: 'ok' };
    });
    const ex = await executor(s, { trigger: 'on-request' });
    const ids = await make(s, [
      { key: 'plan', name: 'Plan' },
      { key: 'a', name: 'A', parent: 'plan', executor: ex },
      { key: 'b', name: 'B', parent: 'plan', executor: ex },
      { key: 'c', name: 'C', parent: 'plan', executor: ex },
      { key: 'd', name: 'D', parent: 'plan', executor: ex, blockedBy: ['a', 'c'] },
      { key: 'e', name: 'E', parent: 'plan' },
    ]);
    const running = s.kit.call('run_level', { parent: ids['plan'] ?? '' }, as(s, 'run_level', { agent: true }));
    // the loop is driven here, as the hub's timer would
    const drive = setInterval(() => { void s.settle(); }, 20);
    const { result } = await running;
    clearInterval(drive);
    expect(most).toBe(2);
    expect(result.levels).toHaveLength(1);
    expect(result.levels[0]?.tasks.map((t) => [t.name, t.outcome]).sort()).toEqual([['A', 'done'], ['B', 'failed'], ['C', 'done']]);
    expect(result.stopped).toContain('wasn\'t started');
    expect(result.skipped.map((t) => t.name)).toEqual(['E']);
    expect(stateOf(s, ids['d'] ?? '').state).toBe('open');
  });
});

describe('repeats', () => {
  it('on the calendar: a schedule runs the series fn; skipped while the last is open; a check fn can skip', async () => {
    const s = await served();
    const { result } = await s.kit.call('repeat_set', { template: { name: 'Water the plants' }, anchor: 'calendar', when: { dayOfWeek: [1, 4], times: ['08:00'] }, check: 'demo/is_home' }, as(s, 'repeat_set'));
    expect(result.schedule).toBe('schedule/water_plants');
    const scheduled = s.kit.hub.calls.find((c) => c.fn === 'schedule/add');
    expect(Obj.parse(scheduled?.args)['fn']).toMatch(/^tasks\/repeat_water_the_plants_/);
    syncKindFns(s);
    const series = s.kit.hub.kindFns.find((f) => f.kind === 'tasks/series');
    const fire = async () => s.kit.runKind('series', series?.fn.split('/')[1] ?? '', parseValue(SeriesPayload, series?.payload), {}, { run: runInfo(s.kit, 'series', s.clock.t, { agent: true }) });
    let home = true;
    s.targets.set('demo/is_home', () => ({ result: { make: home } }));

    const first = await fire();
    expect(first.outcome).toMatchObject({ status: 'done', result: { made: true } });
    expect(s.kit.records('Task')).toHaveLength(1);
    // the last one is still open: no new one, and the skip is noted
    const second = await fire();
    expect(second.outcome).toMatchObject({ status: 'done', result: { made: false } });
    expect(s.kit.records('Task')).toHaveLength(1);
    const [listed] = (await s.kit.call('repeats', {}, as(s, 'repeats'))).result.series;
    expect(listed).toMatchObject({ made: 1, skipped: 1 });
    expect(listed?.lastNote).toContain('still open');
    // done: the next is made and linked to it as a repeat
    const firstId = s.kit.records('Task')[0]?.id ?? '';
    await s.kit.call('complete', { task: firstId }, as(s, 'complete'));
    await fire();
    expect(s.kit.records('Task')).toHaveLength(2);
    const secondId = s.kit.records('Task').map((r) => r.id).find((id) => id !== firstId) ?? '';
    const { groups } = (await s.kit.call('related', { task: secondId, directions: ['repeats'] }, as(s, 'related'))).result;
    expect(groups[0]?.tasks.map((t) => t.id)).toEqual([firstId]);
    // the check fn says not this time
    await s.kit.call('complete', { task: secondId }, as(s, 'complete'));
    home = false;
    await fire();
    expect(s.kit.records('Task')).toHaveLength(2);
    expect((await s.kit.call('repeats', {}, as(s, 'repeats'))).result.series[0]?.lastNote).toContain('said not this time');
  });

  it('after the last is done: the first now, the next a gap after it is done; a condition in words can skip', async () => {
    const s = await served();
    const gap = 2 * HOUR;
    const { result } = await s.kit.call('repeat_set', { template: { name: 'Change the filter' }, anchor: 'after-done', gap }, as(s, 'repeat_set'));
    syncKindFns(s);
    expect(result.first).toBeDefined();
    await s.kit.call('complete', { task: result.first ?? '' }, as(s, 'complete'));
    await s.settle();
    expect(s.kit.records('Task')).toHaveLength(1);
    s.clock.t += gap + 1;
    await s.settle();
    expect(s.kit.records('Task')).toHaveLength(2);
    const next = s.kit.records('Task').find((r) => r.id !== result.first);
    expect(z.object({ source: z.object({ how: z.string(), from: z.string() }) }).parse(next?.value).source).toEqual({ how: 'repeat', from: result.series });

    // a condition the model says doesn't hold
    const words = await s.kit.call('repeat_set', { template: { name: 'Mow the lawn' }, anchor: 'after-done', gap, condition: 'only in summer' }, as(s, 'repeat_set'));
    syncKindFns(s);
    s.kit.hub.onLlm = async function* (): AsyncGenerator<LlmForwardChunk> {
      yield { type: 'chunk', chunk: { content: JSON.stringify({ value: { make: false, why: 'It is December.' } }) } };
      yield { type: 'chunk', chunk: { finishReason: 'stop' } };
      yield { type: 'done', usage: { input: 1, output: 1 }, cost: 0, interaction: mintId('llmInteraction'), model: 'test/model' };
      await Promise.resolve();
    };
    await s.kit.call('complete', { task: words.result.first ?? '' }, as(s, 'complete'));
    s.clock.t += gap + 1;
    await s.settle();
    const listed = (await s.kit.call('repeats', {}, as(s, 'repeats'))).result.series.find((x) => x.id === words.result.series);
    expect(listed).toMatchObject({ made: 1, skipped: 1 });
    expect(listed?.lastNote).toContain('December');
  });
});

describe('notices to other people', () => {
  it('goes through the hub to people on the task\'s board: assigned, ready, review', async () => {
    const s = await served();
    const board = (await s.kit.call('board_save', { name: 'Team', members: [{ actor: 'act_member', kind: 'person', role: 'editor' }] }, as(s, 'board_save'))).result.id;
    const ids = await make(s, [
      { key: 'a', name: 'First', board },
      { key: 'b', name: 'Second', board, blockedBy: ['a'], assignee: { kind: 'person', id: 'act_member', name: 'Mo' } },
    ]);
    await s.kit.call('complete', { task: ids['a'] ?? '' }, as(s, 'complete'));
    await s.settle();
    const sent = s.kit.hub.peopleNotices.map((n) => ({ to: n.to, title: n.notice.title, within: n.within }));
    expect(sent.map((n) => n.title)).toEqual(['Assigned to you: Second', 'Ready: Second']);
    expect(sent[0]?.to).toEqual(['act_member']);
    expect(sent[0]?.within).toEqual(expect.arrayContaining([TEST_USER.id, 'act_member']));
    expect((await s.store().pendingNotices()).length).toBe(0);
  });
});

describe('end to end', () => {
  it('a plan with levels runs through to done with a scripted agent, which answers its done checks', async () => {
    const s = await served({ levelParallel: 3 });
    await s.kit.call('type_save', { key: 'step', label: 'Step', instructions: 'Do the step and say what you made.', doneChecks: [{ key: 'made', check: 'It exists.' }] }, as(s, 'type_save'));
    s.targets.set('demo/agent', (text, args) => {
      const name = /# Task: (.*)/.exec(text)?.[1] ?? '?';
      expect(args['prompt']).toBe(text);
      return { result: `Made ${name}.\n\n\`\`\`json\n${JSON.stringify({ checks: [{ check: 'made', passed: true, note: 'Looked.' }] })}\n\`\`\`` };
    });
    const { result: saved } = await s.kit.call('executor_save', { name: 'Agent', target: { kind: 'fn', fn: 'demo/agent', taskArg: 'prompt' }, trigger: 'on-request', approval: 'never', limits: {} }, as(s, 'executor_save'));
    syncKindFns(s);
    const ids = await make(s, [
      { key: 'launch', name: 'Launch' },
      { key: 'copy', name: 'Copy', parent: 'launch', type: 'step', executor: saved.id },
      { key: 'design', name: 'Design', parent: 'launch', type: 'step', executor: saved.id },
      { key: 'build', name: 'Build', parent: 'launch', type: 'step', executor: saved.id, blockedBy: ['copy', 'design'] },
      { key: 'ship', name: 'Ship', parent: 'launch', type: 'step', executor: saved.id, blockedBy: ['build'] },
    ]);
    const running = s.kit.call('run_level', { parent: ids['launch'] ?? '' }, as(s, 'run_level', { agent: true }));
    const drive = setInterval(() => { void s.settle(); }, 20);
    const { result } = await running;
    clearInterval(drive);
    expect(result.levels.map((l) => l.tasks.map((t) => t.name).sort())).toEqual([['Copy', 'Design'], ['Build'], ['Ship']]);
    expect(result.levels.flatMap((l) => l.tasks.map((t) => t.outcome))).toEqual(['done', 'done', 'done', 'done']);
    for (const key of ['copy', 'design', 'build', 'ship']) { expect(stateOf(s, ids[key] ?? '').state).toBe('done'); }
    // the build step saw what came before it
    const build = s.called.find((c) => String(c.args['prompt']).includes('# Task: Build'));
    expect(String(build?.args['prompt'])).toContain('Made Copy.');
    // the parent now has no open children and is ready
    const ready = (await s.kit.call('ready', { board: s.kit.records('Board')[0]?.id ?? '' }, as(s, 'ready'))).result.tasks.map((t) => t.name);
    expect(ready).toEqual(['Launch']);
  });
});

/** A task record as the hub keeps it, changed by `change`. */
function changed(s: Served, id: string, change: (value: Record<string, unknown>) => Record<string, unknown>): { before: Json; after: Json; version: number } {
  const record = s.kit.hub.data.records.get(id);
  if (record === undefined) { throw new Error(`no record ${id}`); }
  const before = Obj.parse(record.value);
  const after = Json.parse(change({ ...before }));
  s.kit.hub.data.records.set(id, { ...record, value: after, version: record.version + 1 });
  return { before: Json.parse(before), after, version: record.version + 1 };
}

describe('record changes made outside the fns', () => {
  it('a task closed on the Data page gets its transition, history and the ready notice; a new assignee is told', async () => {
    const s = await served();
    const board = (await s.kit.call('board_save', { name: 'Team', members: [{ actor: 'act_member', kind: 'person', role: 'editor' }] }, as(s, 'board_save'))).result.id;
    const ids = await make(s, [
      { key: 'a', name: 'First', board },
      { key: 'b', name: 'Second', board, blockedBy: ['a'] },
    ]);
    const b = changed(s, ids['b'] ?? '', (v) => ({ ...v, assignee: { kind: 'person', id: 'act_member', name: 'Mo' } }));
    await s.kit.recordChanged('Task', { id: ids['b'] ?? '', change: 'updated', version: b.version, before: b.before, after: b.after, by: TEST_USER.id });
    const a = changed(s, ids['a'] ?? '', (v) => ({ ...v, state: 'done', doneAt: new Date(NOW).toISOString() }));
    await s.kit.recordChanged('Task', { id: ids['a'] ?? '', change: 'updated', version: a.version, before: a.before, after: a.after, by: TEST_USER.id });
    expect((await s.store().transitions(ids['a'] ?? '')).at(-1)).toMatchObject({ from_state: 'open', to_state: 'done' });
    expect((await s.store().row(ids['b'] ?? ''))?.ready).toBe(true);
    expect(await s.store().db.selectFrom('history').select('task').execute()).toEqual([{ task: ids['a'] }]);
    await s.settle();
    expect(s.kit.hub.peopleNotices.map((n) => n.notice.title)).toEqual(['Assigned to you: Second', 'Ready: Second']);
  });

  it('catches up at start with records changed while the system was away', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tasks-exec-'));
    cleanup.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
    const first = await served({}, { dir });
    const ids = await make(first, [{ key: 'a', name: 'Kept' }, { key: 'b', name: 'Renamed' }, { key: 'c', name: 'Removed' }]);
    changed(first, ids['b'] ?? '', (v) => ({ ...v, name: 'Renamed while away', state: 'waiting' }));
    first.kit.hub.data.records.delete(ids['c'] ?? '');
    const records = [...first.kit.hub.data.records.values()];
    await first.kit.stop();
    const again = await served({}, { dir, records });
    await again.settle();
    expect((await again.store().row(ids['b'] ?? ''))).toMatchObject({ name: 'Renamed while away', state: 'waiting' });
    expect(await again.store().row(ids['c'] ?? '')).toBeUndefined();
    expect(await again.store().row(ids['a'] ?? '')).toBeDefined();
  });
});

describe('calendar', () => {
  it('gives the undone tasks of visible boards at their scheduled time, else their due date, coloured by category', async () => {
    const s = await served();
    await s.kit.call('category_save', { key: 'home', label: 'Home', color: '#22aa55' }, as(s, 'category_save'));
    const ids = await make(s, [
      { key: 'a', name: 'Scheduled', scheduled: '2026-12-15T10:00Z', due: '2026-12-20', categories: ['home'] },
      { key: 'b', name: 'Due only', due: '2026-12-16' },
      { key: 'c', name: 'Next month', due: '2027-01-20' },
    ]);
    await s.kit.call('complete', { task: ids['b'] ?? '' }, as(s, 'complete'));
    await make(s, [{ key: 'd', name: 'Due too', due: '2026-12-17T12:00Z' }]);
    const { result } = await s.kit.call('calendar', { from: Date.UTC(2026, 11, 1), to: Date.UTC(2027, 0, 1) }, as(s, 'calendar'));
    expect(result.entries.map((e) => [e.title, e.due === true, e.allDay === true, e.colour])).toEqual([
      ['Scheduled', false, false, '#22aa55'],
      ['Due too', true, false, undefined],
    ]);
    expect(result.entries[0]?.link).toEqual({ page: { system: 'tasks', page: 'task', path: [ids['a']] } });
    // someone with no board sees none
    const other = await s.kit.call('calendar', { from: Date.UTC(2026, 11, 1), to: Date.UTC(2027, 0, 1) }, as(s, 'calendar', { user: MEMBER }));
    expect(other.result.entries).toEqual([]);
  });
});

describe('Enterprise seams', () => {
  it('executors on other hubs only where the edition has them; task changes go to the audit log where the hub keeps one', async () => {
    const personal = await served();
    const refused = await personal.kit.run('executor_save', { name: 'Remote', target: { kind: 'hub', url: 'https://other.example/mcp/tasks', tool: 'tasks_do', credential: 'other_hub_secret' }, trigger: 'on-request', approval: 'each', limits: {} }, as(personal, 'executor_save'));
    expect(refused.outcome).toMatchObject({ status: 'failed', error: { code: 'edition' } });

    const s = await served({}, { edition: { sharing: true, auditLog: true, remoteExecutors: true } });
    s.kit.hub.capabilities = [...s.kit.hub.capabilities, 'audit.systems'];
    const saved = await s.kit.run('executor_save', { name: 'Remote', target: { kind: 'hub', url: 'https://other.example/mcp/tasks', tool: 'tasks_do', credential: 'other_hub_secret' }, trigger: 'on-request', approval: 'each', limits: {} }, as(s, 'executor_save'));
    expect(saved.outcome.status).toBe('done');
    const ids = await make(s, [{ key: 'a', name: 'Audited' }]);
    await s.kit.call('complete', { task: ids['a'] ?? '' }, as(s, 'complete'));
    expect(s.kit.hub.audits.map((a) => a.entry.action)).toEqual(expect.arrayContaining(['task.made', 'task.state', 'task.changed']));
    expect(s.kit.hub.audits.find((a) => a.entry.action === 'task.state' && Obj.parse(a.entry.detail)['to'] === 'done')?.entry.target).toEqual({ type: 'tasks/Task', id: ids['a'] });
    // without the capability the hub keeps nothing, and nothing is sent
    const quiet = await served();
    await make(quiet, [{ key: 'a', name: 'Not audited' }]);
    expect(quiet.kit.hub.audits).toEqual([]);
  });
});

describe('events', () => {
  /** The payloads of one of the tasks system's events the fake hub stored, in order. */
  const told = (s: Served, name: keyof typeof tasks.events): Array<Record<string, unknown>> => s.kit.hub.emitted(`tasks/${name}`).map((emit) => Obj.parse(emit.payload));

  it('declares every event (each sample checked as the contract is built), and the comment and attachment record events start off', async () => {
    const s = await served();
    const emits = s.kit.hub.manifests.at(-1)?.emits ?? [];
    expect(emits.map((decl) => decl.name).sort()).toEqual([
      'agent_cap.reached', 'board.member_added', 'board.member_removed', 'board.paused', 'board.resumed', 'board.spend_cap_reached', 'critical_path.changed',
      'executor.refused', 'executor.run_finished', 'executor.run_started', 'level.finished', 'level.started', 'series.skipped', 'series.stopped', 'series.task_made',
      'task.assigned', 'task.attached', 'task.cancelled', 'task.claim_lapsed', 'task.claimed', 'task.commented', 'task.done', 'task.due_soon', 'task.failed',
      'task.overdue', 'task.ready', 'task.related', 'task.released', 'task.review_needed', 'task.scheduled_time', 'task.state_changed', 'task.unblocked', 'task.unrelated',
    ]);
    expect(emits.find((decl) => decl.name === 'critical_path.changed')?.default).toBe('off');
    expect(tasks.defs.types.Comment.records?.events).toBe(false);
    expect(tasks.defs.types.Attachment.records?.events).toBe(false);
  });

  it('a claim, a finish and what it unblocks: state changes, done, unblocked and ready, each once', async () => {
    const s = await served();
    const ids = await make(s, [{ key: 'a', name: 'First', assignee: { kind: 'person', id: TEST_USER.id } }, { key: 'b', name: 'Second', blockedBy: ['a'] }]);
    const a = ids['a'] ?? '';
    const b = ids['b'] ?? '';
    await s.settle();
    // a new task with an assignee is assigned; the one with nothing before it is ready
    expect(told(s, 'task.assigned')).toEqual([expect.objectContaining({ task: a, to: { kind: 'person', id: TEST_USER.id } })]);
    expect(told(s, 'task.ready').map((p) => p['task'])).toEqual([a]);

    await s.kit.call('claim', { task: a }, as(s, 'claim', { agent: true }));
    expect(told(s, 'task.claimed')).toEqual([expect.objectContaining({ task: a, name: 'First', holder: SYSTEM_CALLER })]);
    expect(told(s, 'task.state_changed')).toEqual([expect.objectContaining({ task: a, from: 'open', to: 'active', by: SYSTEM_CALLER, note: `Claimed by ${SYSTEM_CALLER}.` })]);

    await s.kit.call('complete', { task: a, result: 'All went well.' }, as(s, 'complete', { agent: true }));
    expect(told(s, 'task.state_changed').at(-1)).toMatchObject({ task: a, from: 'active', to: 'done' });
    expect(told(s, 'task.done')).toEqual([expect.objectContaining({ task: a, name: 'First', result: 'All went well.', assignee: { kind: 'person', id: TEST_USER.id } })]);
    await s.settle();
    expect(told(s, 'task.unblocked')).toEqual([expect.objectContaining({ task: b, blocker: a })]);
    expect(told(s, 'task.ready').map((p) => p['task'])).toEqual([a, b]);
    // another pass tells nothing new
    await s.settle();
    expect(told(s, 'task.ready')).toHaveLength(2);
    // every emit fit its type
    expect(s.kit.hub.emits.filter((emit) => !emit.stored)).toEqual([]);
  });

  it('fail, cancel, review, assign, relate, comment, attach and release', async () => {
    const s = await served();
    const ids = await make(s, [{ key: 'a', name: 'A' }, { key: 'b', name: 'B' }, { key: 'c', name: 'C' }, { key: 'd', name: 'D' }]);
    const [a, b, c, d] = [ids['a'] ?? '', ids['b'] ?? '', ids['c'] ?? '', ids['d'] ?? ''];
    await s.kit.call('start', { task: a }, as(s, 'start'));
    await s.kit.call('fail', { task: a, reason: 'The vendor said no.' }, as(s, 'fail'));
    expect(told(s, 'task.failed')).toEqual([expect.objectContaining({ task: a, reason: 'The vendor said no.', by: TEST_USER.id })]);
    await s.kit.call('cancel', { task: b, reason: 'Not needed.' }, as(s, 'cancel'));
    expect(told(s, 'task.cancelled')).toEqual([expect.objectContaining({ task: b, reason: 'Not needed.' })]);
    await s.kit.call('start', { task: c }, as(s, 'start'));
    await s.kit.call('set_state', { task: c, state: 'review', note: 'Check the totals.' }, as(s, 'set_state'));
    expect(told(s, 'task.review_needed')).toEqual([expect.objectContaining({ task: c, note: 'Check the totals.' })]);
    await s.kit.call('update', { tasks: [{ id: d, assignee: { kind: 'agent', id: 'code/helper' } }] }, as(s, 'update'));
    expect(told(s, 'task.assigned')).toEqual([expect.objectContaining({ task: d, to: { kind: 'agent', id: 'code/helper' }, by: TEST_USER.id })]);
    // a save that changes neither the assignee nor the executor tells nothing
    await s.kit.call('update', { tasks: [{ id: d, name: 'D again' }] }, as(s, 'update'));
    expect(told(s, 'task.assigned')).toHaveLength(1);
    await s.kit.call('relate', { from: c, to: d, kind: 'blocks' }, as(s, 'relate'));
    expect(told(s, 'task.related')).toEqual([{ from: c, to: d, kind: 'blocks', by: TEST_USER.id }]);
    await s.kit.call('unrelate', { from: c, to: d, kind: 'blocks' }, as(s, 'unrelate'));
    expect(told(s, 'task.unrelated')).toEqual([{ from: c, to: d, kind: 'blocks', by: TEST_USER.id }]);
    const comment = (await s.kit.call('comment', { task: d, body: 'Looks good.' }, as(s, 'comment'))).result.id;
    expect(told(s, 'task.commented')).toEqual([{ task: d, name: 'D again', comment, by: TEST_USER.id, text: 'Looks good.' }]);
    const attachment = (await s.kit.call('attach', { task: d, name: 'notes.md', uri: 'fs://notes.md' }, as(s, 'attach'))).result.id;
    expect(told(s, 'task.attached')).toEqual([{ task: d, name: 'D again', attachment, uri: 'fs://notes.md', label: 'notes.md', by: TEST_USER.id }]);
    await s.kit.call('claim', { task: d }, as(s, 'claim', { agent: true }));
    await s.kit.call('release', { task: d, note: 'Out of time.' }, as(s, 'release', { agent: true }));
    expect(told(s, 'task.released')).toEqual([expect.objectContaining({ task: d, holder: SYSTEM_CALLER, note: 'Out of time.' })]);
    expect(s.kit.hub.emits.filter((emit) => !emit.stored)).toEqual([]);
  });

  it('a claim that ran out: the state change by the system and claim_lapsed', async () => {
    const s = await served({ lease: 60_000 });
    const ids = await make(s, [{ key: 'a', name: 'Dropped' }]);
    await s.kit.call('claim', { task: ids['a'] ?? '' }, as(s, 'claim', { agent: true }));
    s.clock.t += 61_000;
    await s.settle();
    expect(told(s, 'task.claim_lapsed')).toEqual([expect.objectContaining({ task: ids['a'], holder: SYSTEM_CALLER })]);
    expect(told(s, 'task.state_changed').at(-1)).toMatchObject({ from: 'active', to: 'open', by: 'tasks' });
  });

  it('the date scan: due soon within the board\'s window, overdue and scheduled time, once per task and date', async () => {
    const s = await served();
    const board = (await s.kit.call('board_save', { name: 'Soon', dueSoon: 2 * HOUR }, as(s, 'board_save'))).result.id;
    const ids = await make(s, [
      { key: 'soon', name: 'Soon', board, due: '2026-12-14T10:30Z' },
      { key: 'later', name: 'Later', board, due: '2026-12-14T15:00Z' },
      { key: 'late', name: 'Late', due: '2026-12-13T09:00Z' },
      { key: 'ancient', name: 'Ancient', due: '2026-11-01T09:00Z' },
      { key: 'plan', name: 'Planned', scheduled: '2026-12-14T09:30Z' },
    ]);
    await s.settle();
    expect(told(s, 'task.due_soon').map((p) => p['task'])).toEqual([ids['soon']]);
    expect(told(s, 'task.overdue').map((p) => p['task'])).toEqual([ids['late']]);
    expect(told(s, 'task.scheduled_time')).toEqual([]);
    const dedupes = s.kit.hub.emitted('tasks/task.overdue').map((emit) => emit.dedupe);
    expect(dedupes).toEqual([`${ids['late'] ?? ''}:${String(Date.UTC(2026, 11, 13, 9))}`]);
    // an hour on: the scheduled time came, the later one is not yet within two hours, nothing is told twice
    s.clock.t += HOUR;
    await s.settle();
    expect(told(s, 'task.scheduled_time')).toEqual([expect.objectContaining({ task: ids['plan'], state: 'open' })]);
    expect(told(s, 'task.due_soon')).toHaveLength(1);
    expect(told(s, 'task.overdue')).toHaveLength(1);
    // a new due date fires again; a done task is never overdue
    await s.kit.call('update', { tasks: [{ id: ids['late'] ?? '', due: '2026-12-14T09:45Z' }] }, as(s, 'update'));
    await s.kit.call('complete', { task: ids['soon'] ?? '' }, as(s, 'complete'));
    s.clock.t += 2 * HOUR;
    await s.settle();
    expect(told(s, 'task.overdue').map((p) => p['task'])).toEqual([ids['late'], ids['late']]);
    expect(told(s, 'task.due_soon').map((p) => p['task'])).toEqual([ids['soon']]);
    // within the board's two hours of the later one
    s.clock.t += 90 * 60_000;
    await s.settle();
    expect(told(s, 'task.due_soon').map((p) => p['task'])).toEqual([ids['soon'], ids['later']]);
  });

  it('nothing is told of an event an admin turned off, and the others still are', async () => {
    const s = await served();
    const ids = await make(s, [{ key: 'a', name: 'Quiet' }]);
    await s.kit.hub.setEventsOn({ 'task.state_changed': false, 'task.due_soon': false });
    await s.kit.call('complete', { task: ids['a'] ?? '' }, as(s, 'complete'));
    expect(told(s, 'task.state_changed')).toEqual([]);
    expect(s.kit.hub.emits.filter((emit) => emit.name === 'task.state_changed' && emit.stored)).toEqual([]);
    expect(told(s, 'task.done')).toHaveLength(1);
  });

  it('executors: a run started and finished, a refusal, a level begun and ended, and the spend cap', async () => {
    const s = await served();
    s.targets.set('demo/worker', () => ({ result: 'Done it.' }));
    const ex = await executor(s, { name: 'Worker', trigger: 'on-request' });
    const ids = await make(s, [{ key: 'a', name: 'Job', executor: ex }]);
    await s.kit.call('run', { task: ids['a'] ?? '' }, as(s, 'run'));
    await s.settle();
    expect(told(s, 'executor.run_started')).toEqual([expect.objectContaining({ task: ids['a'], executor: ex, executorName: 'Worker', trigger: 'request' })]);
    expect(told(s, 'executor.run_finished')).toEqual([expect.objectContaining({ task: ids['a'], outcome: 'done' })]);
    expect(told(s, 'task.claimed')).toEqual([expect.objectContaining({ task: ids['a'], holder: `executor:${ex}` })]);

    const paused = (await s.kit.call('board_save', { name: 'Paused', paused: true }, as(s, 'board_save'))).result.id;
    const more = await make(s, [{ key: 'p', name: 'Waits', executor: ex, board: paused }]);
    await s.kit.call('run', { task: more['p'] ?? '' }, as(s, 'run'));
    await s.settle();
    expect(told(s, 'executor.refused')).toEqual([expect.objectContaining({ task: more['p'], executor: ex })]);
    await s.kit.call('board_save', { id: paused, paused: false }, as(s, 'board_save'));
    expect(told(s, 'board.resumed')).toEqual([expect.objectContaining({ board: paused, name: 'Paused', by: TEST_USER.id })]);
    await s.kit.call('board_save', { id: paused, paused: true }, as(s, 'board_save'));
    expect(told(s, 'board.paused')).toHaveLength(1);

    const levels = (await s.kit.call('board_save', { name: 'Levels' }, as(s, 'board_save'))).result.id;
    const level = await make(s, [{ key: 'l1', name: 'Level one', executor: ex, board: levels }]);
    const running = s.kit.call('run_level', { board: levels }, as(s, 'run_level', { agent: true }));
    const drive = setInterval(() => { void s.settle(); }, 20);
    await running;
    clearInterval(drive);
    expect(told(s, 'level.started')[0]).toMatchObject({ level: 0, tasks: [level['l1']], count: 1 });
    expect(told(s, 'level.finished')[0]).toMatchObject({ level: 0, done: 1, failed: 0 });
    expect(s.kit.hub.emits.filter((emit) => !emit.stored)).toEqual([]);
  });

  it('board people, an outside edit\'s state change and assignee, and a comment made on the Data page', async () => {
    const s = await served();
    const board = (await s.kit.call('board_save', { name: 'Team', members: [{ actor: 'act_member', kind: 'person', role: 'editor' }] }, as(s, 'board_save'))).result.id;
    expect(told(s, 'board.member_added')).toEqual([{ board, name: 'Team', member: 'act_member', role: 'editor', by: TEST_USER.id }]);
    await s.kit.call('board_save', { id: board, members: [] }, as(s, 'board_save'));
    expect(told(s, 'board.member_removed')).toEqual([{ board, name: 'Team', member: 'act_member', by: TEST_USER.id }]);
    const ids = await make(s, [{ key: 'a', name: 'Edited', board }]);
    const a = changed(s, ids['a'] ?? '', (v) => ({ ...v, state: 'done', doneAt: new Date(NOW).toISOString(), assignee: { kind: 'person', id: 'act_member' } }));
    await s.kit.recordChanged('Task', { id: ids['a'] ?? '', change: 'updated', version: a.version, before: a.before, after: a.after, by: TEST_USER.id });
    expect(told(s, 'task.state_changed')).toEqual([expect.objectContaining({ task: ids['a'], from: 'open', to: 'done', by: TEST_USER.id, note: 'Changed outside the tasks fns.' })]);
    expect(told(s, 'task.done')).toHaveLength(1);
    expect(told(s, 'task.assigned')).toEqual([expect.objectContaining({ task: ids['a'], to: { kind: 'person', id: 'act_member' } })]);
    await s.kit.recordChanged('Comment', { id: 'rec_comment1', change: 'created', version: 1, after: { task: ids['a'] ?? '', body: 'From the Data page.', by: TEST_USER.id, byKind: 'person' }, by: TEST_USER.id });
    expect(told(s, 'task.commented')).toEqual([{ task: ids['a'], name: 'Edited', comment: 'rec_comment1', by: TEST_USER.id, text: 'From the Data page.' }]);
  });

  it('repeats: a task made, a skip while the last is open, and stopping', async () => {
    const s = await served();
    const { result } = await s.kit.call('repeat_set', { template: { name: 'Water the plants' }, anchor: 'calendar', when: { dayOfWeek: [1], times: ['08:00'] } }, as(s, 'repeat_set'));
    syncKindFns(s);
    const series = s.kit.hub.kindFns.find((f) => f.kind === 'tasks/series');
    const fire = async () => s.kit.runKind('series', series?.fn.split('/')[1] ?? '', parseValue(SeriesPayload, series?.payload), {}, { run: runInfo(s.kit, 'series', s.clock.t, { agent: true }) });
    await fire();
    expect(told(s, 'series.task_made')).toEqual([expect.objectContaining({ series: result.series, name: 'Water the plants', n: 1, owner: TEST_USER.id })]);
    await fire();
    expect(told(s, 'series.skipped')).toEqual([expect.objectContaining({ series: result.series, open: s.kit.records('Task')[0]?.id })]);
    expect(told(s, 'task.commented')).toEqual([expect.objectContaining({ by: 'tasks' })]);
    await s.kit.call('repeat_stop', { series: result.series }, as(s, 'repeat_stop'));
    expect(told(s, 'series.stopped')).toEqual([{ series: result.series, name: 'Water the plants', by: TEST_USER.id, owner: TEST_USER.id }]);
  });

  it('an agent\'s cap on task changes: told once, when it is first reached', async () => {
    const s = await served({ agentChangesPerDay: 2 });
    const ids = await make(s, [{ key: 'a', name: 'A' }]);
    for (let i = 0; i < 4; i++) { await s.kit.run('comment', { task: ids['a'] ?? '', body: `note ${String(i)}` }, as(s, 'comment', { agent: true })); }
    expect(told(s, 'agent_cap.reached')).toEqual([expect.objectContaining({ agent: SYSTEM_CALLER, person: TEST_USER.id, kind: 'day', cap: 2 })]);
  });
});
