/**
 * The dispatcher: the tasks system's own loop (in its system context, from `lifecycle.started`), which starts
 * executors' runs and keeps the rest moving between fn calls:
 *
 * - **Triggers** (decided: the executor's own setting): `when-ready` starts a run for a ready task of the executor;
 *   `at-scheduled-time` for a ready task whose scheduled time has come; `on-request` only when asked (`tasks/run`,
 *   `tasks/run_level`, kept in `exec_requests`). A request waits while the executor is at its limits (how many at once,
 *   runs per day) and is refused, with the owner told, when something must change first (switched off, board paused,
 *   the board's spend cap reached, a target the admin no longer allows).
 * - **Starting**: `ctx.runs.start` of the executor's saved fn, as its owner, with the task, a key per attempt (so a
 *   doubled start is one run) and the executor's spend per run as `maxSpend`. Each start is a row in `exec_runs`.
 * - **Settling**: the hub's `run` events end a row the run itself did not (cancelled before it began, an approval
 *   declined), and wake whoever waits for it (`tasks/run_level`).
 * - **Lapsed claims**: an active task whose lease ran out goes back to open, so another can take it.
 * - **Repeats** done "after the last one" are made when their time comes (`series.ts`).
 * - **Notices** for other people (the outbox) go out through the hub, only to people on the task's board.
 *
 * It runs every few seconds and whenever a fn changes something it should act on (`nudge`). Nothing here holds a
 * run's context: every write is as the system, every start as the executor's owner.
 */
import { ActorId } from '@fnloom/core';
import type { KindFn, OwnOf, SystemCtx, SystemStore } from '@fnloom/sdk';
import { stored, tasks, type ExecutorPayload, type LimitsInput, type TasksContract } from '../../shared/index.ts';
import { isClosed } from '../../shared/states.ts';
import { subStatusAfterMove } from '../../shared/styles.ts';
import type { ExecutorValue, TaskValue } from '../../shared/types.ts';
import type { TaskEdition } from '../access.ts';
import { refreshGraph } from '../graph.ts';
import { indexTask } from '../records.ts';
import { taskStoreOf, withSubStatus } from '../service.ts';
import { limitsOf } from '../../shared/index.ts';
import type { TaskStore, TasksDb } from '../store.ts';
import { saveTaskRecord } from '../typerefs.ts';
import { claimLapsed, emit, graphFlips, scanDates, SCAN_EVERY } from '../events.ts';
import { blocker } from './limits.ts';
import { execOf, type ExecRunRow, type ExecStore, type ExecTrigger } from './store.ts';
import { startDueSeries } from './series.ts';

const { Board, Executor, Task } = stored;

type Own = OwnOf<TasksContract['defs'], TasksDb>;
export type TasksSystemCtx = SystemCtx<LimitsInput, Own>;
type ExecutorFn = KindFn<TasksContract['kinds']['executor']>;

/** How often the loop runs by itself. */
export const TICK_EVERY = 15_000;
/** A task whose automatic run just ended isn't started again by itself for this long. */
export const AUTO_BACKOFF = 10 * 60_000;
/** Run statuses that end a run. */
const SETTLED = new Set(['done', 'failed', 'cancelled', 'invalid-input', 'undone']);

/** What the dispatcher is built from. */
export interface DispatcherDeps {
  readonly clock: () => number;
  readonly edition: TaskEdition;
}

/** The tasks system's loop. */
export class Dispatcher {
  readonly #deps: DispatcherDeps;
  #ctx: TasksSystemCtx | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #running: Promise<void> | undefined;
  #again = false;
  #soon: ReturnType<typeof setTimeout> | undefined;
  /** When the date scan last ran (it runs at most once a minute), and when the store's old marks were last cleared. */
  #scanned = 0;
  #pruned = 0;
  /** The spend caps told this process (`<board>:<cap>`), so each is told once. */
  readonly #capsTold = new Set<string>();
  /** Whoever waits for a row to end, by exec row id. */
  readonly #waiters = new Map<string, Set<() => void>>();

  constructor(deps: DispatcherDeps) {
    this.#deps = deps;
  }

