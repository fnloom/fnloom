/**
 * The trigger engine with a fake clock and the SDK's fake hub, batches delivered as the hub's `triggers` consumer
 * sends them: a matched event runs once even when delivered twice (keyed `<trigger>:<event id>`); debounce and batch
 * gather by key until their window is due; the loop guards (an A → B → A ping-pong stops at the pair rule, a chain past
 * the depth cap, a trigger's own runs); the rate throttle and the spend cap; a stale trigger refuses and its owner is
 * told; a firing waits for approval and runs once approved; the breaker pauses a trigger that keeps failing; and the
 * kind's run works out `when` and the args from the event and records the firing.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mintId, QualifiedName, type EventView, type Json, type KindFnWire, type RunSettled } from '@fnloom/core';
import { localStoreConnect } from '@fnloom/sdk/server/testing';
import { TEST_USER, testHub, type TestSystem } from '@fnloom/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { FiringShape, triggers, type TriggersConfigInput } from '../shared/index.ts';
import { Engine, type Clock } from './engine.ts';
import { triggersEnv } from './env.ts';
import { createTriggersImpl } from './impl.ts';
import { triggersMigrations } from './store.ts';

const HOUR = 3_600_000;
const START = Date.parse('2026-12-14T09:00:00Z');

class FakeClock implements Clock {
  t: number;
  constructor(t: number) { this.t = t; }
  now(): number { return this.t; }
}

const TARGET = QualifiedName.parse('demo/echo');
const TARGET_ARGS = { name: 'obj', props: { text: { type: { name: 'text' } } } };
const TARGET_RETURNS = { name: 'obj', props: { said: { type: { name: 'text' } } } };
const EVENT = 'tasks/task.state_changed';
const PAYLOAD_TYPE = { name: 'obj', props: { task: { type: { name: 'text' } }, to: { type: { name: 'text' } } } };
/** `{ text: event.title }`. */
const TITLE_ARGS = { kind: 'new', type: TARGET_ARGS, value: { text: { kind: 'get', path: [{ prop: 'event' }, { prop: 'title' }] } } };
/** `event.payload.to == "done"`. */
const WHEN_DONE = { kind: 'get', path: [{ prop: 'event' }, { prop: 'payload' }, { prop: 'to' }, { prop: 'eq' }, { args: { other: { kind: 'new', type: { name: 'text' }, value: 'done' } } }] };

/** A trigger fn as `kindFns` lists it. */
function trigger(local: string, extra: Record<string, Json> = {}, on: Record<string, Json> = {}): KindFnWire {
  return {
    fn: QualifiedName.parse(`triggers/${local}`), kind: QualifiedName.parse('triggers/trigger'), owner: TEST_USER.id, title: local.replace(/_/g, ' '), version: 1,
    payload: { on: { events: [EVENT], payload: PAYLOAD_TYPE, types: { [EVENT]: 'h1' }, ...on }, do: { fn: TARGET, args: TITLE_ARGS }, limits: {}, notify: 'failed', ...extra },
    removed: false, updatedAt: START,
  };
}

let seq = 0;
/** An event as the hub delivers it. */
function event(task: string, to = 'done', more: Partial<EventView> = {}): EventView {
  seq += 1;
  return {
    id: mintId('event'), seq, name: QualifiedName.parse(EVENT), system: 'tasks' as EventView['system'], at: START, title: `Task ${task} went to ${to}`, depth: 0, sensitivity: 'normal',
    subject: { kind: 'tasks/Task', id: task }, subjectKey: `tasks/Task:${task}`, payload: { task, to }, ...more,
  };
}

type Kit = TestSystem<'triggers', (typeof triggers)['defs']>;

let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const step of cleanup.reverse()) await step(); cleanup = []; });

