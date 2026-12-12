/**
 * A system's hub events over the link, served to the fake hub: `ctx.emit` from the system and from a run (the run goes
 * with it, the payload checked as the hub checks it), `ctx.events.on` following the hub's switches, a quiet no-op on
 * a hub from before events (and a manifest without them), and `on` handlers hearing what the system listens to, an
 * event delivered twice handled once, a failing handler failing the batch so the hub sends it again.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { IDS, type EventView } from '@fnloom/core';
import { event } from '../event.ts';
import { fn } from '../fn.ts';
import { g } from '../gin.ts';
import { system } from '../system.ts';
import { testHub, type TestSystem } from '../testing/hub.ts';

const Moved = g.obj({ task: g.field(g.text(), { docs: 'The task.' }), to: g.field(g.enum(['open', 'done']), { docs: 'The state after.' }) });
const chores = system('chores', { description: 'Chores.', grants: { hub: ['events'] } }).with({
  events: {
    'task.moved': event({ description: 'A task moved.', title: 'Task {{task}} is {{to}}', payload: Moved, audience: 'members', sample: { task: 't1', to: 'done' } }),
    'task.noted': event({ description: 'Off by default.', title: 'Noted', payload: g.obj({ task: g.text() }), audience: 'members', sample: { task: 't1' }, default: 'off' }),
  },
  listens: ['hub/run.settled', '*/mail.received'],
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
  const heard: EventView[] = [];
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
    },
    lifecycle: { started: (ctx) => { kept.ctx = ctx; return Promise.resolve(); } },
  }), { hub: { ...(options.events === undefined ? {} : { events: options.events }) } });
  return { kit, heard, ctx: () => { if (kept.ctx === undefined) throw new Error('not started'); return kept.ctx; } };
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
    await expect(ctx().emit('task.moved', { task: 't2', to: 'later' })).rejects.toThrow();
    await expect(ctx().emit('task.gone', { task: 't2' })).rejects.toThrow(/doesn't declare the event/);
  });

  it('follows the hub\'s switches: an event off is a quiet no-op, and `ctx.events.on` says so', async () => {
    const { kit: served, ctx } = await serve();
    expect(ctx().events.on(chores.events['task.moved'])).toBe(true);
    expect(ctx().events.on('task.noted')).toBe(false);
    await served.hub.setEventsOn({ 'task.moved': false, 'task.noted': true });
    expect(ctx().events.on('task.moved')).toBe(false);
    expect(ctx().events.on('chores/task.noted')).toBe(true);
    expect(await ctx().emit('task.moved', { task: 't3', to: 'done' })).toEqual({ stored: false, why: 'off' });
    expect(served.hub.emits).toEqual([]);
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
});
