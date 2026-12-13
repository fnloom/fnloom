/**
 * The hooks system's chat fns over the SDK's fake hub: save_hook resolves its events through the catalog and keeps
 * the payload type its programs were checked against; make_hook has the authoring agent find the event, load it and
 * write the condition and args from words (a scripted model), tried on the sample; a test is a dry run that calls
 * nothing but reads; letting runs go ahead without asking is the person's own choice, refused for events other people
 * see too; pause and resume save a new version.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Json, QualifiedName, type KindFnWire, type RunSettled } from '@fnloom/core';
import { hub, wireType } from '@fnloom/sdk';
import { localStoreConnect } from '@fnloom/sdk/server/testing';
import { mockModel, TEST_USER, testHub, toolCall, type ScriptStep, type TestSystem } from '@fnloom/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { HookPayload, hooks } from '../shared/index.ts';
import { Engine, type Clock } from './engine.ts';
import { hooksEnv } from './env.ts';
import { createHooksImpl } from './impl.ts';
import { hooksMigrations } from './store.ts';

const START = Date.parse('2026-12-14T09:00:00Z');
const MEMBER = { ...TEST_USER, role: 'member' as const };
const EVENT = 'tasks/task.state_changed';
const SHARED_EVENT = 'hub/run.settled';
const PAYLOAD_TYPE = { name: 'obj', props: { task: { type: { name: 'text' } }, to: { type: { name: 'text' } }, note: { type: { name: 'optional', generic: { T: { name: 'text' } } } } } };
const NOTIFY_ARGS = wireType(hooks.fns.notify.args);
const NOTIFY_RETURNS = wireType(hooks.fns.notify.returns);
const WHEN_DONE = { kind: 'get', path: [{ prop: 'event' }, { prop: 'payload' }, { prop: 'to' }, { prop: 'eq' }, { args: { other: { kind: 'new', type: { name: 'text' }, value: 'done' } } }] };
const NOTICE_ARGS = { kind: 'new', type: NOTIFY_ARGS, value: { title: { kind: 'get', path: [{ prop: 'event' }, { prop: 'title' }] } } };

class FakeClock implements Clock {
  t = START;
  now(): number { return this.t; }
}

const done = (result: unknown): RunSettled => ({ status: 'done', result: Json.parse(result) });
const FnArg = z.object({ fn: z.string() });

type Kit = TestSystem<'hooks', (typeof hooks)['defs']>;
let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const step of cleanup.reverse()) await step(); cleanup = []; });

/** The type of an event as `hub/event_type` answers. */
function eventType(name: string, options: { forOnePerson?: boolean; mayListen?: boolean } = {}) {
  return {
    name, system: name.split('/')[0], description: `${name} happened.`, title: 'Task {{task}} went to {{to}}', payload: PAYLOAD_TYPE, typeHash: `hash-${name}`,
    fields: [{ name: 'task', type: 'text' }, { name: 'to', type: 'text' }, { name: 'note', type: 'optional text' }], sample: { task: 't1', to: 'done', note: 'Shipped' },
    audience: 'the person', sensitivity: 'normal', untrusted: ['note'], on: true, status: 'declared', mayListen: options.mayListen ?? true, forOnePerson: options.forOnePerson ?? true,
  };
}

