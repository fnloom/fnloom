/**
 * The run queue and the LLM queue, on `@ayepi/work` (durable on the hub's SQLite ports in production, in memory in
 * tests). Every LLM call shares one doer (`llmDoer`): a rate cap on call starts across all models
 * that admits the most urgent waiting call first (interactive work before background work) into fixed call slots. Agent iterations are LLM jobs on that doer, and forwarded system requests
 * run on it too, so priorities and limits hold for both. Runs are queued by priority and run at most
 * `FNLOOM_RUN_CONCURRENCY` at a time per system.
 *
 * Handlers settle their run themselves; the queue only retries what is transient (rate limits, a budget waiting for
 * its window), by rescheduling without spending an attempt.
 *
 * **Priority on the queue.** Each item is pushed with its run's priority rank (`priorityRank`: urgent 3, interactive 2,
 * normal 1, background 0) as `PushOptions.priority`, so on a queue that orders by it (SQLite, Postgres, memory) every
 * hub leases chat work before background work, and the doers then order what a hub holds by the same rank. Priority is
 * strict on the queue as it already was in the doers: background work waits only while more urgent work is visible.
 * Nothing ages it, on purpose: urgent and interactive work is bounded by people (a chat runs one turn at a time, and an
 * agent queues its next model call only when the last one ended); runs lease without a cap (`unlimitedDoer`: a poll
 * takes every visible run, background ones included, and only the per-system slots order them); only model calls
 * lease up to the free call slots. Background work so waits behind chats for as long as people keep them busy, never
 * behind a backlog that grows on its own.
 *
 * **Tags.** Every item carries `type:<work>`, and a run's work its run, root, chat and person (`queue-tags.ts`), so
 * queued work is counted and listed by them (`QueueView`) and cancelled by tag across hubs (`cancelQueued`), which
 * also reaches an item another hub queued.
 */
import { doWith, type Doer } from '@ayepi/core/doer';
import { rateLimitedDoer, type RateLimitedDoer, type RateLimitStore } from '@ayepi/rate';
import { createWork, defineWork, priorityDoer, unlimitedDoer, WorkDelayError, type PubSub, type Queue, type QueueRemoveFilter, type Store } from '@ayepi/work';
import type { LlmJob, Priority, RunId, RunJob, SystemName } from '@fnloom/core';
import { BudgetRefused, causeOf, LlmRateLimited } from './errors.ts';
import { StepRetry } from './failures.ts';
import { priorityRank } from './limits.ts';
import { classifyEnvelope, systemTags, tag } from './queue-tags.ts';
import type { ExecutionBase } from './ports.ts';
import { during } from '../metrics/loop.ts';

/**
 * The work engine's own message that wakes its idle workers (`@ayepi/work` subscribes to its pub/sub for it, and sends
 * it itself when held work is released): published when an item is queued, it ends the poll loop's idle wait
 * (`FNLOOM_QUEUE_POLL`) on this hub at once, and on the hubs sharing its queue when its pub/sub reaches them.
 */
export const WAKE = JSON.stringify({ kind: 'wake' });

/** What the queues hand their jobs to. */
export interface QueueHandlers {
  run(job: RunJob, signal: AbortSignal): Promise<void>;
  llm(job: LlmJob, signal: AbortSignal): Promise<void>;
}

/** The ayepi ports the queues run on. */
export interface QueuePorts {
  readonly work: { readonly queue: Queue; readonly store: Store; readonly pubsub: PubSub };
  readonly rate?: RateLimitStore | undefined;
}

/** When to run a queued job. */
export interface JobOptions {
  readonly delay?: number;
  readonly deadline?: number;
  /** Queue tags (`queue-tags.ts`: `runTags`), besides the `type:` every item has. */
  readonly tags?: readonly string[];
}

/** A queue that can bring rows queued before tags up to date (the store's SQLite queue does). */
export interface UpgradableQueue extends Queue {
  adoptUntagged?(classify: (body: string) => readonly string[]): Promise<number>;
}

/** Whether an error is the engine saying no queue of the system can do what was asked (a backend without tags). */
function unsupported(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith('no queue of this work system supports');
}

/**
 * The wait a transient LLM failure asks for (a rate limit, or a budget whose rule says wait), or undefined when the
 * failure is not transient.
 */
export function transientDelay(error: unknown): number | undefined {
  const limited = causeOf(error, LlmRateLimited);
  if (limited !== undefined) return Math.max(1, limited.retryAfter);
  // a step whose model call failed for a passing reason, tried again after its wait (`failures.ts`)
  const retry = causeOf(error, StepRetry);
  if (retry !== undefined) return Math.max(1, retry.wait);
  return causeOf(error, BudgetRefused)?.wait;
}

/** What the LLM doer is sized by. */
export interface LlmDoerOptions {
  /** Calls running at once. */
  readonly max: number;
  /** Call starts allowed per `window`, across all models. */
  readonly limit: number;
  readonly window: number;
  /** Where the rate is counted (the hub's SQLite rate store in production). */
  readonly store?: RateLimitStore | undefined;
  readonly now?: () => number;
}