/** The system served with a fake clock, its triggers listed and read. */
async function served(list: KindFnWire[], options: { config?: TriggersConfigInput; hold?: boolean; result?: (args: Json) => RunSettled } = {}) {
  const clock = new FakeClock(START);
  const dir = mkdtempSync(join(tmpdir(), 'triggers-engine-'));
  const settings = { ...triggersEnv.parse(), TRIGGERS_POLL: HOUR, TRIGGERS_BREAK_FAILURES: 3 };
  const engine = new Engine({ settings, clock });
  const impl = createTriggersImpl({ settings, engine, clock });
  const kit: Kit = await testHub(triggers, impl, { serve: { store: { migrations: triggersMigrations } }, host: { storeConnect: localStoreConnect(dir) }, config: options.config ?? {} });
  cleanup.push(async () => { await kit.stop(); await engine.stop(); rmSync(dir, { recursive: true, force: true }); });
  const calls: Array<{ fn: string; args: Json }> = [];
  const held: Array<{ call: { parent: string; key: string }; settle: (settled: RunSettled) => void }> = [];
  kit.hub.onCall = (call) => {
    if (call.fn === 'hub/fns_get') return Promise.resolve({ status: 'done', result: { fn: TARGET, kind: 'native', description: 'Says it.', version: 1, available: true, args: TARGET_ARGS, returns: TARGET_RETURNS } });
    calls.push({ fn: call.fn, args: call.args });
    if (options.hold === true) return new Promise<RunSettled>((resolve) => { held.push({ call, settle: resolve }); });
    return Promise.resolve(options.result?.(call.args) ?? { status: 'done', result: { said: 'ok' } });
  };
  kit.hub.kindFns = list;
  await kit.hub.peer().call('event', { type: 'fns', added: list.map((fn) => fn.fn), removed: [], changed: [] });
  await engine.idle();

  const deliver = async (views: EventView[], names: string[] = list.map((fn) => fn.fn), stale: string[] = []): Promise<void> => {
    await kit.hub.peer().call('hubEvents', {
      consumer: 'triggers', events: views,
      triggers: views.map((view) => ({ event: view.id, triggers: names.map((name) => QualifiedName.parse(name)), ...(stale.length === 0 ? {} : { stale: stale.map((name) => QualifiedName.parse(name)) }) })),
    });
    await engine.idle();
  };
  /** Run a started firing on the system as the hub would: its kind run, then the settled `run` event. */
  const runStarted = async (index: number): Promise<RunSettled | undefined> => {
    const start = kit.hub.starts[index];
    if (start === undefined) throw new Error(`no start ${String(index)}`);
    const run = kit.hub.startedRuns.get(start.key)?.run;
    const fn = kit.hub.kindFns.find((item) => item.fn === start.fn);
    if (run === undefined || fn === undefined) throw new Error('no run');
    const outcome = await kit.hub.run(start.fn, start.args, { kind: 'triggers/trigger', payload: fn.payload, run: kit.hub.runInfo(start.fn, { id: run }) });
    const status = outcome.status === 'done' ? 'done' : outcome.status === 'cancelled' ? 'cancelled' : 'failed';
    await kit.hub.peer().call('event', { type: 'run', run, fn: start.fn, update: { type: 'status', status }, notified: false });
    await engine.idle();
    return undefined;
  };
  const firings = (): FiringShape[] => kit.records('Firing').map((record) => FiringShape.parse(record.value)).sort((a, b) => a.at - b.at);
  return { kit, clock, engine, calls, held, deliver, runStarted, firings };
}