  /** Start the loop with the system's context. */
  start(ctx: TasksSystemCtx, options: { readonly every?: number } = {}): void {
    this.#ctx = ctx;
    this.stop();
    const every = options.every ?? TICK_EVERY;
    if (every > 0) { this.#timer = setInterval(() => { this.nudge(); }, every); }
    this.nudge();
  }

  /** The config changed: the context carries it. */
  configure(ctx: TasksSystemCtx): void {
    this.#ctx = ctx;
  }

  stop(): void {
    if (this.#timer !== undefined) { clearInterval(this.#timer); this.#timer = undefined; }
    if (this.#soon !== undefined) { clearTimeout(this.#soon); this.#soon = undefined; }
  }

  /** Whether the loop has a context (the system started). */
  get live(): boolean { return this.#ctx !== undefined; }

  /** The system's task store, once started (what the fns and the loop share). */
  get store(): TaskStore | undefined { return this.#ctx === undefined ? undefined : taskStoreOf(this.#ctx.store); }

  /** Run the loop soon (after the call that asked returns). */
  nudge(): void {
    if (this.#ctx === undefined || this.#soon !== undefined) { return; }
    this.#soon = setTimeout(() => { this.#soon = undefined; void this.tick(); }, 0);
  }

  /** One pass of the loop; a pass asked for while one runs runs again after it. */
  async tick(): Promise<void> {
    if (this.#running !== undefined) { this.#again = true; return this.#running; }
    this.#running = (async () => {
      do {
        this.#again = false;
        await this.#pass().catch((error: unknown) => { this.#ctx?.log.warn('tasks.dispatch.failed', { error: error instanceof Error ? error.message : String(error) }); });
      } while (this.#askedAgain());
    })().finally(() => { this.#running = undefined; });
    return this.#running;
  }

  /** Wait until an exec row ends (or `until`), checking the store between wakes. */
  async waitFor(exec: ExecStore, id: string, until: number, signal?: AbortSignal): Promise<ExecRunRow | undefined> {
    for (;;) {
      const row = await exec.run(id);
      if (row !== undefined && !['starting', 'running'].includes(row.status)) { return row; }
      if (this.#deps.clock() >= until || signal?.aborted === true) { return row; }
      await new Promise<void>((resolve) => {
        const wake = () => { clearTimeout(timer); this.#waiters.get(id)?.delete(wake); resolve(); };
        const timer = setTimeout(wake, 1_000);
        let set = this.#waiters.get(id);
        if (set === undefined) { set = new Set(); this.#waiters.set(id, set); }
        set.add(wake);
      });
    }
  }

  /** A run of this system settled (the hub's `run` event). */
  async runEvent(run: string, status: string | undefined, store: SystemStore<TasksDb>): Promise<void> {
    if (status === undefined || !SETTLED.has(status)) { return; }
    const exec = execOf(taskStoreOf(store));
    const row = await exec.runByHubRun(run);
    if (row === undefined) { return; }
    if (row.status === 'starting' || row.status === 'running') {
      // the run ended without saying so itself: cancelled before it began, declined, or failed outside its work
      await exec.update(row.id, { status: status === 'done' ? 'done' : status === 'cancelled' ? 'cancelled' : 'failed', ended: this.#deps.clock(), note: `The run ended ${status}.` });
    }
    this.#wake(row.id);
    this.nudge();
  }

  /** Whether a pass was asked for while the last one ran. */
  #askedAgain(): boolean {
    return this.#again;
  }

  #wake(id: string): void {
    for (const wake of [...(this.#waiters.get(id) ?? [])]) { wake(); }
  }

  async #pass(): Promise<void> {
    const ctx = this.#ctx;
    if (ctx === undefined) { return; }
    const store = taskStoreOf(ctx.store);
    const exec = execOf(store);
    const now = this.#deps.clock();
    await sweepLapsed(ctx, store, now);
    await refreshGraph(store, now);
    // what the graph flipped since the last pass (here or in a fn), then the dates that came
    await graphFlips(ctx, store);
    if (now - this.#scanned >= SCAN_EVERY) {
      this.#scanned = now;
      await scanDates(ctx, store, now);
      if (now - this.#pruned >= 3_600_000) { this.#pruned = now; await store.pruneCaps(now); }
    }
    await this.#startRuns(ctx, store, exec, now);
    await startDueSeries(ctx, exec, now);
    await deliverOutbox(ctx, store);
  }

  async #startRuns(ctx: TasksSystemCtx, store: TaskStore, exec: ExecStore, now: number): Promise<void> {
    const limits = limitsOf(ctx.config);
    const executors = new Map<string, ExecutorValue | undefined>();
    const executorOf = async (id: string): Promise<ExecutorValue | undefined> => {
      if (!executors.has(id)) { executors.set(id, (await ctx.data.get(Executor, id))?.value); }
      return executors.get(id);
    };
    const fns = await executorFns(ctx);

    // what to start: the runs asked for, then ready tasks of executors that start by themselves
    const candidates: Array<{ task: string; executor: string; trigger: ExecTrigger; batch: string | null; request: boolean }> = [];
    for (const request of await exec.requests()) {
      const row = await store.row(request.task);
      const executor = request.executor ?? row?.executor ?? null;
      if (row === undefined || executor === null || isClosed(row.state)) { await exec.dropRequest(request.task); continue; }
      candidates.push({ task: request.task, executor, trigger: request.batch === null ? 'request' : 'level', batch: request.batch, request: true });
    }
    const { rows: ready } = await store.find({ ready: true }, 'urgency', { offset: 0, limit: 200 });
    for (const row of ready) {
      if (row.executor === null) { continue; }
      const executor = await executorOf(row.executor);
      if (executor === undefined) { continue; }
      if (executor.trigger === 'when-ready') { candidates.push({ task: row.id, executor: row.executor, trigger: 'ready', batch: null, request: false }); }
      if (executor.trigger === 'at-scheduled-time' && row.scheduled !== null && row.scheduled <= now) { candidates.push({ task: row.id, executor: row.executor, trigger: 'scheduled', batch: null, request: false }); }
    }

    const seen = new Set<string>();
    for (const candidate of candidates) {
      if (seen.has(candidate.task)) { continue; }
      seen.add(candidate.task);
      const live = await exec.liveOn(candidate.task);
      if (live !== undefined) {
        // a chat it was sent to that never took it lets it go after a lease
        if (live.status === 'sent' && live.started < now - limits.lease) { await exec.update(live.id, { status: 'cancelled', ended: now, note: 'Its chat never claimed it.' }); } else { continue; }
      }
      const last = (await exec.runsOfTask(candidate.task))[0];
      if (!candidate.request && last !== undefined && last.ended !== null && now - last.ended < AUTO_BACKOFF) { continue; }
      const row = await store.row(candidate.task);
      const executor = await executorOf(candidate.executor);
      const fn = fns.get(candidate.executor);
      if (row === undefined) { continue; }
      const refuse = async (why: string) => {
        if (!candidate.request) { return; }
        await exec.dropRequest(candidate.task);
        await exec.addRun({ id: `refused:${candidate.task}:${String(now)}`, task: candidate.task, executor: candidate.executor, board: row.board, run: null, status: 'refused', trigger: candidate.trigger, batch: candidate.batch, started: now, note: why });
        await exec.update(`refused:${candidate.task}:${String(now)}`, { ended: now });
        if (fn !== undefined) { await ctx.runs.notify(fn, { title: `Didn't start: ${row.name}`, body: why, tone: 'failed', key: `tasks:refused:${candidate.task}` }).catch(() => undefined); }
        await emit(ctx, tasks.events['executor.refused'], { task: candidate.task, name: row.name, board: row.board, executor: candidate.executor, why });
        this.#wake(`refused:${candidate.task}:${String(now)}`);
      };
      if (executor === undefined) { await refuse(`The executor ${candidate.executor} is gone.`); continue; }
      if (fn === undefined) { await refuse(`The executor "${executor.name}" has no saved fn: save it again from its page.`); continue; }
      const board = await store.board(row.board);
      const boardValue = (await ctx.data.get(Board, row.board))?.value;
      const stop = await blocker({
        exec, id: candidate.executor, executor, boardId: row.board, limits, edition: this.#deps.edition, now,
        board: { name: board?.name ?? row.board, paused: board?.paused === true, spendCap: boardValue?.spendCap },
      });
      if (stop !== undefined) {
        if (stop.cap !== undefined && !this.#capsTold.has(`${row.board}:${String(stop.cap.cap)}`)) {
          this.#capsTold.add(`${row.board}:${String(stop.cap.cap)}`);
          await emit(ctx, tasks.events['board.spend_cap_reached'], { board: row.board, name: board?.name ?? row.board, cap: stop.cap.cap, spent: stop.cap.spent }, { dedupe: `${row.board}:${String(stop.cap.cap)}` });
        }
        if (!stop.wait) { await refuse(stop.why); }
        continue;
      }
      const key = `tasks:${candidate.task}:${String((await exec.runsOfTask(candidate.task)).length + 1)}`;
      try {
        const started = await ctx.runs.start(fn, {
          args: { task: candidate.task }, key, priority: 'background',
          ...(executor.limits.spendPerRun === undefined ? {} : { maxSpend: executor.limits.spendPerRun }),
        });
        await exec.addRun({ id: key, task: candidate.task, executor: candidate.executor, board: row.board, run: started.run, status: 'starting', trigger: candidate.trigger, batch: candidate.batch, started: now });
        await exec.dropRequest(candidate.task);
      } catch (error) {
        await refuse(`The hub didn't start it: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}

/** The executors' saved fns, by executor record id. */
async function executorFns(ctx: TasksSystemCtx): Promise<Map<string, ExecutorFn>> {
  const found = new Map<string, ExecutorFn>();
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const listed = await ctx.runs.kindFns(tasks.kinds.executor, cursor === undefined ? {} : { cursor });
    for (const item of listed.items) {
      if (item.removed) { continue; }
      const payload: ExecutorPayload = item.payload;
      found.set(payload.executor, item);
    }
    if (listed.cursor === undefined) { break; }
    cursor = listed.cursor;
  }
  return found;
}

/** Active tasks whose claim ran out go back to open (saved by the system). */
export async function sweepLapsed(ctx: Pick<TasksSystemCtx, 'data' | 'config' | 'emit' | 'events'>, store: TaskStore, now: number): Promise<void> {
  for (const row of await store.lapsed(now)) {
    const record = await ctx.data.get(Task, row.id);
    if (record === undefined || record.value.state !== 'active') { await store.dropLease(row.id); continue; }
    // back to open: the sub-status becomes open's default
    const next: TaskValue = withSubStatus({ ...record.value, state: 'open' }, subStatusAfterMove(ctx.config, { state: 'active', subStatus: row.sub_status ?? undefined }, { ...record.value, state: 'open' }));
    const saved = await saveTaskRecord(ctx.data, next, { id: row.id });
    await indexTask(store, saved.id, saved.version, saved.value, { created: row.created, updated: saved.updatedAt });
    await store.dropLease(row.id);
    await store.addTransition({ task: row.id, from: 'active', to: 'open', fromSub: row.sub_status ?? undefined, toSub: saved.value.subStatus, by: 'tasks', run: undefined, note: `The claim by ${row.lease_holder ?? 'someone'} ran out.`, at: now });
    await claimLapsed(ctx, row, saved.value);
  }
}

/** Who may hear about a board's tasks: its owner and members (people and groups). */
async function boardPeople(store: TaskStore, board: string): Promise<string[] | undefined> {
  const row = await store.board(board);
  if (row === undefined) { return undefined; }
  const members = await store.db.selectFrom('board_members').select('actor').where('board', '=', board).execute();
  return [row.owner, ...members.map((m) => m.actor)];
}

/**
 * Deliver the outbox: each notice to its person or group, through the hub (their own notice settings, quiet hours and
 * limits apply there), and only to people on the task's board. Marked sent once the hub has it, whoever it reached.
 */
export async function deliverOutbox(ctx: Pick<TasksSystemCtx, 'notifyPeople' | 'log'>, store: TaskStore): Promise<void> {
  for (const notice of await store.pendingNotices(50)) {
    const row = await store.row(notice.task);
    const within = row === undefined ? undefined : await boardPeople(store, row.board);
    const to = ActorId.safeParse(notice.to_actor);
    // a task gone, or a recipient that isn't an actor: nobody to tell, and no board to keep it within
    if (within === undefined || !to.success) { await store.markSent(notice.id); continue; }
    try {
      await ctx.notifyPeople({
        to: [to.data], within: within.flatMap((actor) => { const parsed = ActorId.safeParse(actor); return parsed.success ? [parsed.data] : []; }),
        audience: Task.name, notice: { title: notice.title, body: notice.body, link: { page: tasks.page.task, path: [notice.task] }, key: `task:${notice.task}:${notice.title.split(':')[0] ?? ''}` },
      });
      await store.markSent(notice.id);
    } catch (error) {
      ctx.log.warn('tasks.notice.failed', { id: notice.id, error: error instanceof Error ? error.message : String(error) });
      return;
    }
  }
}
