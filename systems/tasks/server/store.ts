/**
 * What the tasks system keeps in its own store (`ctx.store`: with the system, on the hub, or in Postgres or SQL
 * Server), so no fn has to load every task record:
 *
 * - `tasks`: an index row per task: its board, state, sub-status, type, assignee, executor, priority, dates and estimate as
 *   columns, the claim on it (holder and lease), what its runs spent, and what the graph worked out (blocked, ready,
 *   level, earliest start and finish, slack, critical, urgency). Kept in step with the `tasks/Task` records by the fns
 *   that write them and by the record-changed handler for edits made elsewhere (`server/records.ts`).
 * - `task_categories`: a row per task and category, so categories filter here (the hub can't filter a list field).
 * - `links`: the relations between tasks (`from`, `to`, `kind`) and the task whose record holds each (`holder`): an
 *   index of the records' relation refs (`links.ts`), rebuilt from a task's record whenever its index row is.
 * - `relations`: where relations were kept before they were record refs; read once at start, its rows written into the
 *   records that hold them and then deleted (`exec/changes.ts moveRelationsToRecords`).
 * - `transitions`: every state change (from, to, the sub-status before and after, by, run, note, when), for timing and
 *   audit; a sub-status change alone is one too, from and to the same state.
 * - `task_runs`: the runs that worked on a task and what they had spent when they started on it, so its actual cost
 *   is what they spent since.
 * - `history`: a row per finished task with estimates and actuals, which estimate suggestions learn from (`embedding`
 *   when the hub could embed its words).
 * - `boards`, `board_members`: who may see and change each board, for access checks without reading the records.
 * - `caps`: counters for agents' changes per run and per day.
 * - `outbox`: notices for people other than the run's person (a dependent's assignee when its blocker is cancelled),
 *   kept until the hub can deliver to them (phase two).
 * - `graph_state`: whether the cached levels and critical path are stale.
 * - `moves`: the one-time moves done at start (`typerefs.ts moveTypesToRecords`), so each runs once.
 *
 * A task's type and categories are record ids (`tasks/TaskType`, `tasks/Category`) in `tasks.type`,
 * `task_categories.category` and `history.type`; rows kept from before they were refs held keys, which the move at start
 * rewrites (`typerefs.ts`).
 *
 * Every method that reads and then writes runs in one transaction, and changes to the graph go one at a time in this
 * process (`serial`), so two agents' calls never interleave a loop check and a write.
 */
import { migration, storeTables, t, type Migration, type StoreSource } from '@fnloom/sdk/server';
import type { StoreDb, SystemStore } from '@fnloom/sdk';
import { sql, type QueryCreator } from 'kysely';
import { z } from 'zod';
import type { HistoryRow } from '../shared/estimates.ts';
import { normalRelation, ORDERING_KINDS, RELATION_KINDS, type Relation, type RelationKind } from '../shared/graph.ts';
import { CLOSED_STATES, PRIORITIES, TASK_STATES } from '../shared/states.ts';
import { BOARD_ROLES, type BoardRole } from '../shared/types.ts';

/** A task's index row, as the fns read it. Times are ms since 1970. */
export const IndexRow = z.object({
  id: z.string(),
  board: z.string(),
  name: z.string(),
  state: z.enum(TASK_STATES),
  /** Its sub-status as stored, and its grouping key (`subStatusKey`: trimmed, lower case) that filters match. */
  sub_status: z.string().nullable(),
  sub_key: z.string().nullable(),
  type: z.string().nullable(),
  assignee: z.string().nullable(),
  executor: z.string().nullable(),
  priority: z.enum(PRIORITIES),
  due: z.coerce.number().nullable(),
  start_at: z.coerce.number().nullable(),
  scheduled: z.coerce.number().nullable(),
  est_time: z.coerce.number().nullable(),
  created: z.coerce.number(),
  updated: z.coerce.number(),
  done_at: z.coerce.number().nullable(),
  version: z.coerce.number(),
  lease_holder: z.string().nullable(),
  lease_until: z.coerce.number().nullable(),
  spent: z.coerce.number(),
  blocked: z.boolean(),
  ready: z.boolean(),
  level: z.coerce.number().nullable(),
  es: z.coerce.number().nullable(),
  ef: z.coerce.number().nullable(),
  slack: z.coerce.number().nullable(),
  critical: z.boolean(),
  urgency: z.coerce.number(),
});
export type IndexRow = z.infer<typeof IndexRow>;

/** What a fn writes to a task's index row; the graph's columns are worked out later (`writeGraph`). */
export type IndexInput = Pick<IndexRow, 'id' | 'board' | 'name' | 'state' | 'sub_status' | 'sub_key' | 'type' | 'assignee' | 'executor' | 'priority' | 'due' | 'start_at' | 'scheduled' | 'est_time' | 'created' | 'updated' | 'done_at' | 'version'>;

/** What the graph works out for one task, written back by `writeGraph`. */
export type GraphColumns = Pick<IndexRow, 'blocked' | 'ready' | 'level' | 'es' | 'ef' | 'slack' | 'critical' | 'urgency'>;

/** The tables, as Kysely sees them. */
export interface TasksDb extends StoreDb {
  tasks: {
    id: string; board: string; name: string; state: string; sub_status: string | null; sub_key: string | null; type: string | null; assignee: string | null; executor: string | null; priority: string;
    due: number | null; start_at: number | null; scheduled: number | null; est_time: number | null; created: number; updated: number; done_at: number | null; version: number;
    lease_holder: string | null; lease_until: number | null; spent: number;
    blocked: boolean; ready: boolean; level: number | null; es: number | null; ef: number | null; slack: number | null; critical: boolean; urgency: number;
  };
  task_categories: { task: string; category: string };
  relations: { from_id: string; to_id: string; kind: string; created_by: string; at: number };
  links: { holder: string; from_id: string; to_id: string; kind: string; at: number };
  transitions: { id: string; task: string; from_state: string | null; to_state: string; from_sub: string | null; to_sub: string | null; by: string; run: string | null; note: string | null; at: number };
  task_runs: { task: string; run: string; cost_at_start: number };
  history: { task: string; type: string | null; assignee: string | null; board: string; text: string; embedding: unknown; estimate: unknown; actual: unknown; est_time: number | null; act_time: number | null; done_at: number };
  boards: { id: string; owner: string; name: string; paused: boolean; due_soon: number | null };
  board_members: { board: string; actor: string; role: string };
  caps: { key: string; n: number; until: number };
  outbox: { id: string; to_actor: string; task: string; title: string; body: string; at: number; sent: boolean };
  graph_state: { key: string; dirty: boolean; at: number; gen: number };
  moves: { key: string; at: number };
  exec_runs: { id: string; task: string; executor: string; board: string; run: string | null; status: string; trigger: string; batch: string | null; started: number; ended: number | null; spent: number; note: string | null };
  exec_requests: { task: string; executor: string | null; by: string; batch: string | null; at: number };
  series: {
    id: string; owner: string; board: string; name: string; anchor: string; gap: number | null; condition: string | null; check_fn: string | null; fn: string | null; schedule: string | null;
    template: unknown; last_task: string | null; made: number; skipped: number; last_note: string | null; next_at: number | null; stopped: boolean; created: number;
  };
}

