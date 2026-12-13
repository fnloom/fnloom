/**
 * Emitting and listening are typed by the contract, so a system's mistakes are compile errors: each
 * `@ts-expect-error` below is a mistake the type check (`vue-tsc -b`) must refuse, and each `expectType` a type a
 * handler or `emit` must have. The bodies are never run; the run-time checks behind them are in `server/events.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { IDS } from '@fnloom/core';
import type { SystemCtx } from './ctx.ts';
import { event, kitEvents, payloadOf, type EmitPayload, type ListenEvent } from './event.ts';
import { g } from './gin.ts';
import { system, type OwnOf, type SystemImpl } from './system.ts';
import { expectType, type Equal } from './util.ts';

const Moved = g.obj({
  task: g.field(g.text(), { docs: 'The task.' }),
  to: g.field(g.enum(['open', 'done']), { docs: 'The state after.' }),
  note: g.field(g.optional(g.text()), { docs: 'Why.' }),
});
const Mail = g.obj({ account: g.text(), subject: g.text() });
const mailKit = kitEvents({
  'mail.received': event({ description: 'Mail came.', title: 'Mail: {{subject}}', payload: Mail, audience: 'members', sample: { account: 'a', subject: 'Hi' } }),
});

const tasks = system('tasks', { description: 'Tasks.' }).with({
  events: {
    'task.done': event({ description: 'A task was done.', title: 'Done: {{name}}', payload: g.obj({ task: g.text(), name: g.text() }), audience: 'members', sample: { task: 't1', name: 'Dishes' } }),
    'task.added': event({ description: 'A task was added.', title: 'Added: {{task}}', payload: g.obj({ task: g.text() }), audience: 'members', sample: { task: 't1' } }),
  },
});

const chores = system('chores', { description: 'Chores.', grants: { hub: ['events'] } }).with({
  events: {
    'chore.moved': event({ description: 'A chore moved.', title: 'Chore {{task}} is {{to}}', payload: Moved, audience: 'members', sample: { task: 't1', to: 'done' } }),
    ...mailKit,
  },
  listens: ['hub/run.settled', 'tasks/*', `chores/chore.moved`, '*/mail.received', tasks.events['task.done']],
});

type Defs = typeof chores['defs'];
type Ctx = SystemCtx<unknown, OwnOf<Defs>>;
type On = NonNullable<SystemImpl<Defs>['on']>;
type Heard<K extends keyof On> = Parameters<NonNullable<On[K]>>[0];

/** What `emit` must and must not take, as a system's code would write it. Never run. */
async function emits(ctx: Ctx, anyName: string): Promise<void> {
  const moved = chores.events['chore.moved'];
  await ctx.emit(moved, { task: 't1', to: 'done' });
  await ctx.emit('chore.moved', { task: 't1', to: 'open', note: 'why' }, { cause: IDS.event.parse('evt_1'), subjectKey: 't1', dedupe: 'k' });
  await ctx.emit('mail.received', { account: 'a', subject: 'Hi' });
  await ctx.emit(chores.events['mail.received'], { account: 'a', subject: 'Hi' });

  // @ts-expect-error a field of the wrong type
  await ctx.emit(moved, { task: 1, to: 'done' });
  // @ts-expect-error a value outside the enum: closed value sets are literal unions
  await ctx.emit('chore.moved', { task: 't1', to: 'later' });
  // @ts-expect-error a required field missing
  await ctx.emit(moved, { to: 'done' });
  // @ts-expect-error a field the payload doesn't have
  await ctx.emit('chore.moved', { task: 't1', to: 'done', extra: true });
  const state: string = 'done';
  // @ts-expect-error the payload can't widen the event's type (it is pinned by the ref, not inferred from both)
  await ctx.emit(moved, { task: 't1', to: state });
  // @ts-expect-error another system's event
  await ctx.emit(tasks.events['task.done'], { task: 't1', name: 'Dishes' });
  // @ts-expect-error a name the contract doesn't declare
  await ctx.emit('chore.gone', { task: 't1' });
  // @ts-expect-error a qualified name: the local name or the ref
  await ctx.emit('chores/chore.moved', { task: 't1', to: 'done' });
  // @ts-expect-error any string at all
  await ctx.emit(anyName, { task: 't1', to: 'done' });
  // @ts-expect-error the subject key is text
  await ctx.emit(moved, { task: 't1', to: 'done' }, { subjectKey: 1 });
  // @ts-expect-error the dedupe key is text
  await ctx.emit(moved, { task: 't1', to: 'done' }, { dedupe: true });
  // @ts-expect-error an option emit doesn't have
  await ctx.emit(moved, { task: 't1', to: 'done' }, { run: 'run_1' });

  ctx.events.on(moved);
  ctx.events.on('mail.received');
  // @ts-expect-error a switch of an undeclared event
  ctx.events.on('chore.gone');
  // @ts-expect-error a switch of another system's event
  ctx.events.on(tasks.events['task.done']);
}