async function served(options: { script?: readonly ScriptStep[]; shared?: boolean } = {}) {
  const clock = new FakeClock();
  const dir = mkdtempSync(join(tmpdir(), 'hooks-fns-'));
  const settings = { ...hooksEnv.parse(), HOOKS_POLL: 3_600_000 };
  const engine = new Engine({ settings, clock });
  const kit: Kit = await testHub(hooks, createHooksImpl({ settings, engine, clock }), {
    serve: { store: { migrations: hooksMigrations } }, host: { storeConnect: localStoreConnect(dir) }, config: {}, model: mockModel(options.script ?? []),
  });
  cleanup.push(async () => { await kit.stop(); await engine.stop(); rmSync(dir, { recursive: true, force: true }); });
  const calls: string[] = [];
  const allowed: Array<{ fn: string; allow: boolean }> = [];
  kit.hub.onCall = (call) => {
    calls.push(call.fn);
    const asked = call.fn === hub.fns.fns_get.name ? FnArg.parse(call.args).fn : undefined;
    if (asked === hooks.fns.notify.name) return Promise.resolve(done({ fn: asked, kind: 'native', description: 'Notify the person.', version: 1, available: true, args: NOTIFY_ARGS, returns: NOTIFY_RETURNS }));
    if (call.fn === hub.fns.event_type.name) {
      const name = z.object({ event: z.string() }).parse(call.args).event;
      return Promise.resolve(done(eventType(name, { forOnePerson: name !== SHARED_EVENT })));
    }
    if (call.fn === hub.fns.events_catalog.name) return Promise.resolve(done({ detail: 'fields', types: [{ name: EVENT, description: 'A task changed state.', fields: ['task', 'to', 'note'], on: true }], left: 0 }));
    if (call.fn === hub.fns.fns_allow_runs.name) {
      const one = z.object({ fn: z.string(), allow: z.boolean() }).parse(call.args);
      allowed.push(one);
      return Promise.resolve(done({ fn: one.fn, allowed: one.allow }));
    }
    return Promise.resolve(kit.hub.fns.settle(call) ?? { status: 'failed', error: { class: 'caller', message: `No answer for ${call.fn}.` } });
  };
  const sync = async (): Promise<void> => {
    kit.hub.kindFns = [...kit.hub.fns.kept.values()].map((kept): KindFnWire => ({
      fn: QualifiedName.parse(kept.fn), kind: hooks.kinds.hook.name, owner: TEST_USER.id, title: kept.saved.name, version: kept.version, payload: kept.saved.payload, removed: false, updatedAt: clock.now(),
    }));
    await kit.hub.peer().call('event', { type: 'fns', added: kit.hub.kindFns.map((fn) => fn.fn), removed: [], changed: [] });
    await engine.idle();
  };
  return { kit, calls, allowed, sync, engine };
}

const as = (kit: Kit, fn: string, user: typeof MEMBER | typeof TEST_USER = MEMBER) => ({ run: kit.hub.runInfo(QualifiedName.parse(`hooks/${fn}`), { user, caller: user.id }) });
const definitionOn = (on: object): Json => Json.parse({ on, do: { fn: 'hooks/notify', args: NOTICE_ARGS } });
const definition = definitionOn({ events: [EVENT], when: WHEN_DONE });

describe('hooks/save_hook', () => {
  it('resolves its events and keeps the payload type, hashes and untrusted fields its programs were checked against', async () => {
    const s = await served();
    const run = await s.kit.run('save_hook', { name: 'tell me done tasks', definition }, as(s.kit, 'save_hook'));
    expect(run.outcome).toMatchObject({ status: 'done', result: { hook: 'hooks/tell_me_done_tasks', events: [EVENT], target: 'hooks/notify', notify: 'failed', outsideInput: true } });
    const kept = s.kit.hub.fns.kept.get('hooks/tell_me_done_tasks');
    expect(kept?.saved).toMatchObject({ kind: 'hooks/hook', tags: ['hooks'] });
    const payload = HookPayload.parse(kept?.saved.payload);
    expect(payload.on).toMatchObject({ payload: PAYLOAD_TYPE, types: { [EVENT]: `hash-${EVENT}` }, untrusted: ['note'] });
  });

  it('refuses an event the person may not listen to, at on.events', async () => {
    const s = await served();
    s.kit.hub.onCall = (call) => Promise.resolve(call.fn === hub.fns.event_type.name ? done(eventType(EVENT, { mayListen: false })) : { status: 'failed', error: { class: 'caller', message: 'no' } });
    const run = await s.kit.run('save_hook', { definition }, as(s.kit, 'save_hook'));
    expect(run.outcome.status).toBe('invalid-input');
    expect(JSON.stringify(run.outcome)).toContain('may not listen to');
  });

  it('lets runs go ahead without asking only by the person, and never for events other people see too', async () => {
    const s = await served();
    const own = await s.kit.run('save_hook', { name: 'mine', definition, allowRuns: true }, as(s.kit, 'save_hook'));
    expect(own.outcome).toMatchObject({ status: 'done', result: { runsAllowed: true } });
    expect(s.allowed).toEqual([{ fn: 'hooks/mine', allow: true }]);
    const shared = await s.kit.run('save_hook', { name: 'theirs', definition: definitionOn({ events: [SHARED_EVENT] }), allowRuns: true }, as(s.kit, 'save_hook'));
    expect(shared.outcome).toMatchObject({ status: 'failed' });
    expect(JSON.stringify(shared.outcome)).toContain('other people can see too');
  });
});

