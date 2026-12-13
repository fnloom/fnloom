/**
 * The trigger builder's logic: field rules compile to a `when` the real program runtime checks and runs (all and any,
 * an optional field, an enum, a number), typed args with `{{event.payload.x}}` chips compile to an args program the
 * runtime checks against the target's args and runs on a sample, and both read back into the draft (Edit, Copy).
 */
import { ActorId, EventId, JsonObject, payloadFieldsOf, QualifiedName, SystemName, type EventView, type GinTypeDef, type PayloadField } from '@fnloom/core';
import { wireType } from '@fnloom/sdk';
import { describe, expect, it } from 'vitest';
import { TriggerPayload, triggers } from '../shared/index.ts';
import { argsProgram, checkTriggerProgram, whenProgram } from '../server/programs.ts';
import { argsExpr, combine, definitionOf, draftOf, emptyDraft, opsFor, presets, ruleExpr, rulesOf, sharedFields, typedOf, type FieldRule } from './builder.ts';

const PAYLOAD: GinTypeDef = {
  name: 'obj', props: {
    task: { type: { name: 'text' }, docs: 'The task.' },
    to: { type: { name: 'enum', options: { values: ['open', 'active', 'done'] } }, docs: 'Its new state.' },
    board: { type: { name: 'text' } },
    points: { type: { name: 'num' } },
    note: { type: { name: 'optional', generic: { T: { name: 'text' } } } },
  },
};
const FIELDS = payloadFieldsOf(PAYLOAD);
/** One of the payload's fields, by name. */
function fieldNamed(name: string): PayloadField {
  const found = FIELDS.find((field) => field.name === name);
  if (found === undefined) throw new Error(`no field ${name}`);
  return found;
}
const NOTIFY = { args: wireType(triggers.fns.notify.args), returns: wireType(triggers.fns.notify.returns) };
const lookups = { types: () => Promise.resolve({ types: [], missing: [] }), fn: () => Promise.resolve(undefined) };

const event = (payload: Record<string, unknown>): EventView => ({
  id: EventId.parse('evt_1'), seq: 1, name: QualifiedName.parse('tasks/task.state_changed'), system: SystemName.parse('tasks'), at: 1, title: 'Task t1 went to done',
  depth: 0, sensitivity: 'normal', payload: JsonObject.parse(payload), actor: ActorId.parse('act_ann'),
});
const DONE = { task: 'Write notes', to: 'done', board: 'Website relaunch', points: 5 };

/** A `when` from rules, run on a payload. */
async function holds(rules: FieldRule[], match: 'all' | 'any', payload: Record<string, unknown>): Promise<unknown> {
  const when = combine(rules.map((rule) => ruleExpr(rule, FIELDS)).filter((expr) => expr !== undefined), match);
  if (when === undefined) throw new Error('no when');
  const checked = await checkTriggerProgram(when, { returns: { name: 'bool' }, payload: PAYLOAD, label: 'when' }, lookups);
  expect(checked.problems).toEqual([]);
  return whenProgram(when, PAYLOAD).run({ event: event(payload) }, lookups);
}

describe('field rules', () => {
  it('offer the ops of each field\'s kind, and "has a value" for an optional one', () => {
    expect(opsFor(fieldNamed('to'))).toEqual(['is', 'is-not']);
    expect(opsFor(fieldNamed('points'))).toEqual(['is', 'is-not', 'above', 'below']);
    expect(opsFor(fieldNamed('note'))).toEqual(['is', 'is-not', 'contains', 'starts', 'set', 'missing']);
  });

  it('compile to a when the runtime checks and runs: all, any, an enum, a number, words', async () => {
    const rules: FieldRule[] = [{ field: 'to', op: 'is', value: 'done' }, { field: 'board', op: 'contains', value: 'Website' }, { field: 'points', op: 'above', value: '3' }];
    expect(await holds(rules, 'all', DONE)).toBe(true);
    expect(await holds(rules, 'all', { ...DONE, board: 'Office move' })).toBe(false);
    expect(await holds(rules, 'any', { ...DONE, to: 'open', board: 'Office move', points: 9 })).toBe(true);
    expect(await holds(rules, 'any', { ...DONE, to: 'open', board: 'Office move', points: 1 })).toBe(false);
  });

  it('read an optional field only once it has a value', async () => {
    expect(await holds([{ field: 'note', op: 'contains', value: 'ship' }], 'all', DONE)).toBe(false);
    expect(await holds([{ field: 'note', op: 'contains', value: 'ship' }], 'all', { ...DONE, note: 'shipped today' })).toBe(true);
    expect(await holds([{ field: 'note', op: 'missing', value: '' }], 'all', DONE)).toBe(true);
  });

  it('refuse a value that isn\'t the field\'s (a word for a number, an unknown enum value)', () => {
    expect(ruleExpr({ field: 'points', op: 'above', value: 'lots' }, FIELDS)).toBeUndefined();
    expect(ruleExpr({ field: 'to', op: 'is', value: 'finished' }, FIELDS)).toBeUndefined();
  });

  it('read back from the when they compiled to', () => {
    const rules: FieldRule[] = [{ field: 'to', op: 'is', value: 'done' }, { field: 'note', op: 'starts', value: 'ship' }, { field: 'points', op: 'below', value: '8' }];
    for (const match of ['all', 'any'] as const) {
      const when = combine(rules.map((rule) => ruleExpr(rule, FIELDS)).filter((expr) => expr !== undefined), match);
      expect(rulesOf(when, FIELDS)).toEqual({ rules, match });
    }
    expect(rulesOf({ kind: 'new', type: { name: 'bool' }, value: true }, FIELDS)).toBeUndefined();
  });

  it('on several events, rule only the fields all of them share', () => {
    const other: GinTypeDef = { name: 'obj', props: { task: { type: { name: 'text' } }, by: { type: { name: 'text' } } } };
    expect(sharedFields([PAYLOAD, other]).map((field) => field.name)).toEqual(['task']);
  });
});