export type TasksStore = SystemStore<TasksDb>;
/** The store or one of its transactions: what a step's statements run on. */
export type Db = QueryCreator<TasksDb>;

/** The migrations, in order; ids never change once shipped. Keys are `varchar` (SQL Server indexes no longer text). */
export const tasksMigrations: readonly Migration[] = [
  migration('001-tasks', async (db) => {
    await db.schema.createTable('tasks')
      .addColumn('id', 'varchar(128)', (c) => c.primaryKey())
      .addColumn('board', 'varchar(128)', (c) => c.notNull())
      .addColumn('name', 'varchar(400)', (c) => c.notNull())
      .addColumn('state', 'varchar(16)', (c) => c.notNull())
      .addColumn('type', 'varchar(64)')
      .addColumn('assignee', 'varchar(255)')
      .addColumn('executor', 'varchar(128)')
      .addColumn('priority', 'varchar(16)', (c) => c.notNull())
      .addColumn('due', 'bigint')
      .addColumn('start_at', 'bigint')
      .addColumn('scheduled', 'bigint')
      .addColumn('est_time', 'bigint')
      .addColumn('created', 'bigint', (c) => c.notNull())
      .addColumn('updated', 'bigint', (c) => c.notNull())
      .addColumn('done_at', 'bigint')
      .addColumn('version', 'integer', (c) => c.notNull())
      .addColumn('lease_holder', 'varchar(255)')
      .addColumn('lease_until', 'bigint')
      .addColumn('spent', 'real', (c) => c.notNull().defaultTo(0))
      .addColumn('blocked', t.bool(), (c) => c.notNull().defaultTo(false))
      .addColumn('ready', t.bool(), (c) => c.notNull().defaultTo(false))
      .addColumn('level', 'integer')
      .addColumn('es', 'bigint')
      .addColumn('ef', 'bigint')
      .addColumn('slack', 'bigint')
      .addColumn('critical', t.bool(), (c) => c.notNull().defaultTo(false))
      .addColumn('urgency', 'real', (c) => c.notNull().defaultTo(0))
      .execute();
    await db.schema.createIndex('tasks_board_state').on('tasks').columns(['board', 'state']).execute();
    await db.schema.createIndex('tasks_assignee').on('tasks').columns(['assignee', 'state']).execute();
    await db.schema.createIndex('tasks_ready').on('tasks').columns(['ready', 'urgency']).execute();
    await db.schema.createIndex('tasks_due').on('tasks').column('due').execute();
    await db.schema.createTable('task_categories')
      .addColumn('task', 'varchar(128)', (c) => c.notNull())
      .addColumn('category', 'varchar(64)', (c) => c.notNull())
      .addPrimaryKeyConstraint('task_categories_pk', ['task', 'category'])
      .execute();
    await db.schema.createIndex('task_categories_category').on('task_categories').column('category').execute();
    await db.schema.createTable('relations')
      .addColumn('from_id', 'varchar(128)', (c) => c.notNull())
      .addColumn('to_id', 'varchar(128)', (c) => c.notNull())
      .addColumn('kind', 'varchar(16)', (c) => c.notNull())
      .addColumn('created_by', 'varchar(255)', (c) => c.notNull())
      .addColumn('at', 'bigint', (c) => c.notNull())
      .addPrimaryKeyConstraint('relations_pk', ['from_id', 'to_id', 'kind'])
      .execute();
    await db.schema.createIndex('relations_to').on('relations').columns(['to_id', 'kind']).execute();
    await db.schema.createTable('transitions')
      .addColumn('id', 'varchar(64)', (c) => c.primaryKey())
      .addColumn('task', 'varchar(128)', (c) => c.notNull())
      .addColumn('from_state', 'varchar(16)')
      .addColumn('to_state', 'varchar(16)', (c) => c.notNull())
      .addColumn('by', 'varchar(255)', (c) => c.notNull())
      .addColumn('run', 'varchar(128)')
      .addColumn('note', 'varchar(2000)')
      .addColumn('at', 'bigint', (c) => c.notNull())
      .execute();
    await db.schema.createIndex('transitions_task').on('transitions').columns(['task', 'at']).execute();
    await db.schema.createTable('task_runs')
      .addColumn('task', 'varchar(128)', (c) => c.notNull())
      .addColumn('run', 'varchar(128)', (c) => c.notNull())
      .addColumn('cost_at_start', 'real', (c) => c.notNull())
      .addPrimaryKeyConstraint('task_runs_pk', ['task', 'run'])
      .execute();
    await db.schema.createTable('history')
      .addColumn('task', 'varchar(128)', (c) => c.primaryKey())
      .addColumn('type', 'varchar(64)')
      .addColumn('assignee', 'varchar(255)')
      .addColumn('board', 'varchar(128)', (c) => c.notNull())
      .addColumn('text', db.engine === 'sqlserver' ? sql`nvarchar(max)` : sql`text`, (c) => c.notNull())
      .addColumn('embedding', t.json())
      .addColumn('estimate', t.json(), (c) => c.notNull())
      .addColumn('actual', t.json(), (c) => c.notNull())
      .addColumn('est_time', 'bigint')
      .addColumn('act_time', 'bigint')
      .addColumn('done_at', 'bigint', (c) => c.notNull())
      .execute();
    await db.schema.createIndex('history_type').on('history').columns(['type', 'done_at']).execute();
    await db.schema.createIndex('history_assignee').on('history').columns(['assignee', 'done_at']).execute();
    await db.schema.createTable('boards')
      .addColumn('id', 'varchar(128)', (c) => c.primaryKey())
      .addColumn('owner', 'varchar(255)', (c) => c.notNull())
      .addColumn('name', 'varchar(200)', (c) => c.notNull())
      .addColumn('paused', t.bool(), (c) => c.notNull().defaultTo(false))
      .execute();
    await db.schema.createIndex('boards_owner').on('boards').column('owner').execute();
    await db.schema.createTable('board_members')
      .addColumn('board', 'varchar(128)', (c) => c.notNull())
      .addColumn('actor', 'varchar(255)', (c) => c.notNull())
      .addColumn('role', 'varchar(16)', (c) => c.notNull())
      .addPrimaryKeyConstraint('board_members_pk', ['board', 'actor'])
      .execute();
    await db.schema.createIndex('board_members_actor').on('board_members').column('actor').execute();
    await db.schema.createTable('caps')
      .addColumn('key', 'varchar(255)', (c) => c.primaryKey())
      .addColumn('n', 'integer', (c) => c.notNull())
      .addColumn('until', 'bigint', (c) => c.notNull())
      .execute();
    await db.schema.createTable('outbox')
      .addColumn('id', 'varchar(64)', (c) => c.primaryKey())
      .addColumn('to_actor', 'varchar(255)', (c) => c.notNull())
      .addColumn('task', 'varchar(128)', (c) => c.notNull())
      .addColumn('title', 'varchar(200)', (c) => c.notNull())
      .addColumn('body', 'varchar(400)', (c) => c.notNull())
      .addColumn('at', 'bigint', (c) => c.notNull())
      .addColumn('sent', t.bool(), (c) => c.notNull().defaultTo(false))
      .execute();
    await db.schema.createIndex('outbox_pending').on('outbox').columns(['sent', 'at']).execute();
    await db.schema.createTable('graph_state')
      .addColumn('key', 'varchar(32)', (c) => c.primaryKey())
      .addColumn('dirty', t.bool(), (c) => c.notNull())
      .addColumn('at', 'bigint', (c) => c.notNull())
      .addColumn('gen', 'integer', (c) => c.notNull())
      .execute();
  }),
  // executors' runs, runs asked for, and repeat series (server/exec)
  migration('002-exec', async (db) => {
    await db.schema.createTable('exec_runs')
      .addColumn('id', 'varchar(200)', (c) => c.primaryKey())
      .addColumn('task', 'varchar(128)', (c) => c.notNull())
      .addColumn('executor', 'varchar(128)', (c) => c.notNull())
      .addColumn('board', 'varchar(128)', (c) => c.notNull())
      .addColumn('run', 'varchar(128)')
      .addColumn('status', 'varchar(16)', (c) => c.notNull())
      .addColumn('trigger', 'varchar(16)', (c) => c.notNull())
      .addColumn('batch', 'varchar(64)')
      .addColumn('started', 'bigint', (c) => c.notNull())
      .addColumn('ended', 'bigint')
      .addColumn('spent', 'real', (c) => c.notNull().defaultTo(0))
      .addColumn('note', 'varchar(2000)')
      .execute();
    await db.schema.createIndex('exec_runs_task').on('exec_runs').columns(['task', 'status']).execute();
    await db.schema.createIndex('exec_runs_executor').on('exec_runs').columns(['executor', 'started']).execute();
    await db.schema.createIndex('exec_runs_board').on('exec_runs').column('board').execute();
    await db.schema.createIndex('exec_runs_run').on('exec_runs').column('run').execute();
    await db.schema.createTable('exec_requests')
      .addColumn('task', 'varchar(128)', (c) => c.primaryKey())
      .addColumn('executor', 'varchar(128)')
      .addColumn('by', 'varchar(255)', (c) => c.notNull())
      .addColumn('batch', 'varchar(64)')
      .addColumn('at', 'bigint', (c) => c.notNull())
      .execute();
    await db.schema.createTable('series')
      .addColumn('id', 'varchar(64)', (c) => c.primaryKey())
      .addColumn('owner', 'varchar(255)', (c) => c.notNull())
      .addColumn('board', 'varchar(128)', (c) => c.notNull())
      .addColumn('name', 'varchar(400)', (c) => c.notNull())
      .addColumn('anchor', 'varchar(16)', (c) => c.notNull())
      .addColumn('gap', 'bigint')
      .addColumn('condition', 'varchar(2000)')
      .addColumn('check_fn', 'varchar(255)')
      .addColumn('fn', 'varchar(255)')
      .addColumn('schedule', 'varchar(255)')
      .addColumn('template', t.json(), (c) => c.notNull())
      .addColumn('last_task', 'varchar(128)')
      .addColumn('made', 'integer', (c) => c.notNull())
      .addColumn('skipped', 'integer', (c) => c.notNull())
      .addColumn('last_note', 'varchar(2000)')
      .addColumn('next_at', 'bigint')
      .addColumn('stopped', t.bool(), (c) => c.notNull().defaultTo(false))
      .addColumn('created', 'bigint', (c) => c.notNull())
      .execute();
  }),
  // sub-statuses: a task's (and its grouping key, for filters), and each state change's before and after
  migration('003-sub-status', async (db) => {
    await db.schema.alterTable('tasks').addColumn('sub_status', 'varchar(200)').execute();
    await db.schema.alterTable('tasks').addColumn('sub_key', 'varchar(200)').execute();
    await db.schema.createIndex('tasks_sub_key').on('tasks').columns(['sub_key', 'state']).execute();
    await db.schema.alterTable('transitions').addColumn('from_sub', 'varchar(200)').execute();
    await db.schema.alterTable('transitions').addColumn('to_sub', 'varchar(200)').execute();
  }),
  // relations as record refs: their index by the task holding each, filled from the old table so the graph stands
  // until the records hold them (the old rows are moved into the records at start, then deleted)
  migration('004-links', async (db) => {
    await db.schema.createTable('links')
      .addColumn('holder', 'varchar(128)', (c) => c.notNull())
      .addColumn('from_id', 'varchar(128)', (c) => c.notNull())
      .addColumn('to_id', 'varchar(128)', (c) => c.notNull())
      .addColumn('kind', 'varchar(16)', (c) => c.notNull())
      .addColumn('at', 'bigint', (c) => c.notNull())
      .addPrimaryKeyConstraint('links_pk', ['holder', 'from_id', 'to_id', 'kind'])
      .execute();
    await db.schema.createIndex('links_from').on('links').columns(['from_id', 'kind']).execute();
    await db.schema.createIndex('links_to').on('links').columns(['to_id', 'kind']).execute();
    await db.insertInto('links').columns(['holder', 'from_id', 'to_id', 'kind', 'at'])
      .expression(db.selectFrom('relations').select([sql<string>`case when kind in ('parent', 'blocks') then to_id else from_id end`.as('holder'), 'from_id', 'to_id', 'kind', 'at']))
      .execute();
  }),
  // types and categories as record refs: the index holds their ids (written by the move at start, which `moves` notes
  // as done), and the board's columns and lanes by type look tasks up by it
  migration('005-type-refs', async (db) => {
    await db.schema.createTable('moves')
      .addColumn('key', 'varchar(64)', (c) => c.primaryKey())
      .addColumn('at', 'bigint', (c) => c.notNull())
      .execute();
    await db.schema.createIndex('tasks_type').on('tasks').columns(['type', 'state']).execute();
  }),
  // events: the date scan reads scheduled times by index, and each board's "due soon" window
  migration('006-events', async (db) => {
    await db.schema.createIndex('tasks_scheduled').on('tasks').column('scheduled').execute();
    await db.schema.alterTable('boards').addColumn('due_soon', 'bigint').execute();
  }),
];