describe('the trigger engine', () => {
  it('runs a matched event once, even when it is delivered twice, as the owner with the event as the cause', async () => {
    const s = await served([trigger('echo_done', {}, { when: WHEN_DONE })]);
    const done = event('t1');
    await s.deliver([done]);
    await s.deliver([done]);
    expect(s.kit.hub.starts).toHaveLength(1);
    expect(s.kit.hub.starts[0]).toMatchObject({ fn: 'triggers/echo_done', key: `triggers/echo_done:${done.id}`, args: { event: done.id }, cause: done.id, priority: 'background' });
    await s.runStarted(0);
    expect(s.calls).toEqual([{ fn: TARGET, args: { text: `Task t1 went to done` } }]);
    expect(s.firings()).toEqual([expect.objectContaining({ trigger: 'triggers/echo_done', event: done.id, status: 'ran', args: { text: 'Task t1 went to done' } })]);
    expect(s.kit.hub.emitted('firing.finished').map((emit) => emit.payload)).toEqual([expect.objectContaining({ status: 'ran', event: done.id })]);
  });

  it('skips events its condition says no to, and records nothing for them', async () => {
    const s = await served([trigger('echo_done', {}, { when: WHEN_DONE })]);
    await s.deliver([event('t1', 'active')]);
    expect(s.kit.hub.starts).toHaveLength(0);
    expect(s.firings()).toEqual([]);
    expect((await s.engine.store.state('triggers/echo_done')).skipped).toBe(1);
  });

  it('keeps one key\'s firings in order: the second waits until the first settles', async () => {
    const s = await served([trigger('echo')]);
    await s.deliver([event('t1', 'active'), event('t1', 'done'), event('t2')]);
    expect(s.kit.hub.starts.map((start) => start.args)).toEqual([{ event: expect.any(String) }, { event: expect.any(String) }]);
    expect(s.kit.hub.starts.map((start) => start.key.includes(':evt_'))).toEqual([true, true]);
    await s.runStarted(0);
    expect(s.kit.hub.starts).toHaveLength(3);
  });

  it('debounces by key on the fake clock: one firing, with the last event, once things are quiet', async () => {
    const s = await served([trigger('quiet', { window: { mode: 'debounce', ms: 60_000 } })]);
    const first = event('t1', 'active');
    const last = event('t1', 'done');
    await s.deliver([first]);
    s.clock.t += 30_000;
    await s.deliver([last]);
    s.clock.t += 59_000;
    await s.engine.tick();
    await s.engine.idle();
    expect(s.kit.hub.starts).toHaveLength(0);
    s.clock.t += 2_000;
    await s.engine.tick();
    await s.engine.idle();
    expect(s.kit.hub.starts.map((start) => start.args)).toEqual([{ event: last.id }]);
  });

  it('batches by key: the window\'s events fire together when it is due, or at once when it is full', async () => {
    const s = await served([trigger('batched', { window: { mode: 'batch', ms: 60_000, max: 3 } })]);
    const one = [event('t1'), event('t1')];
    await s.deliver(one);
    expect(s.kit.hub.starts).toHaveLength(0);
    s.clock.t += 61_000;
    await s.engine.tick();
    await s.engine.idle();
    expect(s.kit.hub.starts.map((start) => start.args)).toEqual([{ events: one.map((view) => view.id) }]);
    const full = [event('t2'), event('t2'), event('t2')];
    await s.deliver(full);
    expect(s.kit.hub.starts.map((start) => start.args)).toContainEqual({ events: full.map((view) => view.id) });
  });

  it('stops an A → B → A ping-pong at the pair rule, a chain past the depth cap, and its own runs\' events', async () => {
    const s = await served([trigger('a'), trigger('b')], { config: { maxDepth: 3 } });
    const origin = event('t1');
    await s.deliver([origin], ['triggers/a']);
    // B hears what A's run caused, then A hears what B's run caused: same task, same chain
    const byA = event('t1', 'done', { cause: origin.id, causeTrigger: QualifiedName.parse('triggers/a'), depth: 1 });
    await s.deliver([byA], ['triggers/b']);
    const byB = event('t1', 'done', { cause: byA.id, causeTrigger: QualifiedName.parse('triggers/b'), depth: 2 });
    await s.deliver([byB], ['triggers/a']);
    expect(s.firings().find((firing) => firing.trigger === 'triggers/a' && firing.event === byB.id)).toMatchObject({ status: 'loop-stopped', summary: 'It already fired on this in the same chain of reactions.' });
    // its own run's event, on another task
    const ownOther = event('t9', 'done', { cause: origin.id, causeTrigger: QualifiedName.parse('triggers/a'), depth: 1 });
    await s.deliver([ownOther], ['triggers/a']);
    expect(s.firings().find((firing) => firing.event === ownOther.id)).toMatchObject({ status: 'loop-stopped', summary: 'Its own run caused this event.' });
    // past the depth cap
    const deep = event('t5', 'done', { depth: 4 });
    await s.deliver([deep], ['triggers/b']);
    expect(s.firings().find((firing) => firing.event === deep.id)).toMatchObject({ status: 'loop-stopped' });
    expect(s.kit.hub.emitted('firing.refused').length).toBeGreaterThanOrEqual(3);
  });

  it('keeps to the admin\'s chain depth when it is lower than its own', async () => {
    const s = await served([trigger('shallow')]);
    const deep = event('t1', 'done', { depth: 2 });
    await s.kit.hub.peer().call('hubEvents', { consumer: 'triggers', events: [deep], triggers: [{ event: deep.id, triggers: [QualifiedName.parse('triggers/shallow')] }], settings: { maxDepth: 1, firingsPerDay: 500 } });
    await s.engine.idle();
    expect(s.firings()).toEqual([expect.objectContaining({ status: 'loop-stopped', summary: 'It is 2 reactions deep, past the most (1).' })]);
  });

  it('throttles past its rate, and refuses past its daily spend', async () => {
    const s = await served([trigger('fast', { limits: { perHour: 2 } }), trigger('dear', { limits: { maxSpend: 2, spendPerDay: 3 } })]);
    await s.deliver([event('a1'), event('a2'), event('a3')], ['triggers/fast']);
    await s.runStarted(0);
    await s.runStarted(1);
    expect(s.firings().filter((firing) => firing.trigger === 'triggers/fast').map((firing) => firing.status).sort()).toEqual(['ran', 'ran', 'throttled']);
    await s.deliver([event('b1'), event('b2')], ['triggers/dear']);
    const dear = s.firings().filter((firing) => firing.trigger === 'triggers/dear');
    expect(dear.map((firing) => firing.status)).toContain('refused');
    expect(dear.find((firing) => firing.status === 'refused')?.summary).toMatch(/one more could pass its \$3\.00 a day/);
  });

  it('refuses for a stale trigger and tells its owner once', async () => {
    const s = await served([trigger('stale_one')]);
    await s.deliver([event('t1')], ['triggers/stale_one'], ['triggers/stale_one']);
    await s.deliver([event('t2')], ['triggers/stale_one'], ['triggers/stale_one']);
    expect(s.kit.hub.starts).toHaveLength(0);
    expect(s.firings().map((firing) => firing.status)).toEqual(['refused', 'refused']);
    expect(s.kit.hub.ownerNotices.filter((notice) => notice.notice.title.includes('needs a look'))).toHaveLength(1);
    expect((await s.engine.store.state('triggers/stale_one')).stale?.why).toMatch(/payload changed/);
  });

  it('waits while its target asks for approval, then runs once approved', async () => {
    const s = await served([trigger('careful')], { hold: true });
    await s.deliver([event('t1')]);
    const running = s.runStarted(0);
    for (let i = 0; i < 50 && s.held.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    const pending = s.held[0];
    if (pending === undefined) throw new Error('no target call');
    await s.kit.hub.peer().call('child', { parent: pending.call.parent, key: pending.call.key, run: 'run_child1', update: { type: 'status', status: 'awaiting-approval' } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await s.engine.store.going('triggers/careful')).map((row) => row.status)).toEqual(['waiting']);
    await s.kit.hub.peer().call('child', { parent: pending.call.parent, key: pending.call.key, run: 'run_child1', update: { type: 'status', status: 'running' } });
    pending.settle({ status: 'done', result: { said: 'ok' } });
    await running;
    expect(s.firings().map((firing) => firing.status)).toEqual(['ran']);
  });

  it('pauses itself after failing again and again, tells its owner, and hears nothing until resumed', async () => {
    const s = await served([trigger('flaky')], { result: () => ({ status: 'failed', error: { class: 'fatal', message: 'down' } }) });
    for (let i = 0; i < 3; i += 1) {
      await s.deliver([event(`t${String(i)}`)]);
      await s.runStarted(i);
    }
    expect((await s.engine.store.state('triggers/flaky')).broken?.why).toBe('It failed 3 times in a row.');
    expect(s.kit.hub.emitted('trigger.paused')).toHaveLength(1);
    await s.deliver([event('t9')]);
    expect(s.kit.hub.starts).toHaveLength(3);
    await s.engine.resumed('triggers/flaky', TEST_USER.id);
    await s.deliver([event('t10')]);
    expect(s.kit.hub.starts).toHaveLength(4);
  });
});