describe('hooks/test', () => {
  it('is a dry run on the sample: the condition and the args, with nothing called but reads', async () => {
    const s = await served();
    await s.kit.run('save_hook', { name: 'dry', definition }, as(s.kit, 'save_hook'));
    await s.sync();
    s.calls.length = 0;
    const run = await s.kit.run('test', { hook: 'hooks/dry' }, as(s.kit, 'test'));
    expect(run.outcome).toMatchObject({ status: 'done', result: { outcomes: [{ when: true, args: { title: 'A sample of tasks/task.state_changed' }, problems: [] }] } });
    expect(new Set(s.calls)).toEqual(new Set([hub.fns.fns_get.name, hub.fns.event_type.name]));
  });

  it('tries a definition not saved yet (the builder\'s preview), saving nothing, and gives its problems when it doesn\'t read', async () => {
    const s = await served();
    const run = await s.kit.run('test', { definition }, as(s.kit, 'test'));
    expect(run.outcome).toMatchObject({ status: 'done', result: { outcomes: [{ when: true, args: { title: 'A sample of tasks/task.state_changed' }, problems: [] }] } });
    expect(s.kit.hub.fns.kept.size).toBe(0);
    const wrong = await s.kit.run('test', { definition: definitionOn({ events: [] }) }, as(s.kit, 'test'));
    expect(wrong.outcome).toMatchObject({ status: 'done', result: { outcomes: [{ event: 'definition' }] } });
    expect(JSON.stringify(wrong.outcome)).toContain('on.events');
  });
});

describe('hooks/pause and resume', () => {
  it('save a new version, paused and then not', async () => {
    const s = await served();
    await s.kit.run('save_hook', { name: 'pausable', definition }, as(s.kit, 'save_hook'));
    const paused = await s.kit.run('pause', { hook: 'hooks/pausable', why: 'Holiday' }, as(s.kit, 'pause'));
    expect(paused.outcome).toMatchObject({ status: 'done', result: { paused: { why: 'Holiday' } } });
    expect(HookPayload.parse(s.kit.hub.fns.kept.get('hooks/pausable')?.saved.payload).paused).toMatchObject({ why: 'Holiday' });
    await s.sync();
    const resumed = await s.kit.run('resume', { hook: 'hooks/pausable' }, as(s.kit, 'resume'));
    expect(resumed.outcome).toMatchObject({ status: 'done' });
    expect(HookPayload.parse(s.kit.hub.fns.kept.get('hooks/pausable')?.saved.payload).paused).toBeUndefined();
  });
});

describe('hooks/make_hook', () => {
  it('has the agent find the event, load it and write the condition and args from words, tried on the sample', async () => {
    const s = await served({
      script: [
        toolCall('find_events', { query: 'task done' }),
        toolCall('load_event', { event: EVENT }),
        toolCall('set', { draft: { events: [EVENT], when: WHEN_DONE, args: NOTICE_ARGS } }),
        toolCall('return', {}),
        'Kept the hook.',
      ],
    });
    const run = await s.kit.run('make_hook', { request: 'When a task is done, tell me its title.', name: 'done tasks' }, as(s.kit, 'make_hook'));
    expect(run.outcome).toMatchObject({
      status: 'done',
      result: { hook: { hook: 'hooks/done_tasks', events: [EVENT], target: 'hooks/notify' }, tests: [{ when: true, args: { title: 'A sample of tasks/task.state_changed' } }] },
      undo: { hook: 'hooks/done_tasks' },
    });
    expect(HookPayload.parse(s.kit.hub.fns.kept.get('hooks/done_tasks')?.saved.payload).on.whenAsked).toBe('When a task is done, tell me its title.');
  });
});