describe('args with chips', () => {
  it('compile to an args program the runtime checks against the target and runs on the event', async () => {
    const built = argsExpr(NOTIFY.args, { title: 'Done: {{event.payload.task}}', body: '{{event.title}} on {{event.payload.board}}' });
    expect(built.problems).toEqual({});
    const checked = await checkTriggerProgram(built.expr, { returns: NOTIFY.args, payload: PAYLOAD, targetReturns: NOTIFY.returns, label: 'args' }, lookups);
    expect(checked.problems).toEqual([]);
    const result = await argsProgram(built.expr, PAYLOAD, NOTIFY).run({ event: event(DONE) }, lookups);
    expect(result).toEqual({ title: 'Done: Write notes', body: 'Task t1 went to done on Website relaunch' });
    expect(typedOf(built.expr)).toEqual({ title: 'Done: {{event.payload.task}}', body: '{{event.title}} on {{event.payload.board}}' });
  });

  it('read who caused it as text, empty when no one did', async () => {
    const built = argsExpr(NOTIFY.args, { title: 'By {{event.actor}}' });
    const result = await argsProgram(built.expr, PAYLOAD, NOTIFY).run({ event: event(DONE) }, lookups);
    expect(result).toEqual({ title: 'By act_ann' });
  });

  it('say which field doesn\'t read as its type', () => {
    const type: GinTypeDef = { name: 'obj', props: { count: { type: { name: 'num' } }, title: { type: { name: 'text' } } } };
    expect(argsExpr(type, { count: 'three', title: 'x' }).problems).toEqual({ count: 'count takes a number.' });
    expect(argsExpr(type, { count: '{{event.payload.points}} and more' }).problems['count']).toContain('one value');
  });
});

describe('the whole draft', () => {
  it('compiles to a definition the trigger payload reads, with what is still missing in words', () => {
    const draft = emptyDraft({ events: ['tasks/task.state_changed'], rules: [{ field: 'to', op: 'is', value: 'done' }], args: { title: '{{event.title}}' }, mode: 'debounce', waitSeconds: '30', perHour: '10' });
    const { definition, problems } = definitionOf(draft, { fields: FIELDS, argsType: NOTIFY.args });
    expect(problems).toEqual([]);
    const payload = TriggerPayload.parse(definition);
    expect(payload).toMatchObject({ on: { whenAsked: 'to is done' }, do: { fn: 'triggers/notify' }, window: { mode: 'debounce', ms: 30_000 }, limits: { perHour: 10 } });
    expect(definitionOf(emptyDraft(), { fields: [] }).problems).toEqual(['Pick at least one event.', 'Pick what it does.']);
    expect(definitionOf(emptyDraft({ events: ['a/b.c'], target: 'tasks/worker', preset: 'agent' }), { fields: [], argsType: { name: 'obj', props: {} } }).problems).toContain('An agent or a chat needs a spend cap per firing.');
  });

  it('reads a saved trigger back (Edit), keeping a when it didn\'t write as it is', () => {
    const draft = emptyDraft({ events: ['tasks/task.state_changed'], rules: [{ field: 'to', op: 'is', value: 'done' }], args: { title: '{{event.payload.task}}' }, notify: 'always' });
    const payload = TriggerPayload.parse(definitionOf(draft, { fields: FIELDS, argsType: NOTIFY.args }).definition);
    expect(draftOf(payload, FIELDS, 'done tasks')).toMatchObject({ name: 'done tasks', rules: draft.rules, args: draft.args, notify: 'always', preset: 'notify' });
    const odd = TriggerPayload.parse({ ...payload, on: { ...payload.on, when: { kind: 'new', type: { name: 'bool' }, value: true }, whenAsked: 'always' } });
    expect(draftOf(odd, FIELDS)).toMatchObject({ rules: [], whenAsked: 'always', rawWhen: { kind: 'new' } });
  });

  it('offers only the presets the admin allows', () => {
    expect(presets(['notify', 'task']).map((one) => one.preset)).toEqual(['notify', 'task']);
    expect(presets().find((one) => one.preset === 'program')).toMatchObject({ kind: 'code/program' });
  });
});
