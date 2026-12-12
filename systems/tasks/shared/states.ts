/**
 * Task states and the moves between them (the decided eight; a task type may narrow them). "Blocked" is not a state:
 * it is worked out from open blockers (`graph.ts`), so it never goes stale.
 */

/** Every state a task can be in, in the order lists show them. */
export const TASK_STATES = ['draft', 'open', 'active', 'waiting', 'review', 'failed', 'done', 'cancelled'] as const;
export type TaskState = (typeof TASK_STATES)[number];

/** What each state means, in plain words: the fns' docs and the guide say the same. */
export const STATE_WORDS: Readonly<Record<TaskState, string>> = {
  draft: 'being written; not in any list by default',
  open: 'to do; ready when nothing open blocks it',
  active: 'someone or something is working on it (claimed)',
  waiting: 'paused on something outside (a reply, a date)',
  review: 'done by its doer, waiting for someone to accept it',
  failed: 'an attempt failed; it needs a person',
  done: 'finished',
  cancelled: 'won\'t be done',
};

/** Where each state may go next. */
export const TRANSITIONS: Readonly<Record<TaskState, readonly TaskState[]>> = {
  draft: ['open', 'cancelled'],
  open: ['active', 'waiting', 'done', 'cancelled'],
  active: ['waiting', 'review', 'done', 'failed', 'open', 'cancelled'],
  waiting: ['active', 'open', 'cancelled'],
  review: ['done', 'active', 'cancelled'],
  failed: ['open', 'active', 'cancelled'],
  done: ['open'],
  cancelled: ['open'],
};

/** States a task is finished in: a blocker in one of them no longer blocks (a cancelled blocker unblocks, decided). */
export const CLOSED_STATES: readonly TaskState[] = ['done', 'cancelled'];

/** Whether a task in this state is finished (done or cancelled). */
export function isClosed(state: TaskState): boolean {
  return CLOSED_STATES.includes(state);
}

/** Whether a task in this state still has work to do (every state but done and cancelled). */
export function isOpenState(state: TaskState): boolean {
  return !isClosed(state);
}

/**
 * Whether `from` may move to `to`, within the states a type allows (all when it names none). Staying put is not a
 * move. A type's narrower list always keeps `open`, `done` and `cancelled` reachable, so no task is stuck.
 */
export function canMove(from: TaskState, to: TaskState, allowed?: readonly TaskState[]): boolean {
  if (from === to) { return false; }
  if (!TRANSITIONS[from].includes(to)) { return false; }
  if (allowed === undefined || allowed.length === 0) { return true; }
  return allowed.includes(to) || ['open', 'done', 'cancelled'].includes(to);
}

/** Why a move is refused, in words a model can act on: the states it may go to instead. */
export function moveProblem(from: TaskState, to: TaskState, allowed?: readonly TaskState[]): string | undefined {
  if (canMove(from, to, allowed)) { return undefined; }
  if (from === to) { return `It is already ${to}.`; }
  const next = TRANSITIONS[from].filter((state) => canMove(from, state, allowed));
  return `A task that is ${from} can't become ${to}; it can become ${next.join(', ')}.`;
}

/** The priorities, most urgent first, and the weight the urgency sort gives each. */
export const PRIORITIES = ['urgent', 'high', 'normal', 'low', 'none'] as const;
export type Priority = (typeof PRIORITIES)[number];
export const PRIORITY_WEIGHT: Readonly<Record<Priority, number>> = { urgent: 6, high: 3.9, normal: 1.8, low: 0, none: 0 };

/**
 * The date that puts a task on a calendar (decided): its scheduled time, else its due date; none for a task with
 * neither. For the hub calendar's entries from other systems.
 */
export function calendarDate(task: { readonly scheduled?: Date | undefined; readonly due?: Date | undefined; readonly dueAllDay?: boolean | undefined }): { at: Date; allDay: boolean; by: 'scheduled' | 'due' } | undefined {
  if (task.scheduled !== undefined) { return { at: task.scheduled, allDay: false, by: 'scheduled' }; }
  if (task.due !== undefined) { return { at: task.due, allDay: task.dueAllDay === true, by: 'due' }; }
  return undefined;
}