/** A context typed without a contract takes any event's ref, its payload typed by it, and no names. Never run. */
async function plainEmits(ctx: SystemCtx): Promise<void> {
  await ctx.emit(tasks.events['task.done'], { task: 't1', name: 'Dishes' });
  // @ts-expect-error the payload of the ref given
  await ctx.emit(tasks.events['task.done'], { task: 't1' });
  // @ts-expect-error no names without a contract
  await ctx.emit('task.done', { task: 't1', name: 'Dishes' });
}

describe('event types', () => {
  it('types emit by the contract: its own events only, each payload exactly', () => {
    expectType<Equal<EmitPayload<OwnOf<Defs>['events'], 'chore.moved'>, { task: string; to: 'open' | 'done'; note?: string | undefined }>>(true);
    expectType<Equal<EmitPayload<OwnOf<Defs>['events'], 'mail.received'>, { account: string; subject: string }>>(true);
    expect(typeof emits).toBe('function');
    expect(typeof plainEmits).toBe('function');
  });

  it('types on handlers by what each pattern names', () => {
    // a ref: that event's payload
    expectType<Equal<Heard<'tasks/task.done'>, ListenEvent<{ task: string; name: string }>>>(true);
    // the contract's own event by name, and its own kit family
    expectType<Equal<Heard<'chores/chore.moved'>, ListenEvent<{ task: string; to: 'open' | 'done'; note?: string | undefined }>>>(true);
    expectType<Equal<Heard<'*/mail.received'>, ListenEvent<{ account: string; subject: string }>>>(true);
    // a wildcard over events of different types, or another system's by name: unknown, read with payloadOf
    expectType<Equal<Heard<'tasks/*'>, ListenEvent>>(true);
    expectType<Equal<Heard<'hub/run.settled'>, ListenEvent>>(true);
    expectType<Equal<keyof On, 'hub/run.settled' | 'tasks/*' | 'chores/chore.moved' | '*/mail.received' | 'tasks/task.done'>>(true);

    const impl: SystemImpl<Defs> = {
      on: {
        'tasks/task.done': (_heard) => { expectType<Equal<typeof _heard.payload, { task: string; name: string } | undefined>>(true); return Promise.resolve(); },
        'tasks/*': (heard) => {
          expectType<Equal<typeof heard.payload, unknown>>(true);
          if (heard.name === tasks.events['task.added'].name) {
            const added = payloadOf(tasks.events['task.added'], heard);
            expectType<Equal<typeof added, { task: string }>>(true);
            expect(added.task).toBeTypeOf('string');
          }
          return Promise.resolve();
        },
        // @ts-expect-error a pattern the contract doesn't listen to
        'tasks/task.removed': () => Promise.resolve(),
      },
    };
    expect(Object.keys(impl.on ?? {})).toContain('tasks/task.done');

    const kit = { on: { 'tasks/task.done': (heard: ListenEvent<{ task: number }>): Promise<void> => { expect(heard.payload?.task).toBeTypeOf('number'); return Promise.resolve(); } } };
    // @ts-expect-error a handler for a payload of another type
    const wrong: SystemImpl<Defs> = { on: { 'tasks/task.done': kit.on['tasks/task.done'] } };
    expect(wrong).toBeDefined();
  });
});
