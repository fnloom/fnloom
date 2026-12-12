/**
 * The graph view's encoding (decided: colour by state, size by estimate, a red ring when overdue) and layout: each
 * task a node coloured by its state and sized by its estimate (by area, so twice the work looks twice as big), a red
 * ring on one past its due date; each relation an edge styled by its kind (blocks a solid arrow, parent a dashed line
 * from the parent, related dotted, duplicate and the rest faint); and the nodes placed top to bottom by level, the
 * longest chain of "blocks" above each task, ordered across each row to keep edges short. Pure, so it is tested.
 */
import type { RelationKind } from '../../shared/graph.ts';
import { RELATION_KINDS } from '../../shared/graph.ts';
import { TASK_STATES, type TaskState } from '../../shared/states.ts';
import { STATE_STYLE_DEFAULTS } from '../../shared/styles.ts';
import { isOverdue } from './format.ts';

/** Each state's built-in node colour, `[light, dark]` (the config's colour, through `styleOf`, wins on the page). */
export const STATE_COLORS: Readonly<Record<TaskState, readonly [string, string]>> = Object.fromEntries(TASK_STATES.map((state) => [state, STATE_STYLE_DEFAULTS[state].color])) as Record<TaskState, readonly [string, string]>; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- one entry per state, built from them

/** How each relation kind draws (its colour is the config's, through `styleOf`). `arrow`: an arrowhead at `to`. */
export interface EdgeStyle {
  readonly line: 'solid' | 'dashed' | 'dotted';
  readonly arrow: boolean;
  readonly width: number;
  /** Whether it is drawn faint (relations that don't order anything). */
  readonly faint: boolean;
  readonly label: string;
}
export const EDGE_STYLES: Readonly<Record<RelationKind, EdgeStyle>> = {
  blocks: { line: 'solid', arrow: true, width: 2, faint: false, label: 'Blocks' },
  parent: { line: 'dashed', arrow: true, width: 1.5, faint: false, label: 'Parent of' },
  related: { line: 'dotted', arrow: false, width: 1.5, faint: true, label: 'Related' },
  duplicate: { line: 'dashed', arrow: true, width: 1, faint: true, label: 'Duplicates' },
  repeat: { line: 'dotted', arrow: true, width: 1, faint: true, label: 'Repeats' },
  discovered: { line: 'dotted', arrow: true, width: 1, faint: true, label: 'Found while doing' },
};

/** The relation kinds shown unless the person turns others on (the plan: blocks, the rest toggled): what orders work, and related. */
export const DEFAULT_KINDS: readonly RelationKind[] = ['blocks', 'related'];
export const ALL_KINDS: readonly RelationKind[] = RELATION_KINDS;

/** The smallest and largest node, in graph units; a task with no estimate is the smallest. */
export const NODE_MIN = 28;
export const NODE_MAX = 76;

/** A node's size from its estimate, by area against the largest estimate shown. */
export function nodeSize(estimate: number | undefined, largest: number): number {
  if (estimate === undefined || estimate <= 0 || largest <= 0) { return NODE_MIN; }
  const share = Math.min(1, estimate / largest);
  return Math.round(Math.sqrt(NODE_MIN ** 2 + share * (NODE_MAX ** 2 - NODE_MIN ** 2)));
}

/** What the graph reads of a task. */
export interface GraphViewTask {
  readonly id: string;
  readonly name: string;
  readonly state: TaskState;
  readonly estimate?: number | undefined;
  readonly due?: Date | undefined;
  readonly critical?: boolean | undefined;
}

/** A relation shown. */
export interface GraphViewRelation {
  readonly from: string;
  readonly kind: RelationKind;
  readonly to: string;
}

/** A node as drawn. */
export interface NodeLook {
  readonly id: string;
  readonly label: string;
  readonly color: string;
  readonly size: number;
  readonly overdue: boolean;
  readonly critical: boolean;
  readonly state: TaskState;
}

/** Each task's node: colour by state (`colorOf`, the config's; else the built-in one), size by estimate, a ring when overdue. */
export function nodeLooks(tasks: readonly GraphViewTask[], now: number, dark: boolean, colorOf?: (state: TaskState) => string): NodeLook[] {
  const largest = Math.max(0, ...tasks.map((task) => task.estimate ?? 0));
  return tasks.map((task) => ({
    id: task.id, label: task.name, state: task.state,
    color: colorOf?.(task.state) ?? STATE_COLORS[task.state][dark ? 1 : 0],
    size: nodeSize(task.estimate, largest),
    overdue: isOverdue(task, now),
    critical: task.critical === true,
  }));
}

