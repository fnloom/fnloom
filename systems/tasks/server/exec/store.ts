/**
 * The executor tables of the tasks store (migration `002-exec`):
 *
 * - `exec_runs`: every run an executor was started for, by the key it was started with: its task, executor, board,
 *   the hub's run id once known, how it is going (`starting`, `running`, `sent` for a chat or session that works on its
 *   own, then `done`, `failed`, `cancelled` or `refused`), what started it (`ready`, `request`, `scheduled`, `level`),
 *   the level run it belongs to (`batch`), and what it spent. Runs per day, how many at once and a board's spend are
 *   counted here.
 * - `exec_requests`: runs asked for (`tasks/run`, `tasks/run_level`) that the dispatcher has not started yet.
 * - `series`: repeat series: the template, the anchor (`calendar` or `after-done`), the optional condition and check
 *   fn, the saved fns behind it, the last task made, and the skips noted.
 */
import { z } from 'zod';
import { EXEC_TRIGGERS } from '../../shared/events.ts';
import type { Db, TaskStore } from '../store.ts';

const Num = z.coerce.number();
const Bool = z.union([z.boolean(), z.number()]).transform((v) => v === true || v === 1);

export const EXEC_STATUSES = ['starting', 'running', 'sent', 'done', 'failed', 'cancelled', 'refused'] as const;
export type ExecStatus = (typeof EXEC_STATUSES)[number];
/** Statuses of a run still going: they count against "how many at once". */
export const LIVE_STATUSES: readonly ExecStatus[] = ['starting', 'running'];
export { EXEC_TRIGGERS };
export type ExecTrigger = (typeof EXEC_TRIGGERS)[number];

export const ExecRunRow = z.object({
  id: z.string(), task: z.string(), executor: z.string(), board: z.string(), run: z.string().nullable(),
  status: z.enum(EXEC_STATUSES), trigger: z.enum(EXEC_TRIGGERS), batch: z.string().nullable(),
  started: Num, ended: Num.nullable(), spent: Num, note: z.string().nullable(),
});
export type ExecRunRow = z.infer<typeof ExecRunRow>;

export const RequestRow = z.object({ task: z.string(), executor: z.string().nullable(), by: z.string(), batch: z.string().nullable(), at: Num });
export type RequestRow = z.infer<typeof RequestRow>;

export const SERIES_ANCHORS = ['calendar', 'after-done'] as const;
export const SeriesRow = z.object({
  id: z.string(), owner: z.string(), board: z.string(), name: z.string(), anchor: z.enum(SERIES_ANCHORS),
  gap: Num.nullable(), condition: z.string().nullable(), check_fn: z.string().nullable(), fn: z.string().nullable(), schedule: z.string().nullable(),
  template: z.unknown(), last_task: z.string().nullable(), made: Num, skipped: Num, last_note: z.string().nullable(),
  next_at: Num.nullable(), stopped: Bool, created: Num,
});
export type SeriesRow = z.infer<typeof SeriesRow>;

const CountRow = z.object({ n: Num });
const SumRow = z.object({ n: Num.nullable() });

/** The executor tables, over the task store's database. */
export class ExecStore {
  readonly #tasks: TaskStore;

  constructor(tasks: TaskStore) {
    this.#tasks = tasks;
  }

