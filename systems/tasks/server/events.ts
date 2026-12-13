/**
 * Telling the hub what happened to tasks (`shared/events.ts` declares each): the payloads built from a task's record,
 * and the emits themselves, which never stop the change they tell of (an event that is off, or a hub without events,
 * is a quiet no-op; a refusal is dropped here).
 *
 * Where each is emitted:
 * - a state change and its convenience event (done, failed, cancelled, review): `Session.moved` for the fns and
 *   executors, `exec/changes.ts` for edits made outside the fns, the dispatcher for a claim that ran out;
 * - a new assignee or executor: `Session.saveTask`, and `exec/changes.ts`;
 * - unblocked, ready and the critical path: worked out from the graph (`TaskStore.writeGraph` keeps what flipped), told
 *   by the dispatcher's pass;
 * - due soon, overdue and scheduled time: the dispatcher's scan (`scanDates`), at most once a minute, once per task and
 *   date (kept in the store, and `dedupe` at the hub);
 * - claims, links, comments, attachments, executor runs, levels, repeats and boards: where the fns and the loop do them.
 */
import type { EmitOptions, EventEmits, EventPayloadOf, OwnEvents } from '@fnloom/sdk';
import { tasks, type TasksContract } from '../shared/index.ts';
import { PRIORITIES, TASK_STATES, type Priority, type TaskState } from '../shared/states.ts';
import type { Assignee, BoardValue, TaskValue } from '../shared/types.ts';
import { assigneeKey } from './records.ts';
import { assigneeOf } from './service.ts';
import type { IndexRow, TaskStore } from './store.ts';

/** The refs of the tasks system's own events. */
export type TasksEvents = OwnEvents<TasksContract['defs']>;
/** What emits them: every context the tasks system is given. */
export type TaskEmitter = EventEmits<TasksEvents>;

const ev = tasks.events;
const DAY = 86_400_000;
const MINUTE = 60_000;
/** A task's "due soon" window when its board doesn't set one. */
export const DUE_SOON_DEFAULT = DAY;
/** Overdue tasks the scan first sees later than this after their due date are left alone (an import, a first start). */
export const OVERDUE_LOOKBACK = 7 * DAY;
/** A scheduled time the scan first sees later than this after it is left alone. */
export const SCHEDULED_LOOKBACK = DAY;
/** How often the date scan runs, at most. */
export const SCAN_EVERY = MINUTE;
/** How long the store remembers that a date's event was told (longer than any lookback). */
const MARK_KEEP = 30 * DAY;

/** Emit one event; a refusal or a hub that can't take it never stops the change it tells of. */
export async function emit<R extends TasksEvents>(ctx: TaskEmitter, event: R, payload: EventPayloadOf<R>, options?: EmitOptions): Promise<void> {
  try {
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the payload is R's own (EventPayloadOf<R>), as emit takes it for R
    await ctx.emit(event, payload as never, options);
  } catch {
    // the hub's log is for telling: the change itself already happened
  }
}

