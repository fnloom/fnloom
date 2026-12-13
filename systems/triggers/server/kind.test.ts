/**
 * The `triggers/trigger` kind's check and describe, and the programs they check: `when` gives a bool, the args the
 * target's args, both over `event` typed by the payload the trigger was checked against, calling no fns; a check fn
 * must only read; describe gives the run's own args, the target's result and its deps, and the programs as gin code.
 */
import { GinExprDef, GinTypeDef, IDS, QualifiedName, SystemName, type KindFnShape } from '@fnloom/core';
import type { KindCheckCtx } from '@fnloom/sdk';
import { describe, expect, it } from 'vitest';
import { TriggerPayload } from '../shared/types.ts';
import { describeTrigger, triggerProblems } from './kind.ts';
import { whenProgram } from './programs.ts';

const TARGET_ARGS = { name: 'obj', props: { text: { type: { name: 'text' } } } };
const TARGET: KindFnShape = { args: TARGET_ARGS, returns: { name: 'obj', props: {} }, description: 'Says it.', mode: 'write' };
const PAYLOAD_TYPE = { name: 'obj', props: { to: { type: { name: 'text' } } } };
const WHEN_DONE = { kind: 'get', path: [{ prop: 'event' }, { prop: 'payload' }, { prop: 'to' }, { prop: 'eq' }, { args: { other: { kind: 'new', type: { name: 'text' }, value: 'done' } } }] };
const ARGS = { kind: 'new', type: TARGET_ARGS, value: { text: { kind: 'get', path: [{ prop: 'event' }, { prop: 'title' }] } } };

const ctx = (fns: Record<string, KindFnShape>): KindCheckCtx => ({ type: () => Promise.resolve(undefined), fn: (name) => Promise.resolve(fns[name]) });
const payload = (over: Record<string, unknown> = {}, on: Record<string, unknown> = {}): TriggerPayload => TriggerPayload.parse({
  on: { events: ['tasks/task.state_changed'], payload: PAYLOAD_TYPE, when: WHEN_DONE, ...on }, do: { fn: 'demo/say', args: ARGS }, ...over,
});

describe('the trigger kind', () => {
  it('finds nothing wrong with a trigger whose programs fit the event and the target', async () => {
    expect(await triggerProblems(payload(), ctx({ 'demo/say': TARGET }))).toEqual([]);
  });

  it('says what is wrong: a missing target, a condition that isn\'t a bool, args of the wrong shape, a check that writes', async () => {
    expect((await triggerProblems(payload(), ctx({}))).join(' ')).toMatch(/do\.fn: demo\/say is not a fn its owner can run/);
    const notBool = await triggerProblems(payload({}, { when: { kind: 'get', path: [{ prop: 'event' }, { prop: 'title' }] } }), ctx({ 'demo/say': TARGET }));
    expect(notBool.join(' ')).toMatch(/^when: /);
    const wrongArgs = await triggerProblems(payload({ do: { fn: 'demo/say', args: { kind: 'new', type: { name: 'obj', props: { other: { type: { name: 'num' } } } }, value: { other: { kind: 'new', type: { name: 'num' }, value: 1 } } } } }), ctx({ 'demo/say': TARGET }));
    expect(wrongArgs.join(' ')).toMatch(/args: /);
    const writes = await triggerProblems(payload({}, { check: { fn: 'demo/say', args: ARGS } }), ctx({ 'demo/say': TARGET }));
    expect(writes.join(' ')).toMatch(/a check only reads/);
  });

  it('refuses selfFire without once or a cooldown, and debounce without its time', () => {
    expect(TriggerPayload.safeParse({ on: { events: ['tasks/*'] }, do: { fn: 'demo/say', args: ARGS }, selfFire: true }).success).toBe(false);
    expect(TriggerPayload.safeParse({ on: { events: ['tasks/*'] }, do: { fn: 'demo/say', args: ARGS }, selfFire: true, window: { mode: 'once' } }).success).toBe(true);
    expect(TriggerPayload.safeParse({ on: { events: ['tasks/*'] }, do: { fn: 'demo/say', args: ARGS }, window: { mode: 'debounce' } }).success).toBe(false);
  });

  it('describes a run on an event: its args, the target\'s result, its deps and its programs in gin', async () => {
    const description = await describeTrigger(payload({ on: { events: ['tasks/task.state_changed'], payload: PAYLOAD_TYPE, when: WHEN_DONE, whenAsked: 'only when done' } }), ctx({ 'demo/say': TARGET }));
    expect(description.deps).toEqual(['demo/say', 'hub/fns_get', 'hub/event_get']);
    expect(description.effects).toMatchObject({ mode: 'write', free: true });
    expect(description.readable?.code).toContain('// only when done');
    expect(description.readable?.code).toContain('Reacts to: tasks/task.state_changed');
  });

  it('runs `when` on an event, typed by its payload', async () => {
    const lookups = { types: () => Promise.resolve({ types: [], missing: [] }), fn: () => Promise.resolve(undefined) };
    const view = (to: string) => ({ id: IDS.event.parse('evt_1'), seq: 1, name: QualifiedName.parse('tasks/task.state_changed'), system: SystemName.parse('tasks'), at: 0, title: 't', depth: 0, sensitivity: 'normal' as const, payload: { to } });
    const when = whenProgram(GinExprDef.parse(WHEN_DONE), GinTypeDef.parse(PAYLOAD_TYPE));
    expect(await when.run({ event: view('done') }, lookups)).toBe(true);
    expect(await when.run({ event: view('open') }, lookups)).toBe(false);
  });
});
