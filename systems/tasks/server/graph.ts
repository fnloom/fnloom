/**
 * The cached graph: levels, ready, blocked, the critical path and urgency, worked out from the store's index and
 * relations (`shared/graph.ts`) and written back to the index's columns, so `ready`, `levels`, `search` and
 * `critical_path` read columns instead of walking the graph per call. Any change to a task's state, estimate or dates
 * or to a relation marks it stale (`TaskStore.markDirty`); the next read works it out again. Urgency reads the clock
 * (a due date comes closer), so a fresh graph older than an hour is worked out again too.
 */
import { TaskGraph, type GraphTask } from '../shared/graph.ts';
import { isClosed } from '../shared/states.ts';
import { urgency } from '../shared/urgency.ts';
import type { GraphColumns, IndexRow, TaskStore } from './store.ts';

/** How old a fresh graph may be before urgency is worked out again. */
export const GRAPH_MAX_AGE = 3_600_000;

/**
 * A task's graph view of its index row. With `now`, an active task whose claim ran out reads as open, so it is ready
 * for someone else before anyone has sent it back (the next claim does that).
 */
export function graphTaskOf(row: IndexRow, now?: number): GraphTask {
  const lapsed = now !== undefined && row.state === 'active' && row.lease_until !== null && row.lease_until < now;
  return { id: row.id, state: lapsed ? 'open' : row.state, name: row.name, estimate: row.est_time ?? undefined, start: row.start_at ?? undefined, due: row.due ?? undefined };
}

/** The graph over the index's undone tasks, the tasks their ordering relations touch, and those relations. */
export async function loadGraph(store: TaskStore, now?: number): Promise<{ graph: TaskGraph; rows: Map<string, IndexRow> }> {
  const { rows, relations } = await store.graphInput();
  return { graph: new TaskGraph(rows.map((row) => graphTaskOf(row, now)), relations), rows: new Map(rows.map((row) => [row.id, row])) };
}

/** What the graph says of every task it holds, as index columns. */
export function graphColumns(graph: TaskGraph, rows: ReadonlyMap<string, IndexRow>, input: { readonly now: number; readonly typeTimes: ReadonlyMap<string, number> }): Map<string, GraphColumns> {
  const { levelOf } = graph.levels();
  const path = graph.criticalPath({
    now: input.now,
    duration: (task) => {
      if (task.estimate !== undefined) { return task.estimate; }
      const type = rows.get(task.id)?.type;
      return type === undefined || type === null ? 0 : input.typeTimes.get(type) ?? 0;
    },
  });
  // with no durations at all every task has no slack: nothing is critical until something takes time
  const timed = path.finish > input.now;
  const columns = new Map<string, GraphColumns>();
  for (const [id, row] of rows) {
    if (isClosed(row.state)) {
      columns.set(id, { blocked: false, ready: false, level: null, es: null, ef: null, slack: null, critical: false, urgency: 0 });
      continue;
    }
    const state = graph.tasks.get(id)?.state ?? row.state;
    const blocked = graph.isBlocked(id);
    const timing = path.timings.get(id);
    const dependents = graph.directDependents(id).filter((dep) => { const r = rows.get(dep); return r !== undefined && !isClosed(r.state); }).length;
    columns.set(id, {
      blocked,
      ready: graph.isReady(id),
      level: levelOf.get(id) ?? null,
      es: timing?.es ?? null,
      ef: timing?.ef ?? null,
      slack: timing?.slack ?? null,
      critical: timed && timing?.critical === true,
      urgency: urgency({ state, priority: row.priority, due: row.due ?? undefined, created: row.created, critical: timed && timing?.critical === true, blocked, dependents }, input.now),
    });
  }
  return columns;
}

/** Work the graph's columns out again when they are stale (or `force`). */
export async function refreshGraph(store: TaskStore, now: number, force = false): Promise<void> {
  const stale = async (state: { dirty: boolean; at: number }) => force || state.dirty || now - state.at >= GRAPH_MAX_AGE || await store.lapsedSince(state.at, now);
  if (!await stale(await store.graphState())) { return; }
  await store.graphTurn(async () => {
    const again = await store.graphState();
    if (!await stale(again)) { return; }
    const { graph, rows } = await loadGraph(store, now);
    const columns = graphColumns(graph, rows, { now, typeTimes: await store.typeTimes() });
    await store.writeGraph(columns, rows, now, again.gen);
  });
}