  get db(): Db { return this.#tasks.db; }

  // ── Runs ──────────────────────────────────────────────────────────────────

  async addRun(row: Omit<ExecRunRow, 'ended' | 'spent' | 'note'> & { note?: string | null }): Promise<void> {
    await this.db.insertInto('exec_runs').values({ ...row, ended: null, spent: 0, note: row.note ?? null }).execute();
  }

  async run(id: string): Promise<ExecRunRow | undefined> {
    const row = await this.db.selectFrom('exec_runs').selectAll().where('id', '=', id).executeTakeFirst();
    return row === undefined ? undefined : ExecRunRow.parse(row);
  }

  async runByHubRun(run: string): Promise<ExecRunRow | undefined> {
    const row = await this.db.selectFrom('exec_runs').selectAll().where('run', '=', run).executeTakeFirst();
    return row === undefined ? undefined : ExecRunRow.parse(row);
  }

  async update(id: string, change: Partial<Pick<ExecRunRow, 'run' | 'status' | 'ended' | 'spent' | 'note'>>): Promise<void> {
    await this.db.updateTable('exec_runs').set({ ...change, ...(change.note === undefined || change.note === null ? {} : { note: change.note.slice(0, 2000) }) }).where('id', '=', id).execute();
  }

  /** The runs of a task, newest first. */
  async runsOfTask(task: string): Promise<ExecRunRow[]> {
    const rows = await this.db.selectFrom('exec_runs').selectAll().where('task', '=', task).orderBy('started', 'desc').execute();
    return rows.map((row) => ExecRunRow.parse(row));
  }

  /** A run of the task still going or sent (a task is never started twice at once). */
  async liveOn(task: string): Promise<ExecRunRow | undefined> {
    const row = await this.db.selectFrom('exec_runs').selectAll().where('task', '=', task).where('status', 'in', [...LIVE_STATUSES, 'sent']).orderBy('started', 'desc').executeTakeFirst();
    return row === undefined ? undefined : ExecRunRow.parse(row);
  }

  /** The runs of a level run. */
  async batch(batch: string): Promise<ExecRunRow[]> {
    const rows = await this.db.selectFrom('exec_runs').selectAll().where('batch', '=', batch).execute();
    return rows.map((row) => ExecRunRow.parse(row));
  }

  /** Runs an executor started since a time (its runs per day). */
  async startedSince(executor: string, since: number): Promise<number> {
    const row = await this.db.selectFrom('exec_runs').select((eb) => eb.fn.countAll().as('n')).where('executor', '=', executor).where('started', '>=', since).where('status', '!=', 'refused').executeTakeFirst();
    return CountRow.parse(row ?? { n: 0 }).n;
  }

  /** An executor's runs going now. */
  async live(executor: string): Promise<number> {
    const row = await this.db.selectFrom('exec_runs').select((eb) => eb.fn.countAll().as('n')).where('executor', '=', executor).where('status', 'in', [...LIVE_STATUSES]).executeTakeFirst();
    return CountRow.parse(row ?? { n: 0 }).n;
  }

  /** What executors' runs have spent on a board. */
  async boardSpent(board: string): Promise<number> {
    const row = await this.db.selectFrom('exec_runs').select((eb) => eb.fn.sum('spent').as('n')).where('board', '=', board).executeTakeFirst();
    return SumRow.parse(row ?? { n: 0 }).n ?? 0;
  }

  /** Runs going for longer than `before` (the dispatcher asks the hub how they ended). */
  async stale(before: number): Promise<ExecRunRow[]> {
    const rows = await this.db.selectFrom('exec_runs').selectAll().where('status', 'in', [...LIVE_STATUSES]).where('started', '<', before).limit(50).execute();
    return rows.map((row) => ExecRunRow.parse(row));
  }

  // ── Requests ──────────────────────────────────────────────────────────────

  async request(row: RequestRow): Promise<void> {
    await this.db.deleteFrom('exec_requests').where('task', '=', row.task).execute();
    await this.db.insertInto('exec_requests').values(row).execute();
  }

  async requests(limit = 100): Promise<RequestRow[]> {
    const rows = await this.db.selectFrom('exec_requests').selectAll().orderBy('at').limit(limit).execute();
    return rows.map((row) => RequestRow.parse(row));
  }

  async dropRequest(task: string): Promise<void> {
    await this.db.deleteFrom('exec_requests').where('task', '=', task).execute();
  }

  // ── Series ────────────────────────────────────────────────────────────────

  async putSeries(row: SeriesRow): Promise<void> {
    await this.db.deleteFrom('series').where('id', '=', row.id).execute();
    await this.db.insertInto('series').values({ ...row, template: row.template ?? {} }).execute();
  }

  async series(id: string): Promise<SeriesRow | undefined> {
    const row = await this.db.selectFrom('series').selectAll().where('id', '=', id).executeTakeFirst();
    return row === undefined ? undefined : SeriesRow.parse(row);
  }

  async seriesOf(owner: string | undefined): Promise<SeriesRow[]> {
    let query = this.db.selectFrom('series').selectAll().orderBy('created');
    if (owner !== undefined) { query = query.where('owner', '=', owner); }
    return (await query.limit(500).execute()).map((row) => SeriesRow.parse(row));
  }

  /** The series whose last task this is. */
  async seriesOfTask(task: string): Promise<SeriesRow | undefined> {
    const row = await this.db.selectFrom('series').selectAll().where('last_task', '=', task).executeTakeFirst();
    return row === undefined ? undefined : SeriesRow.parse(row);
  }

  async updateSeries(id: string, change: Partial<Omit<SeriesRow, 'id'>>): Promise<void> {
    await this.db.updateTable('series').set(change).where('id', '=', id).execute();
  }

  /** After-done series whose next task is due to be made. */
  async seriesDue(now: number): Promise<SeriesRow[]> {
    const rows = await this.db.selectFrom('series').selectAll().where('stopped', '=', false).where('next_at', 'is not', null).where('next_at', '<=', now).limit(50).execute();
    return rows.map((row) => SeriesRow.parse(row));
  }
}

const execStores = new WeakMap<TaskStore, ExecStore>();

/** The executor tables of a task store (one per store). */
export function execOf(tasks: TaskStore): ExecStore {
  let found = execStores.get(tasks);
  if (found === undefined) { found = new ExecStore(tasks); execStores.set(tasks, found); }
  return found;
}