const RelationRow = z.object({ from_id: z.string(), to_id: z.string(), kind: z.enum(RELATION_KINDS) });
const CountRow = z.object({ n: z.coerce.number() });
/** A number as an engine gives it back (Postgres sends `bigint` as text). */
const Num = z.coerce.number();
const HistoryDbRow = z.object({
  task: z.string(), type: z.string().nullable(), assignee: z.string().nullable(), text: z.string(),
  embedding: z.array(z.number()).nullable().catch(null), estimate: z.record(z.string(), z.number()).catch({}), actual: z.record(z.string(), z.number()).catch({}),
});
const MemberRow = z.object({ board: z.string(), actor: z.string(), role: z.enum(BOARD_ROLES) });
const TypeTimeRow = z.object({ type: z.string(), avg: z.coerce.number() });
const BoardRow = z.object({ id: z.string(), owner: z.string(), name: z.string(), paused: z.boolean(), due_soon: z.coerce.number().nullable().optional().transform((v) => v ?? null) });
export type BoardRow = z.infer<typeof BoardRow>;
const OutboxRow = z.object({ id: z.string(), to_actor: z.string(), task: z.string(), title: z.string(), body: z.string(), at: z.coerce.number() });
export type OutboxRow = z.infer<typeof OutboxRow>;
const TransitionRow = z.object({ task: z.string(), from_state: z.string().nullable(), to_state: z.string(), from_sub: z.string().nullable(), to_sub: z.string().nullable(), by: z.string(), run: z.string().nullable(), note: z.string().nullable(), at: z.coerce.number() });
export type TransitionRow = z.infer<typeof TransitionRow>;

