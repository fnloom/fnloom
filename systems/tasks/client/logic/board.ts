/**
 * The board view's maths: tasks in columns by state, in optional swimlanes by assignee or category, with each
 * column's count (its work in progress); and what a drag from one column to another does, following the allowed
 * moves (`canMove`, narrowed by the task's type): the fn it runs and whether it asks for a reason first.
 */
import { canMove, TRANSITIONS, type Assignee, type TaskState } from '../../shared/index.ts';
import { assigneeLabel, STATE_LABELS } from './format.ts';

/** The columns a board shows unless the filters pick states: the work, then done. */
export const BOARD_COLUMNS: readonly TaskState[] = ['open', 'active', 'waiting', 'review', 'failed', 'done'];

/** How rows of the board are split. */
export const LANE_KINDS = ['none', 'assignee', 'category'] as const;
export type LaneKind = (typeof LANE_KINDS)[number];
export const LANE_LABELS: Readonly<Record<LaneKind, string>> = { none: 'No lanes', assignee: 'By assignee', category: 'By category' };

/** What the board reads of a task. */
export interface BoardTask {
  readonly id: string;
  readonly name: string;
  readonly state: TaskState;
  readonly categories: readonly string[];
  readonly assignee?: Pick<Assignee, 'kind' | 'id' | 'name'> | undefined;
  readonly urgency?: number | undefined;
}

/** One swimlane: its key and label, and its tasks by column. */
export interface BoardLane<T extends BoardTask> {
  readonly key: string;
  readonly label: string;
  readonly cells: ReadonlyMap<TaskState, readonly T[]>;
  readonly count: number;
}

/** The board: its columns, lanes and each column's count. */
export interface BoardLayout<T extends BoardTask> {
  readonly columns: readonly TaskState[];
  readonly lanes: readonly BoardLane<T>[];
  readonly counts: ReadonlyMap<TaskState, number>;
}

/** The columns for the states the filters chose (in the board's order), else the usual ones. */
export function columnsFor(states: readonly TaskState[]): TaskState[] {
  if (states.length === 0) { return [...BOARD_COLUMNS]; }
  const order: readonly TaskState[] = ['draft', ...BOARD_COLUMNS, 'cancelled'];
  return order.filter((state) => states.includes(state));
}

/** Lay tasks out: the lane each goes in (a task with several categories goes in its first), then its column. */
export function boardOf<T extends BoardTask>(tasks: readonly T[], columns: readonly TaskState[], lanes: LaneKind, names: { category?(key: string): string | undefined; me?: string } = {}): BoardLayout<T> {
  const laneOf = (task: T): { key: string; label: string } => {
    if (lanes === 'assignee') {
      return task.assignee === undefined ? { key: '~none', label: 'Nobody' } : { key: `${task.assignee.kind}:${task.assignee.id}`, label: assigneeLabel(task.assignee, names.me) };
    }
    if (lanes === 'category') {
      const first = task.categories[0];
      return first === undefined ? { key: '~none', label: 'No category' } : { key: first, label: names.category?.(first) ?? first };
    }
    return { key: 'all', label: 'All tasks' };
  };
  const byLane = new Map<string, { label: string; tasks: T[] }>();
  for (const task of tasks) {
    if (!columns.includes(task.state)) { continue; }
    const lane = laneOf(task);
    const had = byLane.get(lane.key) ?? { label: lane.label, tasks: [] };
    had.tasks.push(task);
    byLane.set(lane.key, had);
  }
  const order = [...byLane.entries()].sort((a, b) => (a[0].startsWith('~') ? 1 : 0) - (b[0].startsWith('~') ? 1 : 0) || a[1].label.localeCompare(b[1].label));
  const counts = new Map<TaskState, number>(columns.map((column) => [column, 0]));
  const laid = order.map(([key, lane]) => {
    const cells = new Map<TaskState, T[]>(columns.map((column) => [column, []]));
    for (const task of lane.tasks) { cells.get(task.state)?.push(task); counts.set(task.state, (counts.get(task.state) ?? 0) + 1); }
    for (const cell of cells.values()) { cell.sort((a, b) => (b.urgency ?? 0) - (a.urgency ?? 0) || a.name.localeCompare(b.name)); }
    return { key, label: lane.label, cells, count: lane.tasks.length };
  });
  return { columns, lanes: laid.length === 0 ? [{ key: 'all', label: 'All tasks', cells: new Map(columns.map((c) => [c, []])), count: 0 }] : laid, counts };
}

/** The fn a move runs, its args beyond the task, and whether it asks for a reason (failed needs one). */
export type Move =
  | { readonly fn: string; readonly args: Readonly<Record<string, string>>; readonly ask?: 'reason' | 'note' }
  | { readonly problem: string };

/**
 * What moving a task from one state to another does: start or claim it, send it on with `set_state`, finish it with
 * `complete` (or accept it from review), cancel it, or say it failed (which asks why). A move the transitions don't
 * allow (or the task's type narrows away) says which states it can go to instead.
 */
export function moveFor(from: TaskState, to: TaskState, allowed?: readonly TaskState[]): Move {
  if (from === to) { return { problem: `It is already ${STATE_LABELS[to].toLowerCase()}.` }; }
  if (!canMove(from, to, allowed)) {
    const next = TRANSITIONS[from].filter((state) => canMove(from, state, allowed)).map((state) => STATE_LABELS[state].toLowerCase());
    return { problem: `A task that is ${STATE_LABELS[from].toLowerCase()} can't move to ${STATE_LABELS[to].toLowerCase()}; it can move to ${next.join(', ')}.` };
  }
  switch (to) {
    case 'active': return from === 'open' || from === 'failed' ? { fn: 'tasks/start', args: {} } : { fn: 'tasks/set_state', args: { state: 'active' } };
    case 'done': return from === 'review' ? { fn: 'tasks/set_state', args: { state: 'done' } } : { fn: 'tasks/complete', args: {} };
    case 'cancelled': return { fn: 'tasks/cancel', args: {}, ask: 'note' };
    case 'failed': return { fn: 'tasks/fail', args: {}, ask: 'reason' };
    case 'open': case 'waiting': case 'review': return { fn: 'tasks/set_state', args: { state: to } };
    case 'draft': return { problem: `A task can't be moved back to ${STATE_LABELS[to].toLowerCase()}.` };
  }
}

/** The states a task may move to from its state (for a menu), within its type's states. */
export function nextStates(from: TaskState, allowed?: readonly TaskState[]): TaskState[] {
  return TRANSITIONS[from].filter((state) => canMove(from, state, allowed));
}

/** A move's args for a task: the fn's own, the task, and the reason or note given. */
export function moveArgs(move: Extract<Move, { fn: string }>, task: string, words?: string): Record<string, string> {
  const text = words?.trim();
  const said = text === undefined || text === '' ? {} : move.fn === 'tasks/fail' || move.fn === 'tasks/cancel' ? { reason: text } : move.fn === 'tasks/set_state' || move.fn === 'tasks/start' ? { note: text } : {};
  return { task, ...move.args, ...said };
}
