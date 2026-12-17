/**
 * A system's hub events over the link, served to the fake hub: `ctx.emit` from the system and from a run (the run goes
 * with it, the payload checked as the hub checks it), `ctx.events.on` following the hub's switches, a quiet no-op on
 * a hub from before events (and a manifest without them), and `on` handlers hearing what the system listens to, an
 * event delivered twice handled once, a failing handler failing the batch so the hub sends it again.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { IDS, QualifiedName, SystemName, type HubEventsBatch } from '@fnloom/core';
import { event, kitEvents, type ListenEvent } from '../event.ts';
import { fn } from '../fn.ts';
import { g } from '../gin.ts';
import { system } from '../system.ts';
import { testHub, type TestSystem } from '../testing/hub.ts';

const Moved = g.obj({ task: g.field(g.text(), { docs: 'The task.' }), to: g.field(g.enum(['open', 'done']), { docs: 'The state after.' }) });
/** Another system's events, and a kit's, that chores listens to by ref: their handlers' payloads are typed. */
const tasks = system('tasks', { description: 'Tasks.' }).with({
  events: { 'task.done': event({ description: 'A task was done.', title: 'Done: {{name}}', payload: g.obj({ task: g.text(), name: g.text(), at: g.timestamp() }), audience: 'members', sample: { task: 't1', name: 'Dishes', at: new Date(0) } }) },
});
const mailKit = kitEvents({
  'mail.received': event({ description: 'Mail came.', title: 'Mail: {{subject}}', payload: g.obj({ subject: g.text() }), audience: 'members', sample: { subject: 'Hi' } }),
});
const chores = system('chores', { description: 'Chores.', grants: { hub: ['events'] } }).with({
  events: {
    'task.moved': event({ description: 'A task moved.', title: 'Task {{task}} is {{to}}', payload: Moved, audience: 'members', sample: { task: 't1', to: 'done' } }),
    'task.noted': event({ description: 'Off by default.', title: 'Noted', payload: g.obj({ task: g.text() }), audience: 'members', sample: { task: 't1' }, default: 'off' }),
  },
  listens: ['hub/run.settled', mailKit['mail.received'], tasks.events['task.done']],
  fns: {
    move: fn({
      description: 'Move a task.', args: g.obj({ task: g.text() }), returns: g.obj({ stored: g.bool(), why: g.optional(g.text()) }),
      examples: [{ args: { task: 't1' } }],
    }),
  },
});

type Kit = TestSystem<'chores', typeof chores['defs']>;
let kit: Kit | undefined;
afterEach(async () => { await kit?.stop(); kit = undefined; });

/** A served chores system, its lifecycle context kept, and what its handlers heard. */
async function serve(options: { events?: boolean; failing?: () => boolean } = {}) {
  const heard: ListenEvent[] = [];
  const batches: HubEventsBatch[] = [];
  const done: Array<{ task: string; name: string; at: Date } | undefined> = [];
  const kept: { ctx?: Parameters<NonNullable<NonNullable<Parameters<typeof chores.implement>[0]['lifecycle']>['started']>>[0] } = {};
  kit = await testHub(chores, chores.implement({
    fns: {
      move: {
        async run(args, ctx) {
          const outcome = await ctx.emit(chores.events['task.moved'], { task: args.task, to: 'done' });
          return ctx.done({ stored: outcome.stored, ...(outcome.why === undefined ? {} : { why: outcome.why }) });
        },
      },
    },
    on: {
      'hub/run.settled': (event) => {
        if (options.failing?.() === true) return Promise.reject(new Error('not now'));
        heard.push(event);
        return Promise.resolve();
      },
      '*/mail.received': (event) => { heard.push(event); return Promise.resolve(); },
      'tasks/task.done': (event) => { done.push(event.payload); return Promise.resolve(); },
    },
    // the hook engine's consumer: the whole batch, with what the hub says of each event
    consumers: { hooks: (batch) => { batches.push(batch); return Promise.resolve(); } },
    lifecycle: { started: (ctx) => { kept.ctx = ctx; return Promise.resolve(); } },
  }), { hub: { ...(options.events === undefined ? {} : { events: options.events }) } });
  return { kit, heard, done, batches, ctx: () => { if (kept.ctx === undefined) throw new Error('not started'); return kept.ctx; } };
}

