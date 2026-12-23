/**
 * Worker tasks on the hub (`tasks.run()`): the hub's heavy work, queued on `@ayepi/work` on its own named queue
 * (`worker.cpu`) in the same store as the run and model-call queues, leased by a hub and handed to one of the workers
 * connected to it (`broker.ts`: the launcher's local pool, and remote workers). Workers never lease from the database
 * themselves.
 *
 * - **Priority and tags** are the run queue's: a person waiting on a conversion (`interactive`) goes ahead of indexing
 *   (`background`); every item carries `type:worker`, `task:<name>`, `kind:cpu`, `pool:<pool>` and the tags its caller
 *   gives (a run's `run:`, `root:`, `session:`), so queued tasks are counted and cancelled by them, on every hub.
 * - **Falls back to the hub.** With workers off (the admin's switch, or `FNLOOM_WORKERS=off`), for work smaller than
 *   `FNLOOM_WORKER_MIN_BYTES`, or when no worker is connected, the task runs in the hub as it always did. A person
 *   waiting gives a busy pool `FNLOOM_WORKER_INLINE_AFTER` before the hub runs it itself; background work waits.
 * - **Packed files stay out of the hub.** A task that reads a Word, Excel or PDF file (`tasksApart`) goes to a free worker
 *   whatever its size, else to a process of its own (`apart.ts`), and is refused when neither can start; it never runs in
 *   the hub. One that ended its reader is remembered by the file's hash and this version, so it isn't read again on every
 *   restart or crawl; a changed file, a newer fnloom or trying its dead letter again reads it afresh.
 * - **Pausing a pool** (Admin › Workers) holds its queued tasks where they are (on every hub); a person waiting has
 *   theirs run in the hub instead.
 * - **Retries.** A worker that goes away mid-task, or runs past `FNLOOM_WORKER_TASK_TIMEOUT`, has its lease ended (a
 *   later result from it is refused) and the task is tried again; a task that ends its worker twice is poison and isn't
 *   tried a third time. A task that can't be done with its input (a damaged zip) answers with why, at once. Tasks that
 *   fail for good are kept as **dead letters** an admin can try again.
 * - **Cancelling** by signal or by run (`cancelRun`, when a run is cancelled): queued tasks leave the queue; a running
 *   one is cancelled on its worker, which is ended after a grace period if it can't stop.
 * - **Inputs** are content in the store by hash (any hub on the data can run the task, and its result is kept by key,
 *   so a task a stopped hub had queued still completes and the next asker gets it), or bytes in memory, which only the
 *   hub that has them can run (another hub defers it while that hub is alive). A local worker that may read the
 *   content folder is handed the file's path instead of its bytes.
 * - **Resuming.** A worker still running a task this hub never gave it (the hub restarted, or another drained) is left
 *   to finish it: the hub takes the task over when it leases the item, and a result that arrives before that is kept
 *   for the item (`keepOrphan`), so long tasks aren't run twice.
 * - **Progress** a worker reports reaches the caller (`onProgress`) and, for a run's task, the run's progress.
 */
import { randomUUID } from 'node:crypto';
import type { Logger } from '@ayepi/log';
import { createWork, defineWork, WorkDelayError, type Doer, type PubSub, type Queue, type Store, type WorkContext } from '@ayepi/work';
import type { Json, Priority, ProgressReport, WorkerDeadLetter, WorkerTasksView } from '@fnloom/core';
import { z } from 'zod';
import { FileProcessError, type FileJobs } from '@fnloom/sdk/server/file-process';
import { priorityRank } from '../execution/limits.ts';
import { during } from '../metrics/loop.ts';
import { hubFileProcess, runApart } from './apart.ts';
import { CPU_POOL, leaseHeldOf, WorkerCancelled, WorkerLost, WorkerReleased, WorkerTaskFailed, WorkerTimedOut, type DispatchResult, type TaskInputRef, type TaskProgress, type WorkerBroker } from './broker.ts';
import type { WorkersTuning } from './env.ts';
import type { Blob } from './protocol.ts';
import { DOCUMENT_ERROR, HUB_TASKS, TASK_VERSION, TaskRefused, tasksApart, type HubTaskName } from './tasks.ts';

/** A task only a test registers (`registerTask`). */
export type TestTaskName = `test/${string}`;

/** The named queue the hub's CPU tasks wait on. */
export const WORKER_QUEUE = 'worker.cpu';
/** The named queue dead letters are kept on (nothing leases from it: it is a list an admin reads). */
export const DEAD_QUEUE = 'worker.dead';
/** How long a kept result can be found by its key. */
const RESULT_TTL = 24 * 60 * 60_000;
/** How long a result waiting in memory for its caller is kept (a caller that went away never takes it). */
const OUTPUT_TTL = 60_000;
/** How long a result a worker brought for an item this hub hadn't leased is kept for whoever leases it. */
const ORPHAN_TTL = 60 * 60_000;
/** How often a task whose bytes are in another hub's memory is looked at again while that hub runs. */
const ELSEWHERE_DELAY = 1_000;
/** A task that ended its worker this many times is poison. */
const POISON_LOSSES = 2;
/** The kind of a task whose input ended what ran it: it isn't tried again until someone asks for that. */
export const POISON = 'Poison';
/** The kind of a task that must run apart from the hub when no process could be started for it. */
export const NO_PROCESS = 'NoProcess';
/** How long an input that ended its reader is remembered. */
const BROKE_TTL = 30 * 24 * 60 * 60_000;
/** How long someone waits for a busy worker before a packed file gets a process of its own. */
const APART_AFTER = 1_000;
/** How often a run's progress is written, at most. */
const RUN_PROGRESS_EVERY = 1_000;
/** Error kinds that mean the input can't be done: not worth keeping as a dead letter to try again. */
const INPUT_ERRORS = new Set(['ZipError', DOCUMENT_ERROR, 'BadInput', 'NoTask', 'Cancelled', 'Gone']);

