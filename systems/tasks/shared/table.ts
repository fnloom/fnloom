/**
 * Tasks as a `ResultTable` for the widgets timeline (`tasks/table`, the Gantt page): one row per task with the columns
 * its gantt channels bind (`task`, `start`, `end`, `id`, `parent`, `depends_on`, `critical`, `progress`, `due`) and a
 * few more for a table or a tooltip (state, assignee, estimate and slack in hours, level, sub-status).
 *
 * Bars: an open task starts at its earliest start from the critical path (else its planned start, scheduled time, or
 * now) and lasts its estimate (a task with none draws as one day); a finished one spans from when it was started to
 * when it was done; cancelled tasks are left out. `depends_on` names only tasks in the table; a parent's progress is rolled up from its children.
 */
import { QualifiedName, type ResultColumn, type ResultTable } from '@fnloom/core';
import { childrenOf, rollup } from './rollup.ts';
import { isClosed } from './states.ts';
import type { TaskRow } from './views.ts';

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** The table's columns, in order. */
export const TABLE_COLUMNS = [
  'task', 'start', 'end', 'id', 'parent', 'depends_on', 'critical', 'progress', 'due', 'state', 'assignee', 'estimate_hours', 'slack_hours', 'level', 'sub_status',
] as const;

const column = (name: string, kind: ResultColumn['kind'], nullable: boolean, extra: Partial<ResultColumn> = {}): ResultColumn => ({ name, kind, nullable, ...extra });

const COLUMNS: ResultColumn[] = [
  column('task', 'text', false, { label: 'Task', untrusted: true }),
  column('start', 'datetime', false, { label: 'Start' }),
  column('end', 'datetime', false, { label: 'End' }),
  column('id', 'text', false, { label: 'Id', key: true, ref: QualifiedName.parse('tasks/Task') }),
  column('parent', 'text', true, { label: 'Parent' }),
  column('depends_on', 'json', false, { label: 'Depends on' }),
  column('critical', 'boolean', false, { label: 'Critical' }),
  column('progress', 'integer', false, { label: 'Progress (%)' }),
  column('due', 'datetime', true, { label: 'Due' }),
  column('state', 'text', false, { label: 'State' }),
  column('assignee', 'text', true, { label: 'Assignee' }),
  column('estimate_hours', 'number', true, { label: 'Estimate (hours)' }),
  column('slack_hours', 'number', true, { label: 'Slack (hours)' }),
  column('level', 'integer', true, { label: 'Level' }),
  column('sub_status', 'text', true, { label: 'Sub-status' }),
];

/** Where a task's bar starts and ends (ms). */
export function barOf(task: TaskRow, now: number): { start: number; end: number } {
  const ms = (d: Date | undefined): number | undefined => d?.getTime();
  if (isClosed(task.state)) {
    const start = ms(task.startedAt) ?? ms(task.es) ?? ms(task.start) ?? task.created.getTime();
    const end = Math.max(start, ms(task.doneAt) ?? task.updated.getTime());
    return { start, end };
  }
  const start = ms(task.es) ?? ms(task.start) ?? ms(task.scheduled) ?? now;
  const ef = ms(task.ef);
  const end = ef !== undefined && ef > start ? ef : start + (task.estimate !== undefined && task.estimate > 0 ? task.estimate : DAY);
  return { start, end };
}

/** An assignee's words for a cell. */
function assigneeText(task: TaskRow): string | null {
  return task.assignee === undefined ? null : task.assignee.name ?? task.assignee.id;
}

const hours = (ms: number | undefined): number | null => (ms === undefined ? null : Math.round((ms / HOUR) * 10) / 10);

/** The tasks and their relations as the gantt's table, sorted by start, then level. */
export function tasksTable(all: readonly TaskRow[], relations: readonly { readonly from: string; readonly to: string; readonly kind: string }[], now: number): ResultTable {
  const tasks = all.filter((task) => task.state !== 'cancelled');
  const ids = new Set(tasks.map((task) => task.id));
  const inside = relations.filter((r) => ids.has(r.from) && ids.has(r.to));
  const parent = new Map(inside.filter((r) => r.kind === 'parent').map((r) => [r.to, r.from]));
  const dependsOn = new Map<string, string[]>();
  for (const r of inside) { if (r.kind === 'blocks') { dependsOn.set(r.to, [...(dependsOn.get(r.to) ?? []), r.from]); } }
  const rolled = rollup(tasks.map((task) => ({ id: task.id, state: task.state, estimate: task.estimate, actual: task.actual, startedAt: task.startedAt?.getTime() })), childrenOf(inside), now);
  const bars = new Map(tasks.map((task) => [task.id, barOf(task, now)]));
  const sorted = [...tasks].sort((a, b) => (bars.get(a.id)?.start ?? 0) - (bars.get(b.id)?.start ?? 0) || (a.level ?? 0) - (b.level ?? 0) || a.name.localeCompare(b.name));
  const rows = sorted.map((task) => {
    const bar = bars.get(task.id) ?? { start: now, end: now };
    return [
      task.name, new Date(bar.start).toISOString(), new Date(bar.end).toISOString(), task.id, parent.get(task.id) ?? null, dependsOn.get(task.id) ?? [],
      task.critical, Math.round((rolled.get(task.id)?.progress ?? 0) * 100), task.due === undefined ? null : task.due.toISOString(), task.state,
      assigneeText(task), hours(rolled.get(task.id)?.estimate ?? task.estimate), hours(task.slack), task.level ?? null, task.subStatus ?? null,
    ];
  });
  return { columns: COLUMNS, rows, offset: 0, total: rows.length, truncated: false, sort: [{ column: 'start', dir: 'asc' }] };
}
