/**
 * The reads the tasks pages draw from (`shared/views.ts`): `graph` (a scope's tasks under the filters with every
 * relation between them), `table` (the same as the gantt's table), `history` (a task's state changes, runs, its
 * executor's runs and its repeat series) and
 * `setup_records` (the setup lists as whole records). They read the store's index and cached graph columns, and each
 * shown task's record for what the index doesn't keep (the assignee's name, when it was started and done, its actual
 * time); they change nothing.
 */
import type { Infer } from '@fnloom/sdk';
import { stored, type TasksContract } from '../shared/index.ts';
import { TASK_STATES } from '../shared/states.ts';
import { isListedSubStatus, subStatusKey } from '../shared/styles.ts';
import { tasksTable } from '../shared/table.ts';
import { VIEW_DEFAULT, type TaskRow } from '../shared/views.ts';
import type { TaskFns } from './fns.ts';
import { guard } from './fns.ts';
import { execOf } from './exec/store.ts';
import { assigneeOf, Session, type ServiceDeps, type TaskCtx } from './service.ts';
import type { IndexRow } from './store.ts';

const { Board, Category, Executor, Player, Task, TaskType } = stored;

type FilterArgs = Infer<TasksContract['defs']['fns']['graph']['args']>;

/** How many records are read at once. */
const READ_TOGETHER = 16;

/** The rows the filters keep, and whether more matched than the limit. */
async function filtered(s: Session, args: FilterArgs): Promise<{ rows: IndexRow[]; more: boolean }> {
  const scope = await s.scope(args);
  let ids = scope.ids;
  if (args.text !== undefined && args.text.trim() !== '') {
    const hits = await s.ctx.data.find(Task, { search: args.text, query: { limit: 200 } });
    ids = hits.items.map((item) => item.id).filter((id) => ids === undefined || ids.includes(id));
  }
  const assignee = args.assignee;
  const who = assignee === undefined ? {} : assignee.me === true ? { assignee: `person:${s.who.id}` } : assignee.kind !== undefined && assignee.id !== undefined ? { assignee: `${assignee.kind}:${assignee.id}` } : assignee.kind !== undefined ? { assigneePrefix: `${assignee.kind}:` } : {};
  const limit = args.limit ?? VIEW_DEFAULT;
  const named = await s.filterIds(args.types, args.categories);
  return s.store.find({
    ids, boards: scope.boards,
    states: args.states ?? TASK_STATES.filter((state) => state !== 'draft'),
    types: named.types, categories: named.categories, priorities: args.priorities, ...who,
    ...(args.unassigned === true ? { unassigned: true } : {}),
    dueBefore: args.dueBefore === undefined ? undefined : s.instant(args.dueBefore).at.getTime(),
    dueAfter: args.dueAfter === undefined ? undefined : s.instant(args.dueAfter).at.getTime(),
    ready: args.ready, blocked: args.blocked, critical: args.critical,
    subKeys: args.subStatuses?.map(subStatusKey).filter((key) => key !== ''),
  }, 'level', { offset: 0, limit });
}

/** Run `work` over `items`, a few at a time, keeping their order. */
async function eachTogether<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let at = 0; at < items.length; at += READ_TOGETHER) {
    out.push(...await Promise.all(items.slice(at, at + READ_TOGETHER).map(work)));
  }
  return out;
}

/** The pages' rows of some index rows: their categories, and what their records add. */
async function taskRows(s: Session, rows: readonly IndexRow[]): Promise<TaskRow[]> {
  const categories = await s.store.categoriesOf(rows.map((row) => row.id));
  const records = await eachTogether(rows, (row) => s.ctx.data.get(Task, row.id).catch(() => undefined));
  const date = (ms: number | null): Date | undefined => (ms === null ? undefined : new Date(ms));
  return rows.map((row, i) => {
    const value = records[i]?.value;
    const assignee = value?.assignee ?? assigneeOf(row.assignee);
    const claimed = row.lease_holder !== null && (row.lease_until ?? 0) >= s.now;
    const out: TaskRow = {
      id: row.id, name: row.name, state: row.state, board: row.board, priority: row.priority, categories: categories.get(row.id) ?? [],
      created: new Date(row.created), updated: new Date(row.updated), ready: row.ready, blocked: row.blocked, critical: row.critical,
      version: row.version,
    };
    if (row.type !== null) { out.type = row.type; }
    if (row.sub_status !== null) {
      out.subStatus = row.sub_status;
      if (!isListedSubStatus(s.styles, row.state, row.sub_status)) { out.subStatusUnlisted = true; }
    }
    if (assignee !== undefined) { out.assignee = assignee; }
    if (row.executor !== null) { out.executor = row.executor; }
    // its type's own field values, as stored: the board groups by its choice fields and a drop sets one
    if (value?.fields !== undefined && value.fields.length > 0) { out.fields = value.fields; }
    if (row.due !== null) { out.due = new Date(row.due); }
    if (value?.dueAllDay !== undefined) { out.dueAllDay = value.dueAllDay; }
    if (row.start_at !== null) { out.start = new Date(row.start_at); }
    if (row.scheduled !== null) { out.scheduled = new Date(row.scheduled); }
    if (value?.startedAt !== undefined) { out.startedAt = value.startedAt; }
    const doneAt = value?.doneAt ?? date(row.done_at);
    if (doneAt !== undefined) { out.doneAt = doneAt; }
    if (row.est_time !== null) { out.estimate = row.est_time; }
    if (value?.actual?.time !== undefined) { out.actual = value.actual.time; }
    if (row.spent > 0) { out.spent = row.spent; }
    if (row.level !== null) { out.level = row.level; }
    if (row.slack !== null) { out.slack = row.slack; }
    if (row.es !== null) { out.es = new Date(row.es); }
    if (row.ef !== null) { out.ef = new Date(row.ef); }
    if (claimed && row.lease_holder !== null) { out.claimedBy = row.lease_holder; }
    return out;
  });
}