/** How many ids go in one `in (...)` list (SQL Server takes at most 2100 parameters). */
const CHUNK = 500;

/** Filters on the index (the store side of `tasks/search`, `ready` and `levels`). */
export interface IndexFilter {
  readonly ids?: readonly string[] | undefined;
  readonly boards?: readonly string[] | undefined;
  readonly states?: readonly string[] | undefined;
  readonly types?: readonly string[] | undefined;
  readonly categories?: readonly string[] | undefined;
  readonly assignee?: string | undefined;
  readonly assigneePrefix?: string | undefined;
  readonly unassigned?: boolean | undefined;
  readonly executor?: string | undefined;
  readonly priorities?: readonly string[] | undefined;
  readonly dueBefore?: number | undefined;
  readonly dueAfter?: number | undefined;
  readonly ready?: boolean | undefined;
  readonly blocked?: boolean | undefined;
  readonly critical?: boolean | undefined;
  /** Sub-status keys (`subStatusKey`), any of them. */
  readonly subKeys?: readonly string[] | undefined;
}

/** How `find` sorts. */
export type IndexSort = 'urgency' | 'due' | 'priority' | 'updated' | 'created' | 'name' | 'level' | 'subStatus';

/**
 * What a working-out of the graph flipped, for the events (`server/events.ts graphFlips`): a task that became ready
 * (and whether it was blocked before), one that is no longer blocked but not ready, or a board whose critical path
 * changed (its critical tasks now, and when they finish).
 */
export type GraphFlip =
  | { readonly kind: 'ready'; readonly task: string; readonly wasBlocked: boolean }
  | { readonly kind: 'unblocked'; readonly task: string }
  | { readonly kind: 'critical'; readonly board: string; readonly tasks: string[]; readonly finish: number | undefined };

/** How many flips are kept for the dispatcher at most. */
const MAX_FLIPS = 2000;

/** The tasks system's store tables, one step at a time. */
export class TaskStore {
  readonly db: Db;
  readonly #source: StoreSource;
  /** What the graph's workings-out flipped since the dispatcher last told them (`takeFlips`); the oldest go past 2000. */
  #flips: GraphFlip[] = [];
  /** Keys `markOnce` has seen in this process, so a scan asks the store only for new ones. */
  readonly #marked = new Set<string>();
  #turn: Promise<unknown> = Promise.resolve();
  #graph: Promise<unknown> = Promise.resolve();

  /** Over `ctx.store` (or a test's store): its tables typed by `TasksDb`, whatever the store's own type says. */
  constructor(source: StoreSource) {
    this.#source = source;
    this.db = storeTables<TasksDb>(source);
  }