/** The relations to draw: of the kinds turned on, between tasks shown. */
export function shownEdges(tasks: readonly Pick<GraphViewTask, 'id'>[], relations: readonly GraphViewRelation[], kinds: readonly RelationKind[]): GraphViewRelation[] {
  const ids = new Set(tasks.map((task) => task.id));
  return relations.filter((r) => kinds.includes(r.kind) && ids.has(r.from) && ids.has(r.to) && r.from !== r.to);
}

/**
 * Each task's row: the longest chain of "blocks" above it among the tasks shown (0 when nothing shown blocks it), so
 * work flows top to bottom. A loop (never saved, read defensively) is cut where it closes.
 */
export function rowsByLevel(tasks: readonly Pick<GraphViewTask, 'id'>[], relations: readonly GraphViewRelation[]): Map<string, number> {
  const ids = new Set(tasks.map((task) => task.id));
  const before = new Map<string, string[]>();
  for (const r of relations) {
    if (r.kind !== 'blocks' || !ids.has(r.from) || !ids.has(r.to)) { continue; }
    before.set(r.to, [...(before.get(r.to) ?? []), r.from]);
  }
  const row = new Map<string, number>();
  const visiting = new Set<string>();
  const rowOf = (id: string): number => {
    const had = row.get(id);
    if (had !== undefined) { return had; }
    if (visiting.has(id)) { return 0; }
    visiting.add(id);
    const above = (before.get(id) ?? []).map((b) => rowOf(b) + 1);
    visiting.delete(id);
    const mine = Math.max(0, ...above);
    row.set(id, mine);
    return mine;
  };
  for (const task of tasks) { rowOf(task.id); }
  return row;
}

/** Room between nodes across a row and between rows, in graph units. */
export const COLUMN_GAP = 150;
export const ROW_GAP = 130;

/**
 * Where each node goes: its row from `rowsByLevel`, and across the row in the order of the mean position of what it
 * waits for (or its parent), so a chain runs straight down; each row centred on the widest.
 */
export function layOut(tasks: readonly Pick<GraphViewTask, 'id' | 'name'>[], relations: readonly GraphViewRelation[]): Map<string, { x: number; y: number }> {
  const rows = rowsByLevel(tasks, relations);
  const byRow = new Map<number, string[]>();
  for (const task of tasks) {
    const row = rows.get(task.id) ?? 0;
    byRow.set(row, [...(byRow.get(row) ?? []), task.id]);
  }
  const names = new Map(tasks.map((task) => [task.id, task.name]));
  const above = new Map<string, string[]>();
  for (const r of relations) {
    if (r.kind !== 'blocks' && r.kind !== 'parent') { continue; }
    above.set(r.to, [...(above.get(r.to) ?? []), r.from]);
  }
  const placed = new Map<string, number>();
  const numbers = [...byRow.keys()].sort((a, b) => a - b);
  const widest = Math.max(1, ...[...byRow.values()].map((ids) => ids.length));
  const out = new Map<string, { x: number; y: number }>();
  for (const number of numbers) {
    const ids = byRow.get(number) ?? [];
    const pull = (id: string): number => {
      const xs = (above.get(id) ?? []).flatMap((up) => { const x = placed.get(up); return x === undefined ? [] : [x]; });
      return xs.length === 0 ? Infinity : xs.reduce((a, b) => a + b, 0) / xs.length;
    };
    const ordered = [...ids].sort((a, b) => {
      const pa = pull(a); const pb = pull(b);
      if (pa !== pb) { return pa === Infinity ? 1 : pb === Infinity ? -1 : pa - pb; }
      return (names.get(a) ?? '').localeCompare(names.get(b) ?? '');
    });
    const offset = ((widest - ordered.length) * COLUMN_GAP) / 2;
    ordered.forEach((id, i) => {
      const x = offset + i * COLUMN_GAP;
      placed.set(id, x);
      out.set(id, { x, y: number * ROW_GAP });
    });
  }
  return out;
}

/** The tasks next to one (either way, over the edges shown), for lighting its neighbourhood. */
export function neighboursOf(id: string, edges: readonly GraphViewRelation[]): Set<string> {
  const out = new Set<string>([id]);
  for (const edge of edges) {
    if (edge.from === id) { out.add(edge.to); }
    if (edge.to === id) { out.add(edge.from); }
  }
  return out;
}