describe('emitting', () => {
  it('emits from a run with its run, and from the system without one; the hub checks each payload', async () => {
    const { kit: served, ctx } = await serve();
    const result = await served.call('move', { task: 't9' });
    expect(result.result).toEqual({ stored: true });
    const [fromRun] = served.hub.emitted('chores/task.moved');
    expect(fromRun).toMatchObject({ name: 'task.moved', payload: { task: 't9', to: 'done' } });
    expect(fromRun?.run).toMatch(/^run_/);
    const fromSystem = await ctx().emit('task.moved', { task: 't2', to: 'open' }, { dedupe: 'k1', cause: IDS.event.parse('evt_before') });
    expect(fromSystem.stored).toBe(true);
    expect(fromSystem.id).toMatch(/^evt_/);
    expect(served.hub.emitted('chores/task.moved')[1]).toMatchObject({ payload: { task: 't2', to: 'open' }, dedupe: 'k1', cause: 'evt_before' });
    expect(served.hub.emitted('chores/task.moved')[1]?.run).toBeUndefined();
  });

  it('throws for a payload that doesn\'t fit or an event it doesn\'t declare: a bug, said at once', async () => {
    const { ctx } = await serve();
    // @ts-expect-error not one of the enum's values: a compile error too
    await expect(ctx().emit('task.moved', { task: 't2', to: 'later' })).rejects.toThrow();
    // @ts-expect-error not one of its events: a compile error too, checked at run time for JavaScript callers
    await expect(ctx().emit('task.gone', { task: 't2' })).rejects.toThrow(/doesn't declare the event/);
    // @ts-expect-error another system's event: also a compile error
    await expect(ctx().emit(tasks.events['task.done'], { task: 't1', name: 'Dishes', at: new Date(0) })).rejects.toThrow(/doesn't declare the event/);
  });

  it('follows the hub\'s switches: an event off is a quiet no-op, and `ctx.events.on` says so', async () => {
    const { kit: served, ctx } = await serve();
    expect(ctx().events.on(chores.events['task.moved'])).toBe(true);
    expect(ctx().events.on('task.noted')).toBe(false);
    await served.hub.setEventsOn({ 'task.moved': false, 'task.noted': true });
    expect(ctx().events.on('task.moved')).toBe(false);
    expect(ctx().events.on('task.noted')).toBe(true);
    expect(await ctx().emit('task.moved', { task: 't3', to: 'done' })).toEqual({ stored: false, why: 'off' });
    expect(served.hub.emits).toEqual([]);
  });

  it('stops sending emits the hub refuses for want of the events grant, logged once, until the hub says what is on', async () => {
    const { kit: served, ctx } = await serve();
    // a new contract adding the grant waits for review: the hub refuses each emit, and enough refusals pause the system
    served.hub.eventsGranted = false;
    expect(await ctx().emit('task.moved', { task: 't1', to: 'done' })).toEqual({ stored: false, why: 'not-granted' });
    expect((await served.call('move', { task: 't2' })).result).toEqual({ stored: false, why: 'not-granted' });
    expect(await ctx().emit('task.moved', { task: 't3', to: 'done' })).toEqual({ stored: false, why: 'not-granted' });
    expect(served.hub.refusedEmits).toBe(1);
    expect(ctx().events.on('task.moved')).toBe(false);
    expect(served.hub.logs.filter((line) => line.key === 'events.not-granted')).toHaveLength(1);
    // approved: the hub says which are on, and emits go again
    served.hub.eventsGranted = true;
    await served.hub.setEventsOn({});
    expect(ctx().events.on('task.moved')).toBe(true);
    expect(await ctx().emit('task.moved', { task: 't4', to: 'done' })).toMatchObject({ stored: true });
    expect(served.hub.refusedEmits).toBe(1);
  });

  it('is a quiet no-op on a hub from before events, which gets a manifest without them', async () => {
    const { kit: served, ctx } = await serve({ events: false });
    expect((await served.call('move', { task: 't1' })).result).toEqual({ stored: false, why: 'no-events' });
    expect(ctx().events.on('task.moved')).toBe(false);
    const manifest = served.hub.manifests.at(-1);
    expect(manifest?.emits).toBeUndefined();
    expect(manifest?.listens).toBeUndefined();
    expect(manifest?.grants?.hub).not.toContain('events');
    expect(served.hub.emits).toEqual([]);
  });
});

describe('listening', () => {
  it('hands each event to the handlers whose patterns match, families across systems too', async () => {
    const { kit: served, heard } = await serve();
    await served.hub.deliver([{ name: 'hub/run.settled', payload: { run: 'run_1' } }, { name: 'gmail/mail.received', family: 'mail.received' }, { name: 'tasks/task.done' }]);
    expect(heard.map((one) => one.name)).toEqual(['hub/run.settled', 'gmail/mail.received']);
  });

  it('reads a typed handler\'s payload with its event\'s type, and hands undefined for one that doesn\'t fit', async () => {
    const { kit: served, done } = await serve();
    await served.hub.deliver([
      { name: 'tasks/task.done', payload: { task: 't1', name: 'Dishes', at: '2026-12-12T10:00:00.000Z' } },
      { name: 'tasks/task.done', payload: { task: 't2' } },
      { name: 'tasks/task.done' },
    ]);
    expect(done).toEqual([{ task: 't1', name: 'Dishes', at: new Date('2026-12-12T10:00:00.000Z') }, undefined, undefined]);
  });

  it('skips an event it already handled (a re-delivery), by its id', async () => {
    const { kit: served, heard } = await serve();
    const [first] = await served.hub.deliver([{ name: 'hub/run.settled' }]);
    if (first === undefined) throw new Error('none delivered');
    await served.hub.deliver([first, { name: 'hub/run.settled' }]);
    expect(heard.map((one) => one.id)).toEqual([first.id, expect.stringMatching(/^evt_/)]);
    expect(heard).toHaveLength(2);
  });

  it('fails the batch when a handler throws, so the hub sends it again, and takes it then', async () => {
    let failing = true;
    const { kit: served, heard } = await serve({ failing: () => failing });
    const [sent] = await served.hub.deliver([{ name: 'hub/run.settled' }]).catch(() => []);
    expect(sent).toBeUndefined();
    expect(heard).toEqual([]);
    failing = false;
    await served.hub.deliver([{ name: 'hub/run.settled', id: IDS.event.parse('evt_again') }]);
    expect(heard.map((one) => one.id)).toEqual(['evt_again']);
  });
  it('hands a batch from another consumer the hub keeps for it (the hook engine\'s) to that consumer\'s handler, whole', async () => {
    const { kit: served, heard, batches } = await serve();
    const event = { id: IDS.event.parse('evt_t1'), seq: 1, name: QualifiedName.parse('tasks/task.done'), system: SystemName.parse('tasks'), at: 1, title: 'Done', depth: 0, sensitivity: 'normal' as const, payload: { task: 't1', name: 'Dishes', at: '1970-01-01T00:00:00.000Z' } };
    await served.hub.peer().call('hubEvents', { consumer: 'hooks', events: [event, event], hooks: [{ event: IDS.event.parse('evt_t1'), hooks: [QualifiedName.parse('hooks/a'), QualifiedName.parse('hooks/b')] }] });
    expect(batches).toEqual([expect.objectContaining({ consumer: 'hooks', events: [expect.objectContaining({ id: 'evt_t1' }), expect.objectContaining({ id: 'evt_t1' })], hooks: [{ event: 'evt_t1', hooks: ['hooks/a', 'hooks/b'] }] })]);
    expect(heard).toEqual([]);
  });
});