  /**
   * Run `work` after every graph change before it, so a loop check and its write never interleave with another's.
   * Never call it from inside `work` (it would wait for itself); working the graph out has its own turn (`graphTurn`).
   */
  serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#turn.then(work, work);
    this.#turn = next.catch(() => undefined);
    return next;
  }

  /** Run `work` after any working-out of the graph before it, so two never write the graph's columns at once. */
  graphTurn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#graph.then(work, work);
    this.#graph = next.catch(() => undefined);
    return next;
  }

  /** Run `work` in one transaction. */
  tx<T>(work: (tx: Db) => Promise<T>): Promise<T> {
    return this.#source.transaction().execute((tx) => work(storeTables<TasksDb>(tx)));
  }

  // ── The index ─────────────────────────────────────────────────────────────

  /** Add or replace a task's index row and categories (the graph's columns stay until the next refresh). */
  async putTask(row: IndexInput, categories: readonly string[], db: Db = this.db): Promise<void> {
    const had = await db.selectFrom('tasks').select('id').where('id', '=', row.id).executeTakeFirst();
    if (had === undefined) {
      await db.insertInto('tasks').values({ ...row, lease_holder: null, lease_until: null, spent: 0, blocked: false, ready: false, level: null, es: null, ef: null, slack: null, critical: false, urgency: 0 }).execute();
    } else if (CLOSED_STATES.includes(row.state)) {
      // a finished task leaves the graph: nothing it says about readiness or the schedule stands
      await db.updateTable('tasks').set({ ...row, lease_holder: null, lease_until: null, blocked: false, ready: false, level: null, es: null, ef: null, slack: null, critical: false, urgency: 0 }).where('id', '=', row.id).execute();
    } else {
      await db.updateTable('tasks').set(row).where('id', '=', row.id).execute();
    }
    await db.deleteFrom('task_categories').where('task', '=', row.id).execute();
    if (categories.length > 0) {
      await db.insertInto('task_categories').values([...new Set(categories)].map((category) => ({ task: row.id, category }))).execute();
    }
    await this.markDirty(db);
  }

  /**
   * Forget a task: its row, categories, relations (the ones it held, and the others' links to it, which the hub clears
   * from their records), runs; its history stays (estimates still learn from it).
   */
  async dropTask(id: string, db: Db = this.db): Promise<Relation[]> {
    const relations = await this.relationsTouching([id], undefined, db);
    await db.deleteFrom('tasks').where('id', '=', id).execute();
    await db.deleteFrom('task_categories').where('task', '=', id).execute();
    await db.deleteFrom('links').where((eb) => eb.or([eb('holder', '=', id), eb('from_id', '=', id), eb('to_id', '=', id)])).execute();
    await db.deleteFrom('task_runs').where('task', '=', id).execute();
    await this.markDirty(db);
    return relations;
  }

  /** Index rows by id, in no particular order; missing ids are left out. */
  async rows(ids: readonly string[], db: Db = this.db): Promise<IndexRow[]> {
    const found: IndexRow[] = [];
    for (const part of chunks([...new Set(ids)])) {
      const rows = await db.selectFrom('tasks').selectAll().where('id', 'in', part).execute();
      found.push(...rows.map((row) => IndexRow.parse(row)));
    }
    return found;
  }

  async row(id: string, db: Db = this.db): Promise<IndexRow | undefined> {
    const row = await db.selectFrom('tasks').selectAll().where('id', '=', id).executeTakeFirst();
    return row === undefined ? undefined : IndexRow.parse(row);
  }

  /** The categories of some tasks, by task. */
  async categoriesOf(ids: readonly string[], db: Db = this.db): Promise<Map<string, string[]>> {
    const found = new Map<string, string[]>();
    for (const part of chunks([...new Set(ids)])) {
      const rows = await db.selectFrom('task_categories').selectAll().where('task', 'in', part).execute();
      for (const row of rows) { found.set(row.task, [...(found.get(row.task) ?? []), row.category]); }
    }
    return found;
  }

  /** One page of index rows matching a filter, sorted; `offset` is the cursor. */
  async find(filter: IndexFilter, sort: IndexSort, page: { readonly offset: number; readonly limit: number }): Promise<{ rows: IndexRow[]; more: boolean }> {
    let query = this.db.selectFrom('tasks').selectAll();
    if (filter.ids !== undefined) { query = filter.ids.length === 0 ? query.where(sql<boolean>`1 = 0`) : query.where('id', 'in', [...filter.ids]); }
    if (filter.boards !== undefined) { query = filter.boards.length === 0 ? query.where(sql<boolean>`1 = 0`) : query.where('board', 'in', [...filter.boards]); }
    if (filter.states !== undefined && filter.states.length > 0) { query = query.where('state', 'in', [...filter.states]); }
    if (filter.types !== undefined && filter.types.length > 0) { query = query.where('type', 'in', [...filter.types]); }
    if (filter.priorities !== undefined && filter.priorities.length > 0) { query = query.where('priority', 'in', [...filter.priorities]); }
    if (filter.assignee !== undefined) { query = query.where('assignee', '=', filter.assignee); }
    if (filter.assigneePrefix !== undefined) { query = query.where('assignee', 'like', `${filter.assigneePrefix}%`); }
    if (filter.unassigned === true) { query = query.where('assignee', 'is', null); }
    if (filter.executor !== undefined) { query = query.where('executor', '=', filter.executor); }
    if (filter.dueBefore !== undefined) { query = query.where('due', '<', filter.dueBefore); }
    if (filter.dueAfter !== undefined) { query = query.where('due', '>=', filter.dueAfter); }
    if (filter.ready !== undefined) { query = query.where('ready', '=', filter.ready); }
    if (filter.blocked !== undefined) { query = query.where('blocked', '=', filter.blocked); }
    if (filter.critical !== undefined) { query = query.where('critical', '=', filter.critical); }
    if (filter.subKeys !== undefined && filter.subKeys.length > 0) { query = query.where('sub_key', 'in', [...filter.subKeys]); }
    if (filter.categories !== undefined && filter.categories.length > 0) {
      const categories = [...filter.categories];
      query = query.where('id', 'in', (eb) => eb.selectFrom('task_categories').select('task').where('category', 'in', categories));
    }
    switch (sort) {
      case 'due': query = query.orderBy(sql`case when due is null then 1 else 0 end`).orderBy('due', 'asc'); break;
      case 'priority': query = query.orderBy(sql`case priority when 'urgent' then 0 when 'high' then 1 when 'normal' then 2 when 'low' then 3 else 4 end`).orderBy('urgency', 'desc'); break;
      case 'updated': query = query.orderBy('updated', 'desc'); break;
      case 'created': query = query.orderBy('created', 'desc'); break;
      case 'name': query = query.orderBy('name', 'asc'); break;
      case 'subStatus': query = query.orderBy(sql`case when sub_key is null then 1 else 0 end`).orderBy('sub_key', 'asc').orderBy('urgency', 'desc'); break;
      case 'level': query = query.orderBy(sql`case when level is null then 1 else 0 end`).orderBy('level', 'asc').orderBy('urgency', 'desc'); break;
      case 'urgency': query = query.orderBy('urgency', 'desc'); break;
    }
    // every sort ends on the id, so pages are stable
    const rows = await query.orderBy('id', 'asc').limit(page.limit + 1).offset(page.offset).execute();
    return { rows: rows.slice(0, page.limit).map((row) => IndexRow.parse(row)), more: rows.length > page.limit };
  }

  /** How many undone tasks a board holds. */
  async openOnBoard(board: string): Promise<number> {
    const row = await this.db.selectFrom('tasks').select((eb) => eb.fn.countAll().as('n')).where('board', '=', board).where('state', 'not in', [...CLOSED_STATES]).executeTakeFirst();
    return CountRow.parse(row ?? { n: 0 }).n;
  }

  // ── Relations ─────────────────────────────────────────────────────────────

  /** Relations touching any of the ids (once each, whichever task holds them), optionally only some kinds. */
  async relationsTouching(ids: readonly string[], kinds?: readonly RelationKind[], db: Db = this.db): Promise<Relation[]> {
    const found = new Map<string, Relation>();
    for (const part of chunks([...new Set(ids)])) {
      let query = db.selectFrom('links').select(['from_id', 'to_id', 'kind']).where((eb) => eb.or([eb('from_id', 'in', part), eb('to_id', 'in', part)]));
      if (kinds !== undefined) { query = query.where('kind', 'in', [...kinds]); }
      for (const row of await query.execute()) {
        const parsed = RelationRow.parse(row);
        found.set(`${parsed.from_id}\n${parsed.to_id}\n${parsed.kind}`, { from: parsed.from_id, to: parsed.to_id, kind: parsed.kind });
      }
    }
    return [...found.values()];
  }

  /** Every ordering relation (parent and blocks), once each: the graph the loop check and the levels read. */
  async orderingRelations(db: Db = this.db): Promise<Relation[]> {
    const rows = await db.selectFrom('links').select(['from_id', 'to_id', 'kind']).distinct().where('kind', 'in', [...ORDERING_KINDS]).execute();
    return rows.map((row) => RelationRow.parse(row)).map((row) => ({ from: row.from_id, to: row.to_id, kind: row.kind }));
  }

  /** How many relations a task has. */
  async relationCount(id: string, db: Db = this.db): Promise<number> {
    return (await this.relationsTouching([id], undefined, db)).length;
  }

  /** The relations a task's record holds, as indexed. */
  async heldBy(holder: string, db: Db = this.db): Promise<Relation[]> {
    const rows = await db.selectFrom('links').select(['from_id', 'to_id', 'kind']).where('holder', '=', holder).execute();
    return rows.map((row) => RelationRow.parse(row)).map((row) => ({ from: row.from_id, to: row.to_id, kind: row.kind }));
  }

  /**
   * Index the relations a task's record holds (`links.ts linksOf`), replacing what it held before; the graph is stale
   * when they changed. Returns whether they did.
   */
  async putLinks(holder: string, relations: readonly Relation[], at: number, db: Db = this.db): Promise<boolean> {
    const want = new Map(relations.map(normalRelation).map((r) => [`${r.from}\n${r.to}\n${r.kind}`, r]));
    const had = new Map((await this.heldBy(holder, db)).map((r) => [`${r.from}\n${r.to}\n${r.kind}`, r]));
    const gone = [...had].filter(([key]) => !want.has(key)).map(([, r]) => r);
    const added = [...want].filter(([key]) => !had.has(key)).map(([, r]) => r);
    for (const r of gone) {
      await db.deleteFrom('links').where('holder', '=', holder).where('from_id', '=', r.from).where('to_id', '=', r.to).where('kind', '=', r.kind).execute();
    }
    if (added.length > 0) {
      await db.insertInto('links').values(added.map((r) => ({ holder, from_id: r.from, to_id: r.to, kind: r.kind, at }))).execute();
    }
    const changed = gone.length > 0 || added.length > 0;
    if (changed) { await this.markDirty(db); }
    return changed;
  }

  /** The relations still in the old table (before they were record refs), oldest first. */
  async legacyRelations(db: Db = this.db): Promise<Relation[]> {
    const rows = await db.selectFrom('relations').select(['from_id', 'to_id', 'kind']).orderBy('at').execute();
    return rows.map((row) => RelationRow.parse(row)).map((row) => ({ from: row.from_id, to: row.to_id, kind: row.kind }));
  }

  /** Forget relations of the old table (moved into the records, or naming a task that is gone). */
  async dropLegacy(relations: readonly Relation[], db: Db = this.db): Promise<void> {
    for (const r of relations) {
      await db.deleteFrom('relations').where('from_id', '=', r.from).where('to_id', '=', r.to).where('kind', '=', r.kind).execute();
    }
  }

  // ── States, claims and runs ───────────────────────────────────────────────

  /** Record a state change (`fromSub` and `toSub`: the sub-status before and after, when either was set). */
  async addTransition(input: { task: string; from: string | undefined; to: string; fromSub?: string | undefined; toSub?: string | undefined; by: string; run: string | undefined; note: string | undefined; at: number }, db: Db = this.db): Promise<void> {
    await db.insertInto('transitions').values({
      id: crypto.randomUUID(), task: input.task, from_state: input.from ?? null, to_state: input.to, from_sub: input.fromSub ?? null, to_sub: input.toSub ?? null, by: input.by, run: input.run ?? null, note: input.note === undefined ? null : input.note.slice(0, 2000), at: input.at,
    }).execute();
  }

  /** A task's state changes, oldest first. */
  async transitions(task: string): Promise<TransitionRow[]> {
    const rows = await this.db.selectFrom('transitions').selectAll().where('task', '=', task).orderBy('at').execute();
    return rows.map((row) => TransitionRow.parse(row));
  }

  /**
   * Take a task's lease for `holder` until `until`: won when nobody holds it, the lease ran out, or the holder already
   * has it. One update, so two claimers can't both win.
   */
  async takeLease(id: string, holder: string, until: number, now: number, db: Db = this.db): Promise<boolean> {
    const result = await db.updateTable('tasks').set({ lease_holder: holder, lease_until: until })
      .where('id', '=', id)
      .where((eb) => eb.or([eb('lease_holder', 'is', null), eb('lease_until', '<', now), eb('lease_holder', '=', holder)]))
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }

  async dropLease(id: string, db: Db = this.db): Promise<void> {
    await db.updateTable('tasks').set({ lease_holder: null, lease_until: null }).where('id', '=', id).execute();
  }

  /** Active tasks whose lease ran out: they go back to open. */
  async lapsed(now: number): Promise<IndexRow[]> {
    const rows = await this.db.selectFrom('tasks').selectAll().where('state', '=', 'active').where('lease_until', 'is not', null).where('lease_until', '<', now).limit(100).execute();
    return rows.map((row) => IndexRow.parse(row));
  }

  /** Whether a claim ran out between `since` and `now` (the cached graph then has a task ready again). */
  async lapsedSince(since: number, now: number): Promise<boolean> {
    const row = await this.db.selectFrom('tasks').select('id').where('state', '=', 'active').where('lease_until', '>=', since).where('lease_until', '<', now).limit(1).executeTakeFirst();
    return row !== undefined;
  }

  async addRun(task: string, run: string, costAtStart: number, db: Db = this.db): Promise<void> {
    const had = await db.selectFrom('task_runs').select('run').where('task', '=', task).where('run', '=', run).executeTakeFirst();
    if (had === undefined) { await db.insertInto('task_runs').values({ task, run, cost_at_start: costAtStart }).execute(); }
  }

  async runsOf(task: string, db: Db = this.db): Promise<Array<{ run: string; costAtStart: number }>> {
    const rows = await db.selectFrom('task_runs').select(['run', 'cost_at_start']).where('task', '=', task).execute();
    return rows.map((row) => ({ run: row.run, costAtStart: Num.parse(row.cost_at_start) }));
  }

  async setSpent(task: string, spent: number, db: Db = this.db): Promise<void> {
    await db.updateTable('tasks').set({ spent }).where('id', '=', task).execute();
  }

  // ── History ───────────────────────────────────────────────────────────────

  async addHistory(row: { task: string; type: string | undefined; assignee: string | undefined; board: string; text: string; embedding: readonly number[] | undefined; estimate: Record<string, number>; actual: Record<string, number>; doneAt: number }, db: Db = this.db): Promise<void> {
    await db.deleteFrom('history').where('task', '=', row.task).execute();
    await db.insertInto('history').values({
      task: row.task, type: row.type ?? null, assignee: row.assignee ?? null, board: row.board, text: row.text, embedding: row.embedding === undefined ? null : [...row.embedding],
      estimate: row.estimate, actual: row.actual, est_time: row.estimate['time'] ?? null, act_time: row.actual['time'] ?? null, done_at: row.doneAt,
    }).execute();
  }

  /**
   * The history rows a suggestion compares: the newest of the same type, the newest of the same assignee, and the
   * newest of all (for wording alone), at most `limit` each, never the whole history.
   */
  async historyFor(input: { type?: string | undefined; assignee?: string | undefined; limit: number }): Promise<HistoryRow[]> {
    const found = new Map<string, HistoryRow>();
    const base = () => this.db.selectFrom('history').select(['task', 'type', 'assignee', 'text', 'embedding', 'estimate', 'actual']).orderBy('done_at', 'desc').limit(input.limit);
    const batches = [
      input.type === undefined ? [] : await base().where('type', '=', input.type).execute(),
      input.assignee === undefined ? [] : await base().where('assignee', '=', input.assignee).execute(),
      await base().execute(),
    ];
    for (const row of batches.flat()) {
      const parsed = HistoryDbRow.parse(row);
      found.set(parsed.task, { task: parsed.task, type: parsed.type ?? undefined, assignee: parsed.assignee ?? undefined, text: parsed.text, embedding: parsed.embedding ?? undefined, estimate: parsed.estimate, actual: parsed.actual });
    }
    return [...found.values()];
  }

  /** The usual actual time of each type's finished tasks (its mean), the critical path's stand-in for a missing estimate. */
  async typeTimes(): Promise<Map<string, number>> {
    const rows = await this.db.selectFrom('history').select(['type', (eb) => eb.fn.avg('act_time').as('avg')]).where('type', 'is not', null).where('act_time', 'is not', null).groupBy('type').execute();
    const found = new Map<string, number>();
    for (const row of rows.map((r) => TypeTimeRow.parse(r))) { found.set(row.type, row.avg); }
    return found;
  }

  /**
   * The history's type keys (rows kept from before types were refs) as ids, each resolved for its row's board by `idOf`;
   * a key that names nothing is cleared. How many rows changed.
   */
  async historyTypesToIds(idOf: (key: string, board: string) => string | undefined, db: Db = this.db): Promise<number> {
    const pairs = await db.selectFrom('history').select(['type', 'board']).distinct().where('type', 'is not', null).execute();
    let changed = 0;
    for (const pair of pairs) {
      if (pair.type === null || !/^[a-z0-9][a-z0-9-]*$/.test(pair.type)) { continue; }
      const result = await db.updateTable('history').set({ type: idOf(pair.type, pair.board) ?? null }).where('type', '=', pair.type).where('board', '=', pair.board).executeTakeFirst();
      changed += Number(result.numUpdatedRows);
    }
    return changed;
  }

  // ── One-time moves ────────────────────────────────────────────────────────

  /** Whether a one-time move was done. */
  async moveDone(key: string, db: Db = this.db): Promise<boolean> {
    return (await db.selectFrom('moves').select('key').where('key', '=', key).executeTakeFirst()) !== undefined;
  }

  /** Note a one-time move as done. */
  async markMove(key: string, at: number, db: Db = this.db): Promise<void> {
    if (await this.moveDone(key, db)) { return; }
    await db.insertInto('moves').values({ key, at }).execute();
  }

  /** The tasks whose index names a type or a category (their ids), for a removal that clears them from the records. */
  async tasksNaming(kind: 'type' | 'category', id: string, db: Db = this.db): Promise<string[]> {
    const rows = kind === 'type'
      ? await db.selectFrom('tasks').select('id').where('type', '=', id).execute()
      : await db.selectFrom('task_categories').select('task as id').where('category', '=', id).execute();
    return rows.map((row) => row.id);
  }

  /** The tasks assigned to one assignee key (`player:rec_1`), for a removal of the player. */
  async tasksAssigned(assignee: string, db: Db = this.db): Promise<string[]> {
    return (await db.selectFrom('tasks').select('id').where('assignee', '=', assignee).execute()).map((row) => row.id);
  }

  // ── Boards ────────────────────────────────────────────────────────────────

  async putBoard(board: BoardRow, members: ReadonlyArray<{ actor: string; role: BoardRole }>, db: Db = this.db): Promise<void> {
    await db.deleteFrom('boards').where('id', '=', board.id).execute();
    await db.insertInto('boards').values(board).execute();
    await db.deleteFrom('board_members').where('board', '=', board.id).execute();
    const unique = new Map(members.map((member) => [member.actor, member.role]));
    if (unique.size > 0) { await db.insertInto('board_members').values([...unique].map(([actor, role]) => ({ board: board.id, actor, role }))).execute(); }
  }

  async dropBoard(id: string, db: Db = this.db): Promise<void> {
    await db.deleteFrom('boards').where('id', '=', id).execute();
    await db.deleteFrom('board_members').where('board', '=', id).execute();
  }

  async board(id: string): Promise<BoardRow | undefined> {
    const row = await this.db.selectFrom('boards').selectAll().where('id', '=', id).executeTakeFirst();
    return row === undefined ? undefined : BoardRow.parse(row);
  }

  /** The boards an actor (or one of their groups) owns or is on, with the roles that apply. */
  async boardsOf(actors: readonly string[]): Promise<Array<{ board: BoardRow; roles: BoardRole[]; owner: boolean }>> {
    const owned = await this.db.selectFrom('boards').selectAll().where('owner', 'in', [...actors]).execute();
    const memberships = (await this.db.selectFrom('board_members').selectAll().where('actor', 'in', [...actors]).execute()).map((row) => MemberRow.parse(row));
    const others = memberships.length === 0 ? [] : await this.db.selectFrom('boards').selectAll().where('id', 'in', memberships.map((m) => m.board)).execute();
    const found = new Map<string, { board: BoardRow; roles: BoardRole[]; owner: boolean }>();
    for (const row of owned) { const board = BoardRow.parse(row); found.set(board.id, { board, roles: ['admin'], owner: true }); }
    for (const row of others) {
      const board = BoardRow.parse(row);
      const roles = memberships.filter((m) => m.board === board.id).map((m) => m.role);
      const had = found.get(board.id);
      found.set(board.id, had === undefined ? { board, roles, owner: false } : { ...had, roles: [...had.roles, ...roles] });
    }
    return [...found.values()];
  }

  /** The roles some actors have on one board (its owner is an admin). */
  async rolesOn(board: string, actors: readonly string[]): Promise<{ board: BoardRow | undefined; roles: BoardRole[] }> {
    const found = await this.board(board);
    if (found === undefined) { return { board: undefined, roles: [] }; }
    const roles: BoardRole[] = actors.includes(found.owner) ? ['admin'] : [];
    const rows = await this.db.selectFrom('board_members').selectAll().where('board', '=', board).where('actor', 'in', [...actors]).execute();
    roles.push(...rows.map((row) => MemberRow.parse(row).role));
    return { board: found, roles };
  }

  // ── Caps and the outbox ───────────────────────────────────────────────────

  /** Add `by` to a counter that resets at `until`; the count after. */
  async bump(key: string, by: number, until: number, now: number): Promise<number> {
    return this.tx(async (tx) => {
      const row = await tx.selectFrom('caps').selectAll().where('key', '=', key).executeTakeFirst();
      if (row === undefined || Num.parse(row.until) <= now) {
        await tx.deleteFrom('caps').where('key', '=', key).execute();
        await tx.insertInto('caps').values({ key, n: by, until }).execute();
        return by;
      }
      const n = Num.parse(row.n) + by;
      await tx.updateTable('caps').set({ n }).where('key', '=', key).execute();
      return n;
    });
  }

  /** A counter's value now (0 when it reset). */
  async count(key: string, now: number): Promise<number> {
    const row = await this.db.selectFrom('caps').selectAll().where('key', '=', key).executeTakeFirst();
    return row === undefined || Num.parse(row.until) <= now ? 0 : Num.parse(row.n);
  }

  async addNotice(notice: Omit<OutboxRow, 'id'>, db: Db = this.db): Promise<void> {
    await db.insertInto('outbox').values({ id: crypto.randomUUID(), ...notice, title: notice.title.slice(0, 200), body: notice.body.slice(0, 400), sent: false }).execute();
  }

  /** Notices not yet delivered, oldest first. */
  async pendingNotices(limit = 100): Promise<OutboxRow[]> {
    const rows = await this.db.selectFrom('outbox').selectAll().where('sent', '=', false).orderBy('at').limit(limit).execute();
    return rows.map((row) => OutboxRow.parse(row));
  }

  async markSent(id: string): Promise<void> {
    await this.db.updateTable('outbox').set({ sent: true }).where('id', '=', id).execute();
  }

  // ── The cached graph ──────────────────────────────────────────────────────

  /** The graph is stale: counted up, so a working-out that read it before this change never marks it fresh. */
  async markDirty(db: Db = this.db): Promise<void> {
    const result = await db.updateTable('graph_state').set((eb) => ({ dirty: true, gen: eb('gen', '+', 1) })).where('key', '=', 'graph').executeTakeFirst();
    if (Number(result.numUpdatedRows) === 0) { await db.insertInto('graph_state').values({ key: 'graph', dirty: true, at: 0, gen: 1 }).execute(); }
  }

  /** Whether the graph's columns need working out again, when they last were, and the change count it was read at. */
  async graphState(): Promise<{ dirty: boolean; at: number; gen: number }> {
    const row = await this.db.selectFrom('graph_state').selectAll().where('key', '=', 'graph').executeTakeFirst();
    return row === undefined ? { dirty: true, at: 0, gen: 0 } : { dirty: row.dirty, at: Num.parse(row.at), gen: Num.parse(row.gen) };
  }

  /**
   * What the graph needs: every undone task, every task an ordering relation touches (done ones too, so a done
   * blocker reads as done), and the ordering relations. Index rows only, never records.
   */
  async graphInput(): Promise<{ rows: IndexRow[]; relations: Relation[] }> {
    const relations = await this.orderingRelations();
    const undone = (await this.db.selectFrom('tasks').selectAll().where('state', 'not in', [...CLOSED_STATES]).execute()).map((row) => IndexRow.parse(row));
    const have = new Set(undone.map((row) => row.id));
    const more = new Set<string>();
    for (const relation of relations) {
      if (!have.has(relation.from)) { more.add(relation.from); }
      if (!have.has(relation.to)) { more.add(relation.to); }
    }
    return { rows: [...undone, ...await this.rows([...more])], relations };
  }

  /** Write the graph's columns back (only rows that changed) and mark the graph fresh; what flipped is kept (`takeFlips`). */
  async writeGraph(columns: ReadonlyMap<string, GraphColumns>, before: ReadonlyMap<string, IndexRow>, at: number, gen: number): Promise<void> {
    await this.tx(async (tx) => {
      for (const [id, next] of columns) {
        const had = before.get(id);
        if (had !== undefined && sameGraph(had, next)) { continue; }
        await tx.updateTable('tasks').set(next).where('id', '=', id).execute();
      }
      // fresh only if nothing changed since it was read; else the next read works it out again
      await tx.updateTable('graph_state').set({ dirty: false, at }).where('key', '=', 'graph').where('gen', '=', gen).execute();
    });
    this.#keepFlips(graphFlips(columns, before));
  }

  #keepFlips(flips: readonly GraphFlip[]): void {
    if (flips.length === 0) { return; }
    this.#flips.push(...flips);
    if (this.#flips.length > MAX_FLIPS) { this.#flips = this.#flips.slice(-MAX_FLIPS); }
  }

  /** What the graph flipped since the last call, oldest first (the dispatcher tells them as events). */
  takeFlips(): GraphFlip[] {
    const flips = this.#flips;
    this.#flips = [];
    return flips;
  }

  // ── The date scan ─────────────────────────────────────────────────────────

  /** Tasks not done or cancelled whose due date or scheduled time is within [from, to], soonest first (at most 2000). */
  async datesBetween(column: 'due' | 'scheduled', from: number, to: number): Promise<IndexRow[]> {
    const rows = await this.db.selectFrom('tasks').selectAll()
      .where(column, 'is not', null).where(column, '>=', from).where(column, '<=', to).where('state', 'not in', [...CLOSED_STATES])
      .orderBy(column, 'asc').limit(2000).execute();
    return rows.map((row) => IndexRow.parse(row));
  }

  /** The "due soon" windows boards set (ms). */
  async dueSoonWindows(): Promise<number[]> {
    const rows = await this.db.selectFrom('boards').select('due_soon').where('due_soon', 'is not', null).execute();
    return rows.flatMap((row) => (row.due_soon === null ? [] : [Num.parse(row.due_soon)]));
  }

  /** A board's "due soon" window (ms), when it sets one. */
  async dueSoonOf(board: string): Promise<number | undefined> {
    const row = await this.db.selectFrom('boards').select('due_soon').where('id', '=', board).executeTakeFirst();
    return row?.due_soon === null || row?.due_soon === undefined ? undefined : Num.parse(row.due_soon);
  }

  /**
   * Note a key once (kept until `until`): true the first time, false while it is kept. The scan's way to tell each
   * date once; a key seen in this process isn't asked of the store again.
   */
  async markOnce(key: string, until: number, now: number): Promise<boolean> {
    if (this.#marked.has(key)) { return false; }
    const first = await this.bump(key, 1, until, now) === 1;
    if (this.#marked.size >= 50_000) { this.#marked.clear(); }
    this.#marked.add(key);
    return first;
  }

  /** Clear counters and marks whose time is over. */
  async pruneCaps(now: number): Promise<void> {
    await this.db.deleteFrom('caps').where('until', '<', now).execute();
  }
}

/** What a working-out flipped: ready, unblocked, and each board's critical tasks when they changed. */
function graphFlips(columns: ReadonlyMap<string, GraphColumns>, before: ReadonlyMap<string, IndexRow>): GraphFlip[] {
  const flips: GraphFlip[] = [];
  const boards = new Set<string>();
  for (const [id, next] of columns) {
    const had = before.get(id);
    if (had === undefined) { continue; }
    if (next.ready && !had.ready) { flips.push({ kind: 'ready', task: id, wasBlocked: had.blocked }); }
    else if (!next.blocked && had.blocked && !next.ready && !CLOSED_STATES.includes(had.state)) { flips.push({ kind: 'unblocked', task: id }); }
    if (next.critical !== had.critical) { boards.add(had.board); }
  }
  for (const board of boards) {
    const critical = [...columns].filter(([id, next]) => next.critical && before.get(id)?.board === board);
    const finish = critical.reduce<number | undefined>((latest, [, next]) => (next.ef === null ? latest : Math.max(latest ?? next.ef, next.ef)), undefined);
    flips.push({ kind: 'critical', board, tasks: critical.map(([id]) => id), finish });
  }
  return flips;
}

function sameGraph(a: GraphColumns, b: GraphColumns): boolean {
  return a.blocked === b.blocked && a.ready === b.ready && a.level === b.level && a.es === b.es && a.ef === b.ef && a.slack === b.slack && a.critical === b.critical && a.urgency === b.urgency;
}

function chunks<T>(items: readonly T[]): T[][] {
  const parts: T[][] = [];
  for (let i = 0; i < items.length; i += CHUNK) { parts.push(items.slice(i, i + CHUNK)); }
  return parts;
}
