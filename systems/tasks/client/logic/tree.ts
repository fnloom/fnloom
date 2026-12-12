/**
 * The tree view's maths: tasks under their parents (a task whose parent isn't shown is a root), each with its
 * progress, estimate and counts rolled up from its children (`rollup`); the rows shown once some are collapsed; and
 * whether a task may move under another (never under itself or its own descendant, and only where the order would
 * still have no loop), with the relation changes that move it.
 */
import { TaskGraph, type GraphTask, type Relation, type RelationKind } from '../../shared/graph.ts';
import { rollup, type Rolled } from '../../shared/rollup.ts';
import type { TaskState } from '../../shared/states.ts';

/** What the tree reads of a task (times in ms, except the dates the row keeps). */
export interface TreeTask {
  readonly id: string;
  readonly name: string;
  readonly state: TaskState;
  readonly estimate?: number | undefined;
  readonly actual?: number | undefined;
  readonly startedAt?: Date | undefined;
  readonly es?: Date | undefined;
  readonly level?: number | undefined;
}

/** A task in the tree, with its children and its rolled-up numbers. */
export interface TreeNode<T extends TreeTask> {
  readonly task: T;
  readonly children: readonly TreeNode<T>[];
  readonly depth: number;
  readonly rolled: Rolled;
}

/** A relation as the views read it. */
export type ViewRelation = Pick<Relation, 'from' | 'to'> & { readonly kind: RelationKind };

/** Siblings in plan order: the earliest start first, then by level, then by name. */
function siblingOrder(a: TreeTask, b: TreeTask): number {
  return (a.es?.getTime() ?? Infinity) - (b.es?.getTime() ?? Infinity) || (a.level ?? Infinity) - (b.level ?? Infinity) || a.name.localeCompare(b.name);
}

/** The tree of the shown tasks: roots (no shown parent) with their children, each rolled up. */
export function treeOf<T extends TreeTask>(tasks: readonly T[], relations: readonly ViewRelation[], now: number): TreeNode<T>[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const parentOf = new Map<string, string>();
  const kids = new Map<string, string[]>();
  for (const relation of relations) {
    if (relation.kind !== 'parent' || !byId.has(relation.from) || !byId.has(relation.to) || parentOf.has(relation.to)) { continue; }
    parentOf.set(relation.to, relation.from);
    kids.set(relation.from, [...(kids.get(relation.from) ?? []), relation.to]);
  }
  const rolled = rollup(tasks.map((task) => ({ id: task.id, state: task.state, estimate: task.estimate, actual: task.actual, startedAt: task.startedAt?.getTime() })), kids, now);
  const build = (task: T, depth: number, path: ReadonlySet<string>): TreeNode<T> => {
    const children = (kids.get(task.id) ?? [])
      .flatMap((id) => { const child = byId.get(id); return child === undefined || path.has(id) ? [] : [child]; })
      .sort(siblingOrder)
      .map((child) => build(child, depth + 1, new Set([...path, child.id])));
    return { task, children, depth, rolled: rolled.get(task.id) ?? { progress: 0, estimate: task.estimate, actual: task.actual, done: 0, total: 1 } };
  };
  // a task in a parent loop (never saved, but read defensively) has a parent and is nobody's root: start it as one
  const roots = tasks.filter((task) => !parentOf.has(task.id) || !reachesRoot(task.id, parentOf));
  return [...roots].sort(siblingOrder).map((task) => build(task, 0, new Set([task.id])));
}

/** Whether walking up from a task reaches a task with no parent (false inside a loop). */
function reachesRoot(id: string, parentOf: ReadonlyMap<string, string>): boolean {
  const seen = new Set<string>();
  for (let at: string | undefined = id; at !== undefined; at = parentOf.get(at)) {
    if (seen.has(at)) { return false; }
    seen.add(at);
  }
  return true;
}

/** A row of the tree as shown: its node, and whether it has children and is open. */
export interface TreeRow<T extends TreeTask> {
  readonly node: TreeNode<T>;
  readonly hasChildren: boolean;
  readonly open: boolean;
}

/** The rows shown: every node, depth first, except those under a collapsed one. */
export function visibleRows<T extends TreeTask>(roots: readonly TreeNode<T>[], collapsed: ReadonlySet<string>): TreeRow<T>[] {
  const out: TreeRow<T>[] = [];
  const walk = (node: TreeNode<T>) => {
    const open = !collapsed.has(node.task.id);
    out.push({ node, hasChildren: node.children.length > 0, open });
    if (open) { for (const child of node.children) { walk(child); } }
  };
  for (const root of roots) { walk(root); }
  return out;
}

/** Every id with children (for Collapse all). */
export function parentsIn<T extends TreeTask>(roots: readonly TreeNode<T>[]): string[] {
  const out: string[] = [];
  const walk = (node: TreeNode<T>) => { if (node.children.length > 0) { out.push(node.task.id); } node.children.forEach(walk); };
  roots.forEach(walk);
  return out;
}

/** The relation changes that move a task under a new parent (or to the top, `undefined`): drop the old, add the new. */
export interface Reparent {
  readonly remove?: { readonly from: string; readonly kind: 'parent'; readonly to: string } | undefined;
  readonly add?: { readonly from: string; readonly kind: 'parent'; readonly to: string } | undefined;
}

/**
 * Whether `task` may move under `parent` (or to the top), with the relations that do it; a problem in words when it
 * can't: onto itself, under its own descendant, where it already is, or a move that would make a loop in the order
 * (checked over every task and relation shown, as the server checks over all of them).
 */
export function reparent(task: string, parent: string | undefined, tasks: readonly Pick<TreeTask, 'id' | 'name' | 'state'>[], relations: readonly ViewRelation[]): Reparent | { problem: string } {
  const current = relations.find((r) => r.kind === 'parent' && r.to === task)?.from;
  if (parent === task) { return { problem: 'A task can\'t go under itself.' }; }
  if (parent === current) { return { problem: parent === undefined ? 'It is already at the top.' : 'It is already there.' }; }
  if (parent !== undefined) {
    // under its own descendant would make the tree a loop
    for (let at: string | undefined = parent; at !== undefined; at = relations.find((r) => r.kind === 'parent' && r.to === at)?.from) {
      if (at === task) { return { problem: 'A task can\'t go under one of its own children.' }; }
    }
  }
  const remove = current === undefined ? undefined : { from: current, kind: 'parent' as const, to: task };
  const add = parent === undefined ? undefined : { from: parent, kind: 'parent' as const, to: task };
  if (add !== undefined) {
    const kept = relations.filter((r) => !(r.kind === 'parent' && r.to === task));
    const graph = new TaskGraph(tasks.map((t): GraphTask => ({ id: t.id, state: t.state, name: t.name })), kept.filter((r) => r.kind === 'parent' || r.kind === 'blocks'));
    const problem = graph.relationProblem(add);
    if (problem !== undefined) { return { problem }; }
  }
  return { ...(remove === undefined ? {} : { remove }), ...(add === undefined ? {} : { add }) };
}