/**
 * The LLM doer: a rate cap on call starts that admits waiting calls most urgent first, then oldest, into `max` call
 * slots. The slots take no buffer, so a call is admitted only into a free slot and an urgent call never waits
 * behind background calls already handed on.
 */
export function llmDoer(options: LlmDoerOptions): RateLimitedDoer {
  return rateLimitedDoer({
    limit: options.limit,
    window: options.window,
    algorithm: 'sliding-window',
    prefix: 'llm:all:',
    order: 'priority',
    doer: priorityDoer({ max: options.max, buffer: 0 }),
    ...(options.store === undefined ? {} : { store: options.store }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
}

/** The two queues and the doers behind them. */
export class ExecutionQueues {
  readonly #deps: Pick<ExecutionBase, 'settings' | 'log'>;
  readonly #handlers: QueueHandlers;
  readonly #llmDoer: Doer;
  readonly #slots = new Map<SystemName, Doer>();
  readonly #work;
  readonly #queue: UpgradableQueue;
  readonly #runWork;
  readonly #llmWork;
  /** Holding: the engine takes no new work (in-flight work keeps its leases and finishes). */
  #held = false;
  /** Model calls running on this hub's call slots now (agent iterations and forwarded system requests). */
  #llmRunning = 0;

  constructor(deps: Pick<ExecutionBase, 'settings' | 'log'>, ports: QueuePorts, handlers: QueueHandlers) {
    this.#deps = deps;
    this.#handlers = handlers;
    this.#queue = ports.work.queue;
    const { queue, execution } = deps.settings;
    this.#llmDoer = llmDoer({
      max: queue.FNLOOM_LLM_CONCURRENCY,
      limit: execution.FNLOOM_LLM_RATE_LIMIT,
      window: execution.FNLOOM_LLM_RATE_WINDOW,
      store: ports.rate,
    });
    this.#runWork = defineWork('run', async (job: RunJob, ctx) => {
      await during('run', () => this.#handlers.run(job, ctx.signal));
      return ctx.void();
    }, { retry: { attempts: 1 }, doer: unlimitedDoer(), logContext: (job) => ({ run: job.run }) });
    this.#llmWork = defineWork('llm', async (job: LlmJob, ctx) => {
      this.#llmRunning += 1;
      try {
        await during('model call', () => this.#handlers.llm(job, ctx.signal));
      } catch (error) {
        const delay = transientDelay(error);
        if (delay === undefined) throw error;
        this.#deps.log.info('llm.deferred', { run: job.run, iteration: job.iteration, delay });
        throw new WorkDelayError({ delay });
      } finally {
        this.#llmRunning -= 1;
      }
      return ctx.void();
    }, { retry: { attempts: 1 }, doer: this.#llmDoer, logContext: (job) => ({ run: job.run, turn: job.turn, iteration: job.iteration }) });
    this.#work = createWork({
      work: [this.#runWork, this.#llmWork] as const,
      queue: ports.work.queue,
      store: ports.work.store,
      pubsub: ports.work.pubsub,
      // every item says what it is; a run's work adds its run, root, chat and person (`enqueueRun`, `enqueueLlm`)
      tags: systemTags,
      autoStart: false,
      pollInterval: execution.FNLOOM_QUEUE_POLL,
      // a hub asked to hold (an update moving work to another hub, a stop) leases nothing new; other hubs on the
      // same queue take it. Work it already holds keeps its leases and heartbeats until it finishes.
      backpressure: () => (this.#held ? execution.FNLOOM_QUEUE_POLL : 0),
      logWith: (add, inner) => deps.log.logWith(add, inner),
      onError: (error, phase) => { deps.log.warn('work.engine', { phase, error: error instanceof Error ? error.message : String(error) }); },
      // an item on the queue wakes the idle workers at once, so a chat's run and its model call never wait out a poll
      // (`WAKE`); the engine wakes them only when held work is released
      onEvent: (event) => {
        if (event.kind !== 'queued') return;
        void Promise.resolve(ports.work.pubsub.publish(WAKE)).catch((error: unknown) => { deps.log.warn('work.wake.failed', { error: error instanceof Error ? error.message : String(error) }); });
      },
    });
  }

  /** Queue a run; returns the work item id (for cancelling it while queued). */
  enqueueRun(job: RunJob, options: JobOptions = {}): string {
    return this.#work.enqueue(this.#runWork(job), { priority: priorityRank(job.priority), ...options }).id;
  }

  /** Queue an agent iteration; returns the work item id. */
  enqueueLlm(job: LlmJob, options: JobOptions = {}): string {
    return this.#work.enqueue(this.#llmWork(job), { priority: priorityRank(job.priority), ...(job.session === undefined ? {} : { group: job.session }), ...options }).id;
  }

  /** The model calls running on this hub's call slots now, and how many slots there are (`FNLOOM_LLM_CONCURRENCY`). */
  llmBusy(): { readonly running: number; readonly max: number } {
    return { running: this.#llmRunning, max: this.#deps.settings.queue.FNLOOM_LLM_CONCURRENCY };
  }

  /** Cancel a queued or running job; false when it has already finished. */
  cancel(id: string, reason?: string): Promise<boolean> {
    return this.#work.cancel(id, reason);
  }

  /**
   * Cancel every queued item carrying the tags, whichever hub queued it: each ends cancelled as `cancel` ends one (its
   * waiters are answered, its group settles). Items a worker holds run on (cancel those by id). Resolves to how many
   * it cancelled; 0 on a queue that can't remove by tag (callers still cancel by id and settle each run themselves).
   * Not the queue's raw `remove`, which would leave the engine's waiters hanging.
   */
  async cancelQueued(filter: Omit<QueueRemoveFilter, 'limit'>, reason?: string): Promise<number> {
    try {
      const cancelled = await this.#work.cancelQueued(filter, reason);
      if (cancelled > 0) this.#deps.log.info('queues.cancelled', { tags: [...(filter.tags ?? []), ...(filter.anyTag ?? [])], cancelled });
      return cancelled;
    } catch (error) {
      if (unsupported(error)) return 0;
      throw error;
    }
  }

  /**
   * Stop a run's queued work everywhere: what is queued for it on any hub (its `run:` tag), and the job this hub queued
   * for it by id (which also reaches one a worker just leased). Resolves to whether anything was stopped.
   */
  async cancelRun(run: RunId, reason: string, job?: string): Promise<boolean> {
    const tagged = await this.cancelQueued({ tags: [tag.run(run)] }, reason);
    const byId = job === undefined ? false : await this.#work.cancel(job, reason);
    return tagged > 0 || byId;
  }

  /** The queue the runs and model calls are on (`QueueView` counts and lists it). */
  get queue(): Queue {
    return this.#queue;
  }

  /**
   * Bring items queued before tags (a data folder from 0.9.0, or an older hub beside this one) up to date: their tags
   * from their envelopes (`classifyEnvelope`), and their priority, so a queue that orders by it leases them right.
   * Resolves to how many it classified (0 on a queue without tags, or with nothing to classify).
   */
  async upgrade(): Promise<number> {
    const adopted = (await this.#queue.adoptUntagged?.(classifyEnvelope)) ?? 0;
    if (adopted > 0) this.#deps.log.info('queues.upgraded', { items: adopted });
    return adopted;
  }

  /**
   * Pause queued work carrying a tag on every hub on this queue: it stays queued and spends no attempt until released.
   * For an admin's "pause this kind of work" (an enterprise control, later), never for an update's handover: a hold is
   * cluster-wide, and a handover holds one hub (`hold()`). Rejects on a queue without holds.
   */
  holdTag(held: string, info?: unknown): Promise<void> {
    this.#deps.log.info('queues.tag-held', { tag: held });
    return this.#work.hold(held, info);
  }

  /** Release a held tag; idle workers wake at once. */
  releaseTag(held: string): Promise<void> {
    this.#deps.log.info('queues.tag-released', { tag: held });
    return this.#work.release(held);
  }

  /** The held tags (none on a queue without holds). */
  async heldTags(): Promise<ReadonlyArray<{ readonly tag: string; readonly info?: unknown; readonly createdAt: number }>> {
    try {
      return await this.#work.holds();
    } catch (error) {
      if (unsupported(error)) return [];
      throw error;
    }
  }

  /** Run an LLM call on the shared LLM doer, at a priority (forwarded system requests use this). */
  llm<T>(priority: Priority, task: () => Promise<T>): Promise<T> {
    return doWith(this.#llmDoer, async () => {
      this.#llmRunning += 1;
      try {
        return await task();
      } finally {
        this.#llmRunning -= 1;
      }
    }, { priority: priorityRank(priority) });
  }

  /** Run a run's work in its system's slots, so no system runs more than its share at once. */
  slot<T>(system: SystemName, priority: Priority, task: () => Promise<T>): Promise<T> {
    let doer = this.#slots.get(system);
    if (doer === undefined) {
      doer = priorityDoer({ max: this.#deps.settings.queue.FNLOOM_RUN_CONCURRENCY });
      this.#slots.set(system, doer);
    }
    return doWith(doer, task, { priority: priorityRank(priority) });
  }

  start(): void {
    this.#work.start();
  }

  /** Stop leasing new runs and model calls (other hubs on the same queue take them); work in flight carries on. */
  hold(): void {
    if (this.#held) return;
    this.#held = true;
    this.#deps.log.info('queues.held', {});
  }

  /** Lease again after a hold. */
  resume(): void {
    if (!this.#held) return;
    this.#held = false;
    this.#deps.log.info('queues.resumed', {});
  }

  /** Whether the queues are holding. */
  get held(): boolean {
    return this.#held;
  }

  stop(): Promise<void> {
    return this.#work.stop();
  }
}