/** A scope's tasks under the filters, and every relation between them. */
async function graphOf(s: Session, args: FilterArgs): Promise<{ tasks: TaskRow[]; relations: Array<{ from: string; kind: IndexRelation['kind']; to: string }>; more: boolean }> {
  await s.fresh();
  const { rows, more } = await filtered(s, args);
  const ids = new Set(rows.map((row) => row.id));
  const relations = (await s.store.relationsTouching([...ids])).filter((r) => ids.has(r.from) && ids.has(r.to));
  const seen = new Set<string>();
  const unique = relations.filter((r) => { const key = `${r.from}\n${r.kind}\n${r.to}`; if (seen.has(key)) { return false; } seen.add(key); return true; });
  return { tasks: await taskRows(s, rows), relations: unique.map((r) => ({ from: r.from, kind: r.kind, to: r.to })), more };
}
type IndexRelation = Awaited<ReturnType<Session['store']['relationsTouching']>>[number];

/** The config's style fields alone (the limits left out), as `setup_records` gives them. */
function stylesOf(config: Session['styles']): Session['styles'] {
  return {
    ...(config.states === undefined ? {} : { states: config.states }),
    ...(config.priorities === undefined ? {} : { priorities: config.priorities }),
    ...(config.markers === undefined ? {} : { markers: config.markers }),
    ...(config.relations === undefined ? {} : { relations: config.relations }),
  };
}

/** The view fns, built from the clock and the edition. */
export function viewFnsImpl(deps: ServiceDeps): Pick<TaskFns, 'graph' | 'table' | 'history' | 'setup_records'> {
  const open = (ctx: TaskCtx) => new Session(ctx, deps);
  return {
    graph: {
      async run(args, ctx) {
        return guard(ctx, async () => ctx.done(await graphOf(open(ctx), args)));
      },
    },

    table: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          const { tasks, relations, more } = await graphOf(s, args);
          const table = tasksTable(tasks, relations, s.now);
          return ctx.done({ ...table, truncated: more });
        });
      },
    },

    history: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          const record = await s.task(args.task);
          const transitions = (await s.store.transitions(record.id)).flatMap((t) => {
            const to = TASK_STATES.find((state) => state === t.to_state);
            if (to === undefined) { return []; }
            const from = TASK_STATES.find((state) => state === t.from_state);
            return [{ ...(from === undefined ? {} : { from }), to, ...(t.from_sub === null ? {} : { fromSubStatus: t.from_sub }), ...(t.to_sub === null ? {} : { subStatus: t.to_sub }), by: t.by, at: new Date(t.at), ...(t.note === null ? {} : { note: t.note }), ...(t.run === null ? {} : { run: t.run }) }];
          });
          const runs = await s.store.runsOf(record.id);
          const exec = execOf(s.store);
          const executions = (await exec.runsOfTask(record.id)).sort((a, b) => b.started - a.started).map((r) => ({
            executor: r.executor, status: r.status, trigger: r.trigger, started: new Date(r.started), spent: r.spent,
            ...(r.run === null ? {} : { run: r.run }), ...(r.ended === null ? {} : { ended: new Date(r.ended) }), ...(r.note === null ? {} : { note: r.note }),
          }));
          const series = await exec.seriesOfTask(record.id);
          return ctx.done({
            transitions, runs: runs.map((r) => ({ run: r.run, costAtStart: r.costAtStart })), spent: record.value.spent ?? 0, executions,
            ...(series === undefined ? {} : { series: { id: series.id, name: series.name, anchor: series.anchor, stopped: series.stopped } }),
          });
        });
      },
    },

    setup_records: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          const entries = await s.store.boardsOf(s.who.actors);
          const roleOf = new Map(entries.map((entry) => [entry.board.id, entry.owner || entry.roles.includes('admin') ? 'admin' as const : entry.roles.includes('editor') ? 'editor' as const : 'viewer' as const]));
          const visible = (board: string | undefined): boolean => (board === undefined ? true : args.board === undefined ? roleOf.has(board) || s.who.admin : board === args.board);
          const all = async <T>(type: Parameters<typeof ctx.data.find<T>>[0]) => (await ctx.data.find(type, { query: { limit: 200 } })).items;
          const boards = (await eachTogether([...roleOf.keys()].filter((id) => args.board === undefined || id === args.board), (id) => ctx.data.get(Board, id))).flatMap((record) => {
            if (record === undefined) { return []; }
            return [{ id: record.id, version: record.version, role: roleOf.get(record.id) ?? 'viewer', value: record.value }];
          });
          const pick = <T>(items: ReadonlyArray<{ id: string; version: number; value: T }>) => items.map((item) => ({ id: item.id, version: item.version, value: item.value }));
          const filterBoard = <T extends { board?: string | undefined }>(items: ReadonlyArray<{ id: string; version: number; value: T }>) => items.filter((item) => visible(item.value.board));
          return ctx.done({
            boards: boards.sort((a, b) => a.value.name.localeCompare(b.value.name)),
            types: pick(filterBoard(await all(TaskType))),
            categories: pick(filterBoard(await all(Category))),
            players: pick(await all(Player)).map((p) => ({ ...p, value: { ...p.value, ...(p.value.about === undefined ? {} : { about: s.fence(p.value.about, p.value.owner, 'player notes', p.id) ?? '' }) } })),
            executors: pick(filterBoard(await all(Executor))),
            styles: stylesOf(s.styles),
          });
        });
      },
    },
  };
}
