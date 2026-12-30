import { describe, expect, it } from 'vitest';
import { Manifest } from '@fnloom/core';
import { EVENT_TEXT_MAX, event, eventText, kitEvents } from './event.ts';
import { g } from './gin.ts';
import { contractHash, manifestBody, manifestOf } from './manifest.ts';
import { system } from './system.ts';
import { syncEvents } from './sync/events.ts';

const Moved = g.obj({
  task: g.field(g.text(), { docs: 'The task record id.' }),
  name: g.field(g.text(), { docs: 'The task name.' }),
  to: g.field(g.enum(['open', 'done']), { docs: 'The state after.' }),
});
const moved = () => event({
  description: 'A task moved.', title: 'Task "{{name}}" is {{to}}', payload: Moved,
  audience: { record: { type: 'chores/Task', field: 'task' } }, sample: { task: 'rec_1', name: 'Write', to: 'done' },
});

describe('event()', () => {
  it('takes a declaration whose sample fits and whose fields exist', () => {
    expect(moved().title).toBe('Task "{{name}}" is {{to}}');
  });

  it('refuses a sample or an example that does not fit the payload', () => {
    // @ts-expect-error a sample outside the enum: a compile error too (the sample never widens the payload's type)
    expect(() => event({ description: 'x', title: 't', payload: Moved, audience: 'members', sample: { task: 'rec_1', name: 'W', to: 'later' } })).toThrow(/sample does not fit/);
    // @ts-expect-error an example outside the enum
    expect(() => event({ description: 'x', title: 't', payload: Moved, audience: 'members', sample: { task: 'a', name: 'b', to: 'open' }, examples: [{ payload: { task: 'a', name: 'b', to: 'nope' } }] })).toThrow(/example 1 does not fit/);
  });

  it('refuses a payload that is not an object, an unknown title field, and a secret field', () => {
    expect(() => event({ description: 'x', title: 't', payload: g.text(), audience: 'members', sample: 'a' })).toThrow(/must be an object type/);
    expect(() => event({ description: 'x', title: '{{nope}}', payload: Moved, audience: 'members', sample: { task: 'a', name: 'b', to: 'open' } })).toThrow(/title names nope/);
    expect(() => event({ description: 'x', title: 't', payload: g.obj({ apiKey: g.text() }), audience: 'members', sample: { apiKey: 'k' } })).toThrow(/carry a secret/);
  });
});

describe('a contract\'s events', () => {
  it('are refs ctx.emit takes, named by the system', () => {
    const chores = system('chores', { description: 'Chores.' }).with({ events: { 'task.moved': moved() }, listens: ['hub/run.settled'] }).with({ listens: ['*/mail.received'] });
    expect(chores.events['task.moved'].name).toBe('chores/task.moved');
    expect(chores.defs.listens).toEqual(['hub/run.settled', '*/mail.received']);
  });

  it('refuse a name that is not an event name, and a pattern that is not one', () => {
    expect(() => system('chores', { description: 'Chores.' }).with({ events: { 'Task.Moved': moved() } })).toThrow(/record events/);
    expect(() => system('chores', { description: 'Chores.' }).with({ listens: ['*/*'] })).toThrow(/would hear everything/);
  });

  it('keep a family to one payload type, across the whole contract', () => {
    const one = kitEvents({ 'thing.done': moved() });
    expect(one['thing.done'].family).toBe('thing.done');
    expect(() => system('chores', { description: 'Chores.' }).with({ events: { ...one } }).with({ events: { 'thing.other': { ...moved(), family: 'thing.done', payload: g.obj({ task: g.text(), name: g.text(), to: g.text() }) } } }))
      .toThrow(/keeps its family's name|different payload type/);
  });

  it('take the sync engine\'s shared set as it is: every sample fits, each its own family', () => {
    const synced = system('syncer', { description: 'Syncs.' }).with({ events: { ...syncEvents } });
    expect(Object.keys(synced.events)).toContain('sync.pass_completed');
    expect(syncEvents['sync.failed'].family).toBe('sync.failed');
  });
});

describe('the manifest', () => {
  it('carries emits and listens, and round-trips through the hub\'s schema', async () => {
    const chores = system('chores', { description: 'Chores.', grants: { hub: ['events'] } }).with({ events: { 'task.moved': moved() }, listens: ['hub/run.settled'] });
    const manifest = await manifestOf(chores, { version: '1.0.0' });
    expect(manifest.emits).toEqual([expect.objectContaining({ name: 'task.moved', title: 'Task "{{name}}" is {{to}}', sample: { task: 'rec_1', name: 'Write', to: 'done' } })]);
    expect(manifest.listens).toEqual(['hub/run.settled']);
    expect(Manifest.parse(JSON.parse(JSON.stringify(manifest)))).toEqual(manifest);
  });

  it('is unchanged for a contract without events: no new keys, the same hashes', async () => {
    const plain = system('plain', { description: 'Plain.' });
    const body = manifestBody(plain, { version: '1.0.0' });
    expect('emits' in body).toBe(false);
    expect('listens' in body).toBe(false);
    const manifest = await manifestOf(plain, { version: '1.0.0' });
    expect(await contractHash(manifest)).toBe(await contractHash({ ...manifest }));
  });
});

describe('eventText()', () => {
  it('keeps text that fits as it is, lines and all', () => {
    expect(eventText('line one\n\nline two')).toBe('line one\n\nline two');
    expect(eventText('x'.repeat(EVENT_TEXT_MAX))).toBe('x'.repeat(EVENT_TEXT_MAX));
  });

  it('cuts longer text to the most characters, its last one an ellipsis', () => {
    const cut = eventText('x'.repeat(EVENT_TEXT_MAX + 1));
    expect(cut).toHaveLength(EVENT_TEXT_MAX);
    expect(cut.endsWith('x…')).toBe(true);
    expect(eventText('abcdefgh', { max: 5 })).toBe('abcd…');
    expect(eventText('abc', { max: 0 })).toBe('…');
  });

  it('folds whitespace into single spaces first when asked for one line', () => {
    expect(eventText('  it\n broke\t\there  ', { oneLine: true })).toBe('it broke here');
    expect(eventText('a  b  c  d', { max: 5, oneLine: true })).toBe('a b …');
  });
});