/** A task failed: `kind` is the task's error name (`ZipError`), or `Poison`, `WorkerTaskFailed`. */
export class TaskFailed extends Error {
  override readonly name = 'TaskFailed';
  readonly kind: string;

  constructor(message: string, kind: string) {
    super(message);
    this.kind = kind;
  }
}

/** How to run a task. */
export interface TaskRequest {
  /** How urgent: a person waiting (`interactive`) or the index's background work. Default `normal`. */
  readonly priority?: Priority;
  /** Queue tags (a run's `runTags`), so the task is cancelled with its run. */
  readonly tags?: readonly string[];
  readonly signal?: AbortSignal;
  /** The input bytes as content in the store, by hash: any hub can run the task, and its result is kept by `key`. */
  readonly hashes?: readonly string[];
  /** The input bytes in memory (in the order of `hashes`, when both are given): the hub uses them instead of reading. */
  readonly bytes?: readonly Uint8Array[];
  /** How many bytes the input is, when only `hashes` are given (the threshold for handing it to a worker). */
  readonly size?: number;
  /** A key for the result (task, version and input), so the same work isn't done twice. Needs `hashes`. */
  readonly key?: string;
  /** The pool whose workers run it (default `cpu`). */
  readonly pool?: string;
  /** Told how far it has got, when a worker says (on this hub). */
  readonly onProgress?: (progress: TaskProgress) => void;
  /** What the task is about, for the progress a run shows (`Converting budget.xlsx`). */
  readonly label?: string;
}

/** What a task gave back, and where it ran. */
export interface TaskResult {
  readonly output: Json;
  readonly blobs: readonly Blob[];
  readonly ranOn: 'worker' | 'hub' | 'kept';
}

/** A queued task. */
const TaskJob = z.object({
  task: z.string(),
  input: z.json(),
  boot: z.string(),
  interactive: z.boolean(),
  hashes: z.array(z.string()).optional(),
  stash: z.string().optional(),
  key: z.string().optional(),
  pool: z.string().optional(),
  label: z.string().optional(),
  run: z.string().optional(),
  tags: z.array(z.string()).optional(),
  priority: z.number().optional(),
  /** The id its caller's progress listener is kept under, on the hub that asked. */
  listen: z.string().optional(),
});
type TaskJob = z.infer<typeof TaskJob>;

/** What a queued task settles with: its output and where its blobs are, or why it failed. */
const JobValue = z.object({
  output: z.json(),
  boot: z.string(),
  ranOn: z.enum(['worker', 'hub']),
  /** The blobs in the memory of hub `boot`, by this id. */
  local: z.string().optional(),
  /** The blobs as content, by hash and type. */
  stored: z.array(z.object({ hash: z.string(), mime: z.string() })).optional(),
  error: z.string().optional(),
  kind: z.string().optional(),
});
type JobValue = z.infer<typeof JobValue>;

/** A kept result. */
const Kept = z.object({ output: z.json(), stored: z.array(z.object({ hash: z.string(), mime: z.string() })) });

/** A dead letter as kept on its queue. */
const DeadBody = z.object({ id: z.string(), job: TaskJob, error: z.string(), kind: z.string(), at: z.number(), attempts: z.number().int() });

/** The content store as tasks use it. */
export interface TaskContent {
  put(bytes: Uint8Array, mime: string): Promise<{ readonly hash: string }>;
  bytes(hash: string): Promise<Uint8Array>;
}

/** The queue dead letters are kept on (a named queue nothing leases from). */
export type DeadQueue = Pick<Queue, 'push'> & { list?: Queue['list']; remove?: Queue['remove'] };

/** What the tasks need. */
export interface HubTasksOptions {
  readonly ports: { readonly queue: Queue; readonly store: Store; readonly pubsub: PubSub };
  readonly content: TaskContent;
  /** The workers' connections; absent when this hub has no workers (`FNLOOM_WORKERS=off`). */
  readonly broker?: WorkerBroker | undefined;
  readonly settings: WorkersTuning & { readonly poll: number };
  /** Whether the admin's switch lets the hub hand work to workers now. */
  readonly enabled: () => boolean;
  /** Whether the admin paused a pool (its queued tasks wait). */
  readonly paused?: (pool: string) => boolean;
  readonly log: Logger;
  /** This hub process's boot id. */
  readonly boot: string;
  /** Whether another hub process on the same data is still running (absent: one hub). */
  readonly alive?: (boot: string) => Promise<boolean>;
  /** Where content by hash is on this machine's disk, for a local worker to read itself (absent: never). */
  readonly contentPath?: (hash: string) => string | undefined;
  /** Where tasks that failed for good are kept (absent: they aren't). */
  readonly dead?: DeadQueue;
  /** Told when a task is poisoned, and what each task took (metering). */
  readonly events?: {
    poisoned?(event: { task: string; item: string; pool: string; error: string; run?: string | undefined }): void;
    /** A finished attempt (a result, or a failure), with the compute it took: every attempt is charged. */
    task?(event: { task: string; pool: string; ranOn: 'worker' | 'hub'; worker?: string | undefined; placement?: 'local' | 'remote' | undefined; wallMs: number; cpuMs?: number | undefined; bytesIn: number; bytesOut: number; run?: string | undefined; failed?: boolean | undefined }): void;
  } | undefined;
  /** What runs a task that must stay out of the hub when no worker takes it (default: a process of its own). */
  readonly apart?: FileJobs & { close(): void };
  /** Report a run's progress (a task tagged with the run reports through it). */
  readonly runProgress?: (run: string, report: ProgressReport) => void;
}

