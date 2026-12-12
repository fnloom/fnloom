/**
 * A task's urgency: one number for "what next" when no sort is chosen (after Taskwarrior's urgency), worked out from
 * its due date, priority, being on the critical path, how many tasks wait for it, whether it is already under way,
 * being blocked, and its age. Pure, so the weights are tested on their own.
 */
import { PRIORITY_WEIGHT, type Priority, type TaskState } from './states.ts';

const DAY = 86_400_000;

/** What urgency reads of a task. */
export interface UrgencyInput {
  readonly state: TaskState;
  readonly priority: Priority;
  readonly due?: number | undefined;
  readonly created: number;
  readonly critical?: boolean | undefined;
  readonly blocked?: boolean | undefined;
  /** Undone tasks waiting for it. */
  readonly dependents?: number | undefined;
}

/** The weights, so lists can say why one comes first. */
export const URGENCY_WEIGHTS = { due: 12, critical: 4, active: 4, dependent: 0.8, dependentsMax: 8, blocked: -5, age: 2, ageDays: 365 } as const;

/** The due date's part: full when overdue, falling to a fifth two weeks out, a little beyond that. */
export function dueUrgency(due: number | undefined, now: number): number {
  if (due === undefined) { return 0; }
  const days = (due - now) / DAY;
  if (days <= 0) { return URGENCY_WEIGHTS.due; }
  if (days >= 14) { return URGENCY_WEIGHTS.due * 0.2; }
  return URGENCY_WEIGHTS.due * (1 - (days / 14) * 0.8);
}

/** A task's urgency at `now`; higher comes first. */
export function urgency(task: UrgencyInput, now: number): number {
  const w = URGENCY_WEIGHTS;
  let score = PRIORITY_WEIGHT[task.priority] + dueUrgency(task.due, now);
  if (task.critical === true) { score += w.critical; }
  if (task.state === 'active') { score += w.active; }
  if (task.blocked === true) { score += w.blocked; }
  score += Math.min(w.dependentsMax, (task.dependents ?? 0) * w.dependent);
  score += Math.min(1, Math.max(0, (now - task.created) / (w.ageDays * DAY))) * w.age;
  return Math.round(score * 1000) / 1000;
}
