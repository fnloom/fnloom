/**
 * How far along tasks are, and what a parent adds up to: a task's own progress from its state (and, while active, its
 * time so far against its estimate), and a parent's progress, estimate, actual time and counts rolled up from its
 * children. The tree page and the gantt's `progress` column read the same numbers. Cancelled children don't count.
 */
import type { TaskState } from './states.ts';

/** What the roll-up reads of a task (times in ms). */
export interface RollupTask {
  readonly id: string;
  readonly state: TaskState;
  readonly estimate?: number | undefined;
  readonly actual?: number | undefined;
  readonly startedAt?: number | undefined;
}

/** A task's numbers with its children's added in. */
export interface Rolled {
  /** How far done, 0 to 1. */
  readonly progress: number;
  /** Its estimate, or its children's added up when they have any. */
  readonly estimate: number | undefined;
  /** The time it and its children took so far. */
  readonly actual: number | undefined;
  /** Tasks under it (itself when it has none) that are done, and that count (not cancelled). */
  readonly done: number;
  readonly total: number;
}

/** The most an active task reads as done from its time alone: it isn't done until someone says so. */
const ACTIVE_MOST = 0.9;

/** A task's own progress, 0 to 1: done is all of it, review nearly, active its time so far against its estimate. */
export function ownProgress(task: RollupTask, now: number): number {
  switch (task.state) {
    case 'done': case 'cancelled': return 1;
    case 'review': return ACTIVE_MOST;
    case 'active': case 'waiting': case 'failed': {
      if (task.estimate === undefined || task.estimate <= 0) { return 0; }
      const spent = task.actual ?? (task.startedAt === undefined ? 0 : Math.max(0, now - task.startedAt));
      return Math.min(ACTIVE_MOST, spent / task.estimate);
    }
    case 'draft': case 'open': return 0;
  }
}

/**
 * Every task's rolled numbers, children first: a parent's progress is its children's, weighted by their estimates (a
 * child with none weighs as the average of those that have one, or 1); its estimate and actual time add up its
 * children's when they have any. `children` maps a parent's id to its children's; a loop is cut where it closes.
 */
export function rollup(tasks: readonly RollupTask[], children: ReadonlyMap<string, readonly string[]>, now: number): Map<string, Rolled> {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const out = new Map<string, Rolled>();
  const visiting = new Set<string>();
  const add = (a: number | undefined, b: number | undefined): number | undefined => (a === undefined ? b : b === undefined ? a : a + b);
  const roll = (id: string): Rolled | undefined => {
    const had = out.get(id);
    if (had !== undefined) { return had; }
    const task = byId.get(id);
    if (task === undefined || visiting.has(id)) { return undefined; }
    visiting.add(id);
    const kids = (children.get(id) ?? []).flatMap((child) => {
      const rolled = roll(child);
      const childTask = byId.get(child);
      return rolled === undefined || childTask === undefined || childTask.state === 'cancelled' ? [] : [rolled];
    });
    visiting.delete(id);
    let rolled: Rolled;
    if (kids.length === 0) {
      const counts = task.state === 'cancelled' ? { done: 0, total: 0 } : { done: task.state === 'done' ? 1 : 0, total: 1 };
      rolled = { progress: ownProgress(task, now), estimate: task.estimate, actual: task.actual, ...counts };
    } else {
      const known = kids.flatMap((kid) => (kid.estimate === undefined || kid.estimate <= 0 ? [] : [kid.estimate]));
      const usual = known.length === 0 ? 1 : known.reduce((a, b) => a + b, 0) / known.length;
      const weights = kids.map((kid) => (kid.estimate === undefined || kid.estimate <= 0 ? usual : kid.estimate));
      const weight = weights.reduce((a, b) => a + b, 0);
      const progress = task.state === 'done' ? 1 : kids.reduce((sum, kid, i) => sum + kid.progress * (weights[i] ?? 0), 0) / weight;
      const estimate = kids.reduce<number | undefined>((sum, kid) => add(sum, kid.estimate), undefined) ?? task.estimate;
      const actual = kids.reduce<number | undefined>((sum, kid) => add(sum, kid.actual), task.actual);
      rolled = { progress, estimate, actual, done: kids.reduce((n, kid) => n + kid.done, 0), total: kids.reduce((n, kid) => n + kid.total, 0) };
    }
    out.set(id, rolled);
    return rolled;
  };
  for (const task of tasks) { roll(task.id); }
  return out;
}

/** The children of each parent, from parent relations (`from` is the parent of `to`). */
export function childrenOf(relations: readonly { readonly from: string; readonly to: string; readonly kind: string }[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const relation of relations) {
    if (relation.kind !== 'parent') { continue; }
    out.set(relation.from, [...(out.get(relation.from) ?? []), relation.to]);
  }
  return out;
}