/** A text cut to `max` characters, or undefined. */
export function clip(text: string | undefined, max = 500): string | undefined {
  return text === undefined ? undefined : text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** A state name as the events take it, or undefined for one the system doesn't know. */
export function stateOf(state: string | undefined | null): TaskState | undefined {
  return TASK_STATES.find((one) => one === state);
}

/** An optional field, present only when it has a value. */
function opt<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- one optional key
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

/** What a state change tells: who and why, and the executor run behind it. */
export interface MoveFacts {
  readonly task: string;
  readonly value: TaskValue;
  readonly from: string | undefined;
  readonly to: string;
  readonly by?: string | undefined;
  readonly note?: string | undefined;
  readonly execRun?: string | undefined;
}

/** A state change, and the event for the state it reached (done, failed, cancelled, review). */
export async function stateChanged(ctx: TaskEmitter, facts: MoveFacts): Promise<void> {
  const { task, value } = facts;
  const to = stateOf(facts.to);
  if (to === undefined || facts.from === facts.to) { return; }
  const base = { task, name: value.name, board: value.board, ...opt('assignee', value.assignee), ...opt('by', facts.by) };
  const note = clip(facts.note);
  await emit(ctx, ev['task.state_changed'], {
    ...base, ...opt('from', stateOf(facts.from)), to, ...opt('subStatus', value.subStatus), ...opt('note', note),
  });
  switch (to) {
    case 'done':
      await emit(ctx, ev['task.done'], {
        ...base, ...opt('result', clip(value.result)), ...opt('resultRef', value.resultRef), ...opt('actualTime', value.actual?.time), ...opt('spent', value.spent),
      });
      break;
    case 'failed':
      await emit(ctx, ev['task.failed'], { ...base, ...opt('reason', clip(value.reason ?? facts.note)), ...opt('execRun', facts.execRun) });
      break;
    case 'cancelled':
      await emit(ctx, ev['task.cancelled'], { ...base, ...opt('reason', clip(value.reason ?? facts.note)), ...opt('duplicateOf', value.duplicateOf) });
      break;
    case 'review':
      await emit(ctx, ev['task.review_needed'], { ...base, ...opt('note', note) });
      break;
    case 'draft': case 'open': case 'active': case 'waiting':
      break;
  }
}

/** A task's assignee or executor changed (or a new task has one). */
export async function assigned(ctx: TaskEmitter, input: { task: string; value: TaskValue; from: Assignee | undefined; executorFrom: string | undefined; by?: string | undefined }): Promise<void> {
  const { value } = input;
  if (assigneeKey(input.from) === assigneeKey(value.assignee) && (input.executorFrom ?? undefined) === (value.executor ?? undefined)) { return; }
  await emit(ctx, ev['task.assigned'], {
    task: input.task, name: value.name, board: value.board,
    ...opt('from', input.from), ...opt('to', value.assignee), ...opt('executorFrom', input.executorFrom), ...opt('executorTo', value.executor), ...opt('by', input.by),
  });
}

/** A claim that ran out: the task went back to open. */
export async function claimLapsed(ctx: TaskEmitter, row: IndexRow, value: TaskValue): Promise<void> {
  const holder = row.lease_holder ?? 'someone';
  await stateChanged(ctx, { task: row.id, value, from: 'active', to: 'open', by: 'tasks', note: `The claim by ${holder} ran out.` });
  await emit(ctx, ev['task.claim_lapsed'], { task: row.id, name: value.name, board: value.board, holder });
}

/** A board's pause and people, before and after a save. */
export async function boardChanged(ctx: TaskEmitter, board: string, before: BoardValue | undefined, after: BoardValue, by: string | undefined): Promise<void> {
  const base = { board, name: after.name, ...opt('by', by) };
  if (before !== undefined && (before.paused === true) !== (after.paused === true)) {
    await emit(ctx, after.paused === true ? ev['board.paused'] : ev['board.resumed'], base);
  }
  const had = new Map((before?.members ?? []).map((member) => [member.actor, member.role]));
  const now = new Map(after.members.map((member) => [member.actor, member.role]));
  for (const [member, role] of now) {
    if (had.get(member) !== role) { await emit(ctx, ev['board.member_added'], { ...base, member, role }); }
  }
  for (const member of had.keys()) {
    if (!now.has(member)) { await emit(ctx, ev['board.member_removed'], { ...base, member }); }
  }
}

/**
 * Tell what the graph's last workings-out flipped (`TaskStore.takeFlips`): tasks that became ready or unblocked, and
 * boards whose critical path changed. Read from the index alone.
 */
export async function graphFlips(ctx: TaskEmitter, store: TaskStore): Promise<void> {
  const flips = store.takeFlips();
  if (flips.length === 0) { return; }
  const ids = [...new Set(flips.flatMap((flip) => (flip.kind === 'critical' ? [] : [flip.task])))];
  const rows = new Map((await store.rows(ids)).map((row) => [row.id, row]));
  for (const flip of flips) {
    if (flip.kind === 'critical') {
      if (!ctx.events.on(ev['critical_path.changed'])) { continue; }
      await emit(ctx, ev['critical_path.changed'], { board: flip.board, tasks: flip.tasks, count: flip.tasks.length, ...opt('finish', flip.finish === undefined ? undefined : new Date(flip.finish)) });
      continue;
    }
    const row = rows.get(flip.task);
    if (row === undefined) { continue; }
    const base = { task: row.id, name: row.name, board: row.board, ...opt('assignee', assigneeOf(row.assignee)) };
    if (flip.kind === 'unblocked') {
      if (row.ready) { continue; }
      await emit(ctx, ev['task.unblocked'], { ...base, ...opt('blocker', await lastBlocker(store, row.id)) });
      continue;
    }
    if (!row.ready) { continue; }
    if (flip.wasBlocked) { await emit(ctx, ev['task.unblocked'], { ...base, ...opt('blocker', await lastBlocker(store, row.id)) }); }
    await emit(ctx, ev['task.ready'], {
      ...base, ...opt('level', row.level ?? undefined), ...opt('executor', row.executor ?? undefined), ...opt('priority', priorityOf(row.priority)),
    });
  }
}

/** A priority as the events take it. */
function priorityOf(priority: string): Priority | undefined {
  return PRIORITIES.find((one) => one === priority);
}

/** The blocker of a task that closed last (its own, or its parent's), when one did. */
async function lastBlocker(store: TaskStore, task: string): Promise<string | undefined> {
  const into = (await store.relationsTouching([task], ['blocks'])).filter((relation) => relation.to === task).map((relation) => relation.from);
  if (into.length === 0) { return undefined; }
  const rows = await store.rows(into);
  return rows.filter((row) => row.done_at !== null).sort((a, b) => (b.done_at ?? 0) - (a.done_at ?? 0))[0]?.id;
}

/**
 * The date scan: tasks not done or cancelled whose due date comes within their board's "due soon" window, has passed
 * (within a week), or whose scheduled time arrived (within a day). Each is told once per task and date: the store
 * remembers what it told (`TaskStore.markOnce`), and the hub drops a repeat of the same key within a day (`dedupe`).
 */
export async function scanDates(ctx: TaskEmitter, store: TaskStore, now: number): Promise<{ told: number }> {
  const soonOn = ctx.events.on(ev['task.due_soon']);
  const overdueOn = ctx.events.on(ev['task.overdue']);
  const scheduledOn = ctx.events.on(ev['task.scheduled_time']);
  if (!soonOn && !overdueOn && !scheduledOn) { return { told: 0 }; }
  const windows = new Map<string, number>();
  const windowOf = async (board: string): Promise<number> => {
    let window = windows.get(board);
    if (window === undefined) {
      window = await store.dueSoonOf(board) ?? DUE_SOON_DEFAULT;
      windows.set(board, window);
    }
    return window;
  };
  const longest = Math.max(DUE_SOON_DEFAULT, ...await store.dueSoonWindows());
  let told = 0;
  const tell = async (key: string, send: () => Promise<void>): Promise<void> => {
    if (!await store.markOnce(`ev:${key}`, now + MARK_KEEP, now)) { return; }
    await send();
    told += 1;
  };
  for (const row of await store.datesBetween('due', now - OVERDUE_LOOKBACK, now + longest)) {
    if (row.due === null) { continue; }
    const state = stateOf(row.state);
    if (state === undefined) { continue; }
    const value = { task: row.id, name: row.name, board: row.board, due: new Date(row.due), state, ...opt('assignee', assigneeOf(row.assignee)) };
    if (row.due <= now) {
      if (overdueOn) { await tell(`overdue:${row.id}:${String(row.due)}`, () => emit(ctx, ev['task.overdue'], value, { dedupe: `${row.id}:${String(row.due)}` })); }
    } else if (soonOn && row.due - now <= await windowOf(row.board)) {
      await tell(`soon:${row.id}:${String(row.due)}`, () => emit(ctx, ev['task.due_soon'], value, { dedupe: `${row.id}:${String(row.due)}` }));
    }
  }
  if (scheduledOn) {
    for (const row of await store.datesBetween('scheduled', now - SCHEDULED_LOOKBACK, now)) {
      const state = stateOf(row.state);
      if (row.scheduled === null || state === undefined) { continue; }
      await tell(`scheduled:${row.id}:${String(row.scheduled)}`, () => emit(ctx, ev['task.scheduled_time'], {
        task: row.id, name: row.name, board: row.board, scheduled: new Date(row.scheduled ?? now), state, ...opt('assignee', assigneeOf(row.assignee)), ...opt('executor', row.executor ?? undefined),
      }, { dedupe: `${row.id}:${String(row.scheduled)}` }));
    }
  }
  return { told };
}