/** The hub's worker tasks. */
export class HubTasks {
  readonly #o: HubTasksOptions;
  readonly #work;
  readonly #def;
  /** Input bytes of this hub's tasks, by stash id, until the task settles. */
  readonly #inputs = new Map<string, readonly Uint8Array[]>();
  /** Outputs waiting for their caller on this hub, by id. */
  readonly #outputs = new Map<string, { readonly blobs: readonly Blob[]; readonly timer: ReturnType<typeof setTimeout> }>();
  /** This hub's queued and running tasks: their tags, for cancelling by run. */
  readonly #mine = new Map<string, readonly string[]>();
  /** Progress listeners of this hub's callers, by stash or job id. */
  readonly #listeners = new Map<string, (progress: TaskProgress) => void>();
  readonly #apart: FileJobs & { close(): void };
  /** Workers lost per task, on this hub. */
  readonly #lost = new Map<string, number>();
  readonly #counts = { onWorkers: 0, inHub: 0, failed: 0, cancelled: 0, retried: 0, resumed: 0 };
  /** When each run's progress was last written. */
  readonly #runProgress = new Map<string, number>();
  #running = 0;
  #held = false;

  constructor(options: HubTasksOptions) {
    this.#o = options;
    const { settings } = options;
    this.#apart = options.apart ?? hubFileProcess({ heapMb: settings.FNLOOM_WORKER_MEMORY, onStopped: (why) => { options.log.warn('workers.apart.stopped', { why }); } });
    this.#def = defineWork('worker', (job: TaskJob, ctx) => this.#finish(job, ctx), {
      retry: { attempts: settings.FNLOOM_WORKER_ATTEMPTS, base: 500, max: 10_000 },
      doer: cappedDoer(() => this.#capacity()),
      logContext: (job) => ({ task: job.task }),
    });
    this.#work = createWork({
      work: [this.#def] as const,
      queue: options.ports.queue,
      store: options.ports.store,
      pubsub: options.ports.pubsub,
      tags: (info) => [`type:${info.type}`],
      autoStart: false,
      pollInterval: settings.poll,
      // a hub asked to hold (an update's handover, a stop) leases no tasks; other hubs on the queue take them
      backpressure: () => (this.#held ? settings.poll : 0),
      logWith: (add, inner) => options.log.logWith(add, inner),
      onError: (error, phase) => { options.log.warn('workers.engine', { phase, error: error instanceof Error ? error.message : String(error) }); },
      onEvent: (event) => {
        if (event.kind === 'failed' && event.willRetry) this.#counts.retried += 1;
        if (event.kind === 'failed' && !event.willRetry) this.#counts.failed += 1;
        if (event.kind === 'cancelled') this.#counts.cancelled += 1;
      },
    });
  }

  /** How many tasks this hub runs at once: enough for every connected worker's slots, and at least `FNLOOM_WORKER_TASKS`. */
  #capacity(): number {
    const broker = this.#o.broker;
    const slots = broker === undefined || !this.#handsOut() ? 0 : broker.slots(CPU_POOL).total;
    return Math.max(this.#o.settings.FNLOOM_WORKER_TASKS, slots);
  }

  /** Run a task: on a worker when one answers, else in the hub. Rejects with `TaskFailed` when it can't be done. */
  async run(task: HubTaskName | TestTaskName, input: Json, request: TaskRequest = {}): Promise<TaskResult> {
    const { settings } = this.#o;
    const size = request.size ?? (request.bytes ?? []).reduce((sum, bytes) => sum + bytes.length, 0);
    const pool = request.pool ?? CPU_POOL;
    const interactive = priorityRank(request.priority ?? 'normal') >= priorityRank('interactive');
    if (request.signal?.aborted === true) throw new TaskFailed('the task was cancelled', 'Cancelled');
    const apart = tasksApart(task, input, request.bytes);
    if (apart) await this.#refuseBroke(task, request.hashes);
    const tags = [`task:${task}`, 'kind:cpu', `pool:${pool}`, ...(request.tags ?? [])];
    const run = request.tags?.find((tag) => tag.startsWith('run:'))?.slice('run:'.length);
    const priority = priorityRank(request.priority ?? 'normal');
    const job: TaskJob = {
      task, input, boot: this.#o.boot, interactive, pool, tags, priority,
      ...(request.hashes === undefined ? {} : { hashes: [...request.hashes] }),
      ...(request.key === undefined || request.hashes === undefined ? {} : { key: request.key }),
      ...(request.label === undefined ? {} : { label: request.label }), ...(run === undefined ? {} : { run }),
    };
    // nothing to hand out to, too small to be worth a hop, or a paused pool someone is waiting on: done here
    if (!this.#handsOut() || (!apart && size < settings.FNLOOM_WORKER_MIN_BYTES) || (interactive && this.#o.paused?.(pool) === true)) {
      const bytes = request.bytes ?? await Promise.all((request.hashes ?? []).map((hash) => this.#o.content.bytes(hash)));
      return { ...await this.#here(job, bytes, request.signal ?? new AbortController().signal), ranOn: 'hub' };
    }
    if (request.key !== undefined) {
      const kept = await this.#kept(request.key);
      if (kept !== undefined) return kept;
    }
    const stash = request.bytes === undefined ? undefined : randomUUID();
    if (stash !== undefined && request.bytes !== undefined) { this.#inputs.set(stash, request.bytes); job.stash = stash; }
    const listen = randomUUID();
    if (request.onProgress !== undefined) { this.#listeners.set(listen, request.onProgress); job.listen = listen; }
    const handle = this.#work.enqueue(this.#def(job), { priority, tags });
    this.#mine.set(handle.id, tags);
    const abort = (): void => { void handle.cancel('cancelled by its caller'); };
    request.signal?.addEventListener('abort', abort, { once: true });
    try {
      const value = JobValue.parse(await handle.result());
      if (value.error !== undefined) throw new TaskFailed(value.error, value.kind ?? 'WorkerTaskFailed');
      return { output: value.output, blobs: await this.#blobsOf(value), ranOn: value.ranOn };
    } catch (error) {
      if (error instanceof TaskFailed) throw error;
      if (aborted(request.signal) || (error instanceof Error && error.name === 'WorkCancelledError')) throw new TaskFailed('the task was cancelled', 'Cancelled');
      throw new TaskFailed(error instanceof Error ? error.message : String(error), 'WorkerTaskFailed');
    } finally {
      request.signal?.removeEventListener('abort', abort);
      this.#mine.delete(handle.id);
      this.#listeners.delete(listen);
      if (stash !== undefined) this.#inputs.delete(stash);
    }
  }

  /**
   * Run a short task on a worker with a free slot now, else in the hub, without queueing it: for work a queued task's
   * own settling needs (hashing what it stores), which must never wait behind queued tasks.
   */
  async direct(task: HubTaskName, input: Json, bytes: readonly Uint8Array[]): Promise<TaskResult> {
    const signal = new AbortController().signal;
    if (this.#handsOut()) {
      try {
        const made = await this.#o.broker?.run(task, input, bytes.map((one) => ({ bytes: one, size: one.length })), { wait: 0, timeout: this.#o.settings.FNLOOM_WORKER_TASK_TIMEOUT, signal });
        if (made !== undefined) { this.#counts.onWorkers += 1; return { output: made.output, blobs: made.blobs, ranOn: 'worker' }; }
      } catch (error) {
        this.#o.log.warn('workers.direct.failed', { task, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return { ...await this.#here({ task, input, boot: this.#o.boot, interactive: true }, bytes, signal), ranOn: 'hub' };
  }

  /** Whether tasks go to the queue for workers now: the pool exists and the admin's switch is on. */
  #handsOut(): boolean {
    return this.#o.broker !== undefined && this.#o.settings.FNLOOM_WORKERS !== 'off' && this.#o.enabled();
  }

  /**
   * Cancel a run's tasks: those queued on any hub (by its `run:` tag) and those this hub runs. Resolves to how many it
   * cancelled.
   */
  async cancelRun(run: string, reason = 'its run was cancelled'): Promise<number> {
    const tag = `run:${run}`;
    let cancelled = 0;
    try {
      cancelled += await this.#work.cancelQueued({ tags: [tag] }, reason);
    } catch (error) {
      if (!(error instanceof Error && error.message.startsWith('no queue of this work system supports'))) throw error;
    }
    for (const [id, tags] of this.#mine) {
      if (tags.includes(tag) && await this.#work.cancel(id, reason)) cancelled += 1;
    }
    if (cancelled > 0) this.#o.log.info('workers.run-cancelled', { run, cancelled });
    return cancelled;
  }

  /** Hold a pool's queued tasks where they are (on every hub on this queue), or let them go again. */
  async pause(pool: string, paused: boolean): Promise<void> {
    if (paused) await this.#work.hold(`pool:${pool}`, { by: 'admin' });
    else await this.#work.release(`pool:${pool}`);
  }

  /** The queue's and this hub's numbers. */
  async view(): Promise<WorkerTasksView> {
    const queue = this.#o.ports.queue;
    const queued = await Promise.resolve(queue.count?.({ visible: true }) ?? 0).catch(() => 0);
    return { queued, running: this.#running, ...this.#counts, refused: this.#o.broker?.refused ?? 0 };
  }

  /** The queue's depth for a pool: tasks waiting, the oldest one's wait, and those leased now. */
  async depth(pool: string = CPU_POOL): Promise<{ readonly queued: number; readonly oldestWaitMs: number; readonly inFlight: number }> {
    const queue = this.#o.ports.queue;
    const tag = `pool:${pool}`;
    const queued = await Promise.resolve(queue.count?.({ tags: [tag], leased: false }) ?? 0).catch(() => 0);
    const inFlight = await Promise.resolve(queue.count?.({ tags: [tag], leased: true }) ?? 0).catch(() => 0);
    let oldestWaitMs = 0;
    const page = await Promise.resolve(queue.list?.({ tags: [tag], leased: false, limit: 1 }) ?? []).catch(() => []);
    const first = page[0];
    if (first !== undefined) oldestWaitMs = Math.max(0, Date.now() - Math.min(first.visibleAt, Date.now()));
    return { queued, oldestWaitMs, inFlight };
  }

  /** Tasks that failed for good, newest first. */
  async deadLetters(limit = 50): Promise<WorkerDeadLetter[]> {
    const dead = this.#o.dead;
    if (dead?.list === undefined) return [];
    const items = await Promise.resolve(dead.list({ bodies: true, limit: 500, tags: ['type:dead'] }));
    const out: WorkerDeadLetter[] = [];
    for (const item of items) {
      const parsed = DeadBody.safeParse(safeJson(item.body));
      if (!parsed.success) continue;
      const { id, job, error, kind, at, attempts } = parsed.data;
      out.push({ id, task: job.task, error, kind, at, attempts, pool: job.pool ?? CPU_POOL, retryable: job.hashes !== undefined, ...(job.label === undefined ? {} : { label: job.label }) });
    }
    return out.sort((a, b) => b.at - a.at).slice(0, limit);
  }

  /**
   * Try a dead letter again: queued afresh (its result is kept by key for whoever asks), and taken off the list.
   * Refused when its input was only in a hub's memory.
   */
  async retryDead(id: string): Promise<boolean> {
    const dead = this.#o.dead;
    if (dead?.list === undefined || dead.remove === undefined) return false;
    const items = await Promise.resolve(dead.list({ bodies: true, limit: 1, tags: [`dead:${id}`] }));
    const parsed = DeadBody.safeParse(safeJson(items[0]?.body));
    if (!parsed.success) return false;
    const { job } = parsed.data;
    if (job.hashes === undefined) throw new TaskFailed('This task can\'t be tried again: its input was only in the memory of the hub that asked for it.', 'Gone');
    await dead.remove({ tags: [`dead:${id}`] });
    // asked for: a file that ended its reader is read again
    for (const hash of job.hashes) await this.#o.ports.store.delete?.(brokeKey(job.task, hash));
    const { stash: _stash, listen: _listen, ...rest } = job;
    const fresh: TaskJob = { ...rest, boot: this.#o.boot, interactive: false };
    const handle = this.#work.enqueue(this.#def(fresh), { priority: job.priority ?? priorityRank('background'), tags: job.tags ?? [`task:${job.task}`, 'kind:cpu', `pool:${job.pool ?? CPU_POOL}`] });
    void handle.result().catch(() => undefined);
    this.#o.log.info('workers.dead.retried', { id, task: job.task });
    return true;
  }

  /** Drop a dead letter. */
  async dropDead(id: string): Promise<boolean> {
    const removed = await Promise.resolve(this.#o.dead?.remove?.({ tags: [`dead:${id}`] }) ?? []);
    return removed.length > 0;
  }

  /**
   * Keep a result a worker brought for queue item `item` that this hub didn't lease (another hub, or this one before a
   * restart, gave the lease): whoever leases the item next takes it instead of running the task again.
   */
  async keepOrphan(item: string, result: DispatchResult): Promise<boolean> {
    // an item that ended (done, or failed for good) takes no result any more: nobody leases it again
    if (await this.#o.ports.store.get(endedKey(item)) !== undefined) return false;
    const stored = await Promise.all(result.blobs.map(async (blob) => ({ hash: (await this.#o.content.put(blob.bytes, blob.mime)).hash, mime: blob.mime })));
    await this.#o.ports.store.set(orphanKey(item), JSON.stringify({ output: result.output, stored }), ORPHAN_TTL);
    return true;
  }

  start(): void {
    this.#work.start();
  }

  /** Lease no new tasks (another hub on the data takes them); what runs carries on. */
  hold(): void {
    this.#held = true;
  }

  resume(): void {
    this.#held = false;
  }

  get held(): boolean {
    return this.#held;
  }

  async stop(): Promise<void> {
    this.#apart.close();
    await this.#work.stop();
    for (const kept of this.#outputs.values()) clearTimeout(kept.timer);
    this.#outputs.clear();
  }

  /**
   * Run a leased task (`#handle`), and mark its item ended once it has an answer, or failed its last try: a worker's
   * result for it that arrives later (on an old lease) is refused, not kept.
   */
  async #finish(job: TaskJob, ctx: WorkContext) {
    try {
      const done = await this.#handle(job, ctx);
      await this.#ended(ctx.id);
      return done;
    } catch (error) {
      if (!(error instanceof WorkDelayError) && ctx.attempt >= this.#o.settings.FNLOOM_WORKER_ATTEMPTS) await this.#ended(ctx.id);
      throw error;
    }
  }

  async #ended(item: string): Promise<void> {
    try {
      await this.#o.ports.store.set(endedKey(item), '1', ORPHAN_TTL);
      await this.#o.ports.store.delete?.(orphanKey(item));
    } catch (error) {
      this.#o.log.warn('workers.ended-mark.failed', { item, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Run a leased task: on a worker, or in the hub when none answers. */
  async #handle(raw: TaskJob, ctx: WorkContext) {
    const job = TaskJob.parse(raw);
    const { listen } = job;
    const o = this.#o;
    const mine = job.boot === o.boot;
    // a worker brought this item's result before this hub leased it: take it
    const orphan = await this.#orphan(ctx.id);
    if (orphan !== undefined) {
      this.#counts.resumed += 1;
      return ctx.result<JobValue>(await this.#settle(job, orphan, 'worker'));
    }
    // a worker still runs it (another hub gave it, or this one before a restart): wait for it rather than run it again
    const adopted = o.broker?.adopt(ctx.id, job.task, { timeout: o.settings.FNLOOM_WORKER_TASK_TIMEOUT, signal: ctx.signal, onProgress: (progress) => { this.#progress(job, listen, progress); } });
    if (adopted !== undefined) {
      this.#counts.resumed += 1;
      try {
        const made = await adopted;
        this.#counts.onWorkers += 1;
        return ctx.result<JobValue>(await this.#settle(job, made, 'worker'));
      } catch (error) {
        if (error instanceof WorkerReleased) throw new WorkDelayError({ delay: 0 });
        o.log.warn('workers.adopted.failed', { task: job.task, item: ctx.id, error: error instanceof Error ? error.message : String(error) });
      }
    }
    // bytes only another hub has: wait while it runs, drop the task once it has stopped (nobody waits for it any more)
    if (job.stash !== undefined && (!mine || !this.#inputs.has(job.stash)) && job.hashes === undefined) {
      if (!mine && o.alive !== undefined && await o.alive(job.boot)) throw new WorkDelayError({ delay: ELSEWHERE_DELAY });
      return ctx.result<JobValue>({ output: null, boot: job.boot, ranOn: 'hub', error: 'the hub that asked for this task has stopped', kind: 'Gone' });
    }
    if (job.key !== undefined) {
      const kept = await this.#keptValue(job.key);
      if (kept !== undefined) return ctx.result<JobValue>({ output: kept.output, boot: job.boot, ranOn: 'hub', stored: kept.stored });
    }
    const local = job.stash === undefined ? undefined : this.#inputs.get(job.stash);
    const inputs: TaskInputRef[] = mine && local !== undefined
      ? local.map((bytes) => ({ bytes, size: bytes.length }))
      : (job.hashes ?? []).map((hash) => ({ hash, path: o.contentPath?.(hash), load: () => o.content.bytes(hash) }));
    const bytesOf = async (): Promise<Uint8Array[]> => (mine && local !== undefined ? [...local] : Promise.all((job.hashes ?? []).map((hash) => o.content.bytes(hash))));
    const apart = tasksApart(job.task, job.input, local);
    this.#running += 1;
    const started = Date.now();
    const bytesIn = inputs.reduce((sum, one) => sum + (one.bytes?.length ?? one.size ?? 0), 0);
    /** A failed attempt, charged for what it took: on the worker that held it (by the hub's clock), or in the hub. */
    const chargeFailed = (error: unknown, ranOn: 'worker' | 'hub'): void => {
      const held = ranOn === 'worker' ? leaseHeldOf(error) : undefined;
      if (ranOn === 'worker' && held === undefined) return;
      const wallMs = held?.ms ?? Date.now() - started;
      o.events?.task?.({
        task: job.task, pool: job.pool ?? CPU_POOL, ranOn, ...(held === undefined ? {} : { worker: held.worker, placement: held.placement }),
        wallMs, ...(held?.placement === 'remote' ? { cpuMs: wallMs } : {}), bytesIn, bytesOut: 0, failed: true, ...(job.run === undefined ? {} : { run: job.run }),
      });
    };
    try {
      let made: { readonly output: Json; readonly blobs: readonly Blob[]; readonly worker?: string; readonly placement?: 'local' | 'remote'; readonly compute?: { readonly wallMs: number; readonly cpuMs: number } | undefined; readonly leaseMs?: number | undefined } | undefined;
      let ranOn: 'worker' | 'hub' = 'worker';
      try {
        made = this.#handsOut() ? await o.broker?.run(job.task, job.input, inputs, {
          wait: !job.interactive ? Infinity : apart ? Math.min(APART_AFTER, o.settings.FNLOOM_WORKER_INLINE_AFTER) : o.settings.FNLOOM_WORKER_INLINE_AFTER, timeout: o.settings.FNLOOM_WORKER_TASK_TIMEOUT, signal: ctx.signal,
          pool: job.pool ?? CPU_POOL, item: ctx.id, onProgress: (progress) => { this.#progress(job, listen, progress); },
        }) : undefined;
      } catch (error) {
        if (error instanceof WorkerReleased) throw new WorkDelayError({ delay: 0 });
        chargeFailed(error, 'worker');
        if (apart && (error instanceof WorkerLost || error instanceof WorkerTimedOut)) {
          // it may have ended its worker: it isn't given another, a process of its own reads it now
          o.log.warn('workers.task.lost', { task: job.task, item: ctx.id, apart });
        } else if (error instanceof WorkerLost) {
          const lost = (this.#lost.get(ctx.id) ?? 0) + 1;
          this.#lost.set(ctx.id, lost);
          o.log.warn('workers.task.lost', { task: job.task, item: ctx.id, lost });
          if (lost >= POISON_LOSSES) {
            this.#lost.delete(ctx.id);
            const message = `This couldn't be done: running ${job.task} ended its worker ${lost} times (it may need more memory than a worker has, or the file is damaged).`;
            await this.#bury(job, message, POISON, ctx.attempt);
            o.events?.poisoned?.({ task: job.task, item: ctx.id, pool: job.pool ?? CPU_POOL, error: message, ...(job.run === undefined ? {} : { run: job.run }) });
            return ctx.result<JobValue>({ output: null, boot: job.boot, ranOn: 'worker', kind: POISON, error: message });
          }
          throw error;
        } else if (error instanceof WorkerTaskFailed && !error.retry) {
          const kind = error.kind ?? 'WorkerTaskFailed';
          await this.#bury(job, error.message, kind, ctx.attempt);
          return ctx.result<JobValue>({ output: null, boot: job.boot, ranOn: 'worker', error: error.message, kind });
        } else {
          // the last try failed: kept as a dead letter
          if (!(error instanceof WorkerCancelled) && ctx.attempt >= o.settings.FNLOOM_WORKER_ATTEMPTS) await this.#bury(job, error instanceof Error ? error.message : String(error), error instanceof Error ? error.name : 'WorkerTaskFailed', ctx.attempt);
          throw error;
        }
      }
      if (made === undefined) {
        ranOn = 'hub';
        try {
          made = await this.#here(job, await bytesOf(), ctx.signal, ctx);
        } catch (error) {
          chargeFailed(error, 'hub');
          if (error instanceof TaskFailed) return ctx.result<JobValue>({ output: null, boot: job.boot, ranOn, error: error.message, kind: error.kind });
          throw error;
        }
      } else {
        this.#counts.onWorkers += 1;
        if ('resumed' in made && made.resumed === true) this.#counts.resumed += 1;
      }
      this.#lost.delete(ctx.id);
      // what it took, for metering: a remote worker's own report is never taken below the hub's clock (its lease time),
      // and its running time (a GPU pool's price) is the hub's clock alone
      const leaseMs = made.leaseMs;
      const remote = made.placement === 'remote' && leaseMs !== undefined;
      const wallMs = remote ? leaseMs : made.compute?.wallMs ?? Date.now() - started;
      const cpuMs = remote ? Math.max(leaseMs, made.compute?.cpuMs ?? 0) : made.compute?.cpuMs;
      o.events?.task?.({
        task: job.task, pool: job.pool ?? CPU_POOL, ranOn, ...(made.worker === undefined ? {} : { worker: made.worker }), ...(made.placement === undefined ? {} : { placement: made.placement }),
        wallMs, ...(cpuMs === undefined ? {} : { cpuMs }),
        bytesIn, bytesOut: made.blobs.reduce((sum, blob) => sum + blob.bytes.length, 0), ...(job.run === undefined ? {} : { run: job.run }),
      });
      return ctx.result<JobValue>(await this.#settle(job, made, ranOn));
    } finally {
      this.#running -= 1;
    }
  }

  /** Pass a worker's progress on: to the caller waiting on this hub, and to the task's run. */
  #progress(job: TaskJob, listen: string | undefined, progress: TaskProgress): void {
    if (listen !== undefined) this.#listeners.get(listen)?.(progress);
    const { runProgress } = this.#o;
    if (job.run === undefined || runProgress === undefined) return;
    const now = Date.now();
    if (now - (this.#runProgress.get(job.run) ?? 0) < RUN_PROGRESS_EVERY) return;
    this.#runProgress.set(job.run, now);
    const fraction = progress.total === undefined || progress.total <= 0 ? 0 : Math.min(1, progress.done / progress.total);
    const what = job.label ?? job.task;
    const step = progress.total === undefined ? '' : `: ${Math.round(progress.done)} of ${Math.round(progress.total)}`;
    runProgress(job.run, { fraction, message: progress.note === undefined ? `${what}${step}` : `${what}: ${progress.note}` });
  }

  /** Keep a task that failed for good as a dead letter, unless its input can't be done anyway. */
  async #bury(job: TaskJob, error: string, kind: string, attempts: number): Promise<void> {
    const dead = this.#o.dead;
    if (dead === undefined || INPUT_ERRORS.has(kind)) return;
    const id = randomUUID();
    const body = { id, job: { ...job, input: job.input }, error, kind, at: Date.now(), attempts };
    try {
      await dead.push(JSON.stringify(body), { tags: ['type:dead', `dead:${id}`, `task:${job.task}`] });
      this.#o.log.warn('workers.dead', { id, task: job.task, kind, error });
    } catch (caught) {
      this.#o.log.warn('workers.dead.keep.failed', { task: job.task, error: caught instanceof Error ? caught.message : String(caught) });
    }
  }

  /** A result kept for a queue item a worker finished before this hub leased it (taken: it's gone after). */
  async #orphan(item: string): Promise<DispatchResult | undefined> {
    const raw = await this.#o.ports.store.get(orphanKey(item));
    if (raw === undefined) return undefined;
    await this.#o.ports.store.delete?.(orphanKey(item));
    const parsed = Kept.safeParse(safeJson(raw));
    if (!parsed.success) return undefined;
    try {
      return { output: parsed.data.output, blobs: await Promise.all(parsed.data.stored.map(async (one) => ({ bytes: await this.#o.content.bytes(one.hash), mime: one.mime }))), worker: 'kept' };
    } catch {
      return undefined;
    }
  }

  /** Hand a task's output to its caller: in memory when it waits on this hub, else as content (kept by key). */
  async #settle(job: TaskJob, made: { readonly output: Json; readonly blobs: readonly Blob[] }, ranOn: 'worker' | 'hub'): Promise<JobValue> {
    if (job.boot === this.#o.boot) {
      const id = randomUUID();
      const timer = setTimeout(() => { this.#outputs.delete(id); }, OUTPUT_TTL);
      timer.unref();
      this.#outputs.set(id, { blobs: made.blobs, timer });
      if (job.key !== undefined && job.hashes !== undefined && ranOn === 'worker' && job.stash === undefined) {
        // a task anyone may ask for again (a dead letter tried again): kept by key too
        const stored = await Promise.all(made.blobs.map(async (blob) => ({ hash: (await this.#o.content.put(blob.bytes, blob.mime)).hash, mime: blob.mime })));
        await this.#o.ports.store.set(keptKey(job.key), JSON.stringify({ output: made.output, stored }), RESULT_TTL);
      }
      return { output: made.output, boot: job.boot, ranOn, local: id };
    }
    const stored = await Promise.all(made.blobs.map(async (blob) => ({ hash: (await this.#o.content.put(blob.bytes, blob.mime)).hash, mime: blob.mime })));
    if (job.key !== undefined) await this.#o.ports.store.set(keptKey(job.key), JSON.stringify({ output: made.output, stored }), RESULT_TTL);
    return { output: made.output, boot: job.boot, ranOn, stored };
  }

  /** A task's blobs, from this hub's memory or the content store. */
  async #blobsOf(value: JobValue): Promise<Blob[]> {
    if (value.local !== undefined && value.boot === this.#o.boot) {
      const kept = this.#outputs.get(value.local);
      if (kept === undefined) throw new TaskFailed('the task finished, but its output was no longer kept', 'Gone');
      clearTimeout(kept.timer);
      this.#outputs.delete(value.local);
      return [...kept.blobs];
    }
    return Promise.all((value.stored ?? []).map(async (one) => ({ bytes: await this.#o.content.bytes(one.hash), mime: one.mime })));
  }

  /** A kept result by key, with its blobs. */
  async #kept(key: string): Promise<TaskResult | undefined> {
    const kept = await this.#keptValue(key);
    if (kept === undefined) return undefined;
    try {
      return { output: kept.output, blobs: await Promise.all(kept.stored.map(async (one) => ({ bytes: await this.#o.content.bytes(one.hash), mime: one.mime }))), ranOn: 'kept' };
    } catch {
      return undefined;
    }
  }

  async #keptValue(key: string): Promise<z.infer<typeof Kept> | undefined> {
    const raw = await this.#o.ports.store.get(keptKey(key));
    if (raw === undefined) return undefined;
    const parsed = Kept.safeParse(safeJson(raw));
    return parsed.success ? parsed.data : undefined;
  }

  /** Run a task no worker takes: in a process of its own when it reads a packed file, else in the hub. */
  async #here(job: TaskJob, bytes: readonly Uint8Array[], signal: AbortSignal, ctx?: WorkContext): Promise<{ readonly output: Json; readonly blobs: readonly Blob[] }> {
    if (!tasksApart(job.task, job.input, bytes)) return this.#inline(job.task, job.input, bytes, signal);
    this.#counts.inHub += 1;
    try {
      return await runApart(this.#apart, job.task, job.input, bytes, signal);
    } catch (error) {
      if (error instanceof TaskRefused) throw new TaskFailed(error.message, error.kind);
      if (!(error instanceof FileProcessError)) throw error;
      // the hub is stopping: a queued one is done by the next hub
      if (error.why === 'stopped') throw signal.aborted ? new TaskFailed('the task was cancelled', 'Cancelled') : error;
      if (!error.broke) throw new TaskFailed(error.message, NO_PROCESS);
      for (const hash of job.hashes ?? []) await this.#o.ports.store.set(brokeKey(job.task, hash), error.message, BROKE_TTL);
      await this.#bury(job, error.message, POISON, ctx?.attempt ?? 1);
      this.#o.events?.poisoned?.({ task: job.task, item: ctx?.id ?? job.hashes?.[0] ?? job.task, pool: job.pool ?? CPU_POOL, error: error.message, ...(job.run === undefined ? {} : { run: job.run }) });
      throw new TaskFailed(error.message, POISON);
    }
  }

  /** Refuse an input that ended its reader before, with why. */
  async #refuseBroke(task: string, hashes: readonly string[] = []): Promise<void> {
    for (const hash of hashes) {
      const why = await this.#o.ports.store.get(brokeKey(task, hash));
      if (why !== undefined) throw new TaskFailed(why, POISON);
    }
  }

  /** Run a task in the hub, under its name (so a hold it causes says what it was). */
  async #inline(task: string, input: Json, bytes: readonly Uint8Array[], signal: AbortSignal): Promise<{ readonly output: Json; readonly blobs: readonly Blob[] }> {
    const def = HUB_TASKS.get(task);
    if (def === undefined) throw new TaskFailed(`there is no task ${task}`, 'NoTask');
    this.#counts.inHub += 1;
    try {
      return await during(task, () => def.run(input, bytes, signal, () => undefined));
    } catch (error) {
      if (error instanceof TaskRefused) throw new TaskFailed(error.message, error.kind);
      throw error;
    }
  }
}

/**
 * A doer that runs every task it takes at once, taking no more than `cap()` at a time: the hub leases from the queue
 * only as many tasks as its workers have slots for (or its own share when it runs them itself).
 */
export function cappedDoer(cap: () => number): Doer {
  let active = 0;
  const settled = new Set<Promise<void>>();
  return {
    available: () => Math.max(0, cap() - active),
    do: (task) => {
      active += 1;
      const running = task().catch(() => undefined).finally(() => { active -= 1; settled.delete(running); });
      settled.add(running);
    },
    done: async () => { while (settled.size > 0) await Promise.all([...settled]); },
  };
}

/** Whether a signal (if any) has aborted, read now (not narrowed by an earlier check). */
function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted ?? false;
}

/** JSON or undefined. */
function safeJson(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The key a result is kept under. */
function keptKey(key: string): string {
  return `fnloom:worker:result:${key}`;
}

/** The key an input that ended its reader is remembered under, for this version of fnloom. */
function brokeKey(task: string, hash: string): string {
  return `fnloom:worker:broke:${TASK_VERSION}:${task}:${hash}`;
}

/** The key that marks a queue item ended (answered, or failed for good), so no late result is kept for it. */
function endedKey(item: string): string {
  return `fnloom:worker:ended:${item}`;
}

/** The key a result for a queue item a worker brought early is kept under. */
function orphanKey(item: string): string {
  return `fnloom:worker:orphan:${item}`;
}
