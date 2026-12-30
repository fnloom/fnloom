/**
 * Scheduled jobs: named work the hub runs every so often while it is serving (from the moment it listens until it
 * stops taking requests). The hub's own (`content.uploads.sweep`: expired uploads; `license.check`: licenses that
 * expired while it ran) are registered here, and an extension adds its own (`HubExtension.jobs`): retention, a
 * connector's sync. A job's runs never overlap: a run still going when the next is due skips that turn. A job that
 * throws is logged and runs again next time.
 *
 * **Once across every hub.** The jobs run on `@ayepi/work` schedules over the store's own ports (the job queue
 * backend's), so when several hubs run on the same data (an update starting the new version beside the old, replicas
 * in a cluster) each occurrence fires on one hub only: its fire times are aligned to the clock (every `every` ms since
 * the epoch), one hub claims each with a `setIfNotExists` lease, and the claim enqueues a work item the hubs share. A
 * hub's own runs of one job never overlap, and across hubs a named lease (`job:<name>`) keeps two from running it at
 * once.
 *
 * **Run keys.** Each firing carries a key (`<job>:<fire time>`), given to the job: a job must be idempotent for its key
 * (a firing a stopping hub handed off is run again elsewhere with the same key); a key that already finished is not
 * run again.
 *
 * **Holds.** Asked to hold (an update moving work to another hub, or shutting down), the scheduler claims no new firings
 * and takes no new items at once. A job running then either finishes (`onHold: 'finish'`, the default) or is stopped
 * through its signal and handed back to the queue (`'handoff'`), where a hub that isn't holding runs it with the same key.
 * A stop waits for `finish` jobs (up to `finishWithin`) before stopping them; a job stopped part-way is never recorded
 * as done, so its firing runs again.
 */
import type { Logger } from '@ayepi/log';
import { createWork, defineWork, memoryBackend, WorkDelayError, type PubSub, type Queue, type Store } from '@ayepi/work';
import type { NamedLeases } from '../updates/ownership.ts';
import { systemTags, tag } from '../execution/queue-tags.ts';
import { during } from '../metrics/loop.ts';

/** What a job's run is told: the firing's key, and which attempt this is (above 1 after a handoff or a crash). */
export interface JobRunInfo {
  readonly key: string;
  readonly attempt: number;
}

/** A named job and how often it runs. */
export interface ScheduledJob {
  /** Its name, dotted like a log key (`content.uploads.sweep`); unique. */
  readonly name: string;
  /** How often it runs, in ms (at least 1000). */
  readonly every: number;
  /** Also run it once as soon as the scheduler starts (default: first after `every`). Once across hubs per interval. */
  readonly runAtStart?: boolean;
  /**
   * What it does when its hub is asked to hold while it runs: `finish` runs to the end (the default); `handoff` is
   * stopped through its signal and its firing goes back to the queue for another hub, with the same key.
   */
  readonly onHold?: 'finish' | 'handoff';
  /** Its work; the signal is aborted when the hub stops (or, for `handoff`, holds). Idempotent for `info.key`. */
  run(signal: AbortSignal, info: JobRunInfo): Promise<void>;
}

/** The ports the jobs' schedules and queue run on (the job queue backend's: the hubs on the same data share them). */
export interface JobPorts {
  readonly queue: Queue;
  readonly store: Store;
  readonly pubsub: PubSub;
}

/** What the scheduler can be given. */
export interface JobSchedulerOptions {
  /** Shared ports (default: in memory, this process only). */
  readonly ports?: JobPorts;
  /** Named leases, so one job never runs on two hubs at once (default: none, this process only). */
  readonly leases?: NamedLeases;
  /** How long a stop lets jobs that finish on hold run before stopping them (ms, default 20 000). */
  readonly finishWithin?: number;
  /** How often the queue is polled for a firing (ms). */
  readonly poll?: number;
  readonly clock?: () => number;
  /**
   * Hears a job that threw `JOB_FAILING_AFTER` firings in a row on this hub (`hub/job.failed`), once until it runs
   * cleanly again.
   */
  readonly failing?: (report: { readonly job: string; readonly error: string; readonly count: number }) => void;
  /**
   * Hears every run of a job on this hub as it ends: `done`, `failed` (it threw), `handoff` (a hold handed it on) or
   * `stopped` (a stop cut it short), and how long it ran (the hub's metrics, `observeJob`).
   */
  readonly ran?: (report: { readonly job: string; readonly status: JobRunStatus; readonly ms: number }) => void;
}

/** How a job's run on this hub ended. */
export type JobRunStatus = 'done' | 'failed' | 'handoff' | 'stopped';

/** Firings in a row a job throws before it is reported failing. */
export const JOB_FAILING_AFTER = 3;

/** A firing on the queue. */
interface Firing {
  readonly job: string;
  readonly key: string;
}

/** Thrown into a handed-off job's work item, so the queue gives it to another hub. */
class HandedOff extends Error {}

/** How long a finished key is remembered (so a firing redelivered after it finished isn't run twice). */
const DONE_TTL = 24 * 3_600_000;

/** The scheduler: jobs by name, started and stopped with the hub's port. */
export class JobScheduler {
  readonly #jobs = new Map<string, ScheduledJob>();
  readonly #log: Logger;
  readonly #clock: () => number;
  readonly #ports: JobPorts;
  readonly #leases: NamedLeases | undefined;
  readonly #running = new Map<string, { controller: AbortController; handoff: boolean }>();
  readonly #cancels = new Map<string, () => void>();
  readonly #work;
  readonly #firing;
  #stop: AbortController | undefined;
  #held = false;
  #engineStarted = false;
  /** Each job's next occurrence, as its schedule computed it. */
  readonly #due = new Map<string, number>();
  readonly #finishWithin: number;
  readonly #failing: JobSchedulerOptions['failing'];
  readonly #ran: JobSchedulerOptions['ran'];
  /** Each job's firings that threw in a row. */
  readonly #failures = new Map<string, number>();

  constructor(log: Logger, options: JobSchedulerOptions = {}) {
    this.#log = log;
    this.#failing = options.failing;
    this.#ran = options.ran;
    this.#clock = options.clock ?? Date.now;
    this.#ports = options.ports ?? memoryBackend();
    this.#leases = options.leases;
    this.#finishWithin = options.finishWithin ?? 20_000;
    const poll = options.poll ?? 1_000;
    this.#firing = defineWork('hub.job', async (firing: Firing, ctx) => {
      await this.#fire(firing, ctx.attempt);
      return ctx.void();
    }, {
      retry: { attempts: 5 }, logContext: (firing) => ({ job: firing.job, key: firing.key }),
      // every firing, scheduled or at start, carries its job's name (`job:<name>`)
      options: (firing) => ({ tags: [tag.job(firing.job)] }),
    });
    this.#work = createWork({
      work: [this.#firing] as const,
      queue: this.#ports.queue,
      store: this.#ports.store,
      pubsub: this.#ports.pubsub,
      // `type:hub.job` on every firing (and `job:<name>`, from its options), to count or hold one job's firings
      tags: systemTags,
      autoStart: false,
      pollInterval: poll,
      prefix: 'jobs:',
      // a holding hub takes nothing new; what it holds keeps its lease and heartbeat until it finishes or hands off
      backpressure: () => (this.#held ? poll : 0),
      logWith: (add, inner) => log.logWith(add, inner),
      onError: (error, phase) => { log.warn('jobs.engine', { phase, error: error instanceof Error ? error.message : String(error) }); },
    });
  }

  /** Add a job; refused for a taken name or an interval under a second. Added after `start`, it starts at once. */
  add(job: ScheduledJob): void {
    if (this.#jobs.has(job.name)) throw new Error(`a scheduled job named ${job.name} is already registered`);
    if (!Number.isFinite(job.every) || job.every < 1_000) throw new Error(`scheduled job ${job.name}: every must be at least 1000 ms`);
    this.#jobs.set(job.name, job);
    if (this.#stop !== undefined && !this.#held) this.#schedule(job);
  }

  /** The jobs' names. */
  names(): readonly string[] {
    return [...this.#jobs.keys()];
  }

  /** Whether the scheduler is holding (claims no firings, takes no items). */
  /** How many jobs this hub is running now. */
  get running(): number {
    return this.#running.size;
  }

  get held(): boolean {
    return this.#held;
  }

  /** Start every job's schedule (none while held: a hub started on hold, or in standby, fires nothing until resumed). */
  start(): void {
    if (this.#stop !== undefined) return;
    this.#stop = new AbortController();
    if (!this.#engineStarted) { this.#work.start(); this.#engineStarted = true; }
    if (!this.#held) for (const job of this.#jobs.values()) this.#schedule(job);
  }

  /**
   * Hold: claim no new firings and take no new items, at once. Jobs running now finish, or (`onHold: 'handoff'`) are
   * stopped and their firings go back to the queue for another hub.
   */
  hold(): void {
    if (this.#held) return;
    this.#held = true;
    this.#cancelSchedules();
    this.#handOff();
    this.#log.info('jobs.held', { running: [...this.#running.keys()] });
  }

  /** Stop the running jobs that hand off on hold; their firings go back to the queue. */
  #handOff(): void {
    for (const [name, running] of this.#running) {
      const job = this.#jobs.get(name);
      if (job?.onHold !== 'handoff') continue;
      running.handoff = true;
      running.controller.abort(new HandedOff(`${name} handed off: its hub is holding`));
    }
  }

  /** Take firings and items again after a hold. */
  resume(): void {
    if (!this.#held) return;
    this.#held = false;
    if (this.#stop !== undefined) for (const job of this.#jobs.values()) this.#schedule(job);
    this.#log.info('jobs.resumed', {});
  }

  /**
   * Stop: claim no more firings, hand off the jobs that do that on hold, let the ones that finish (`onHold: 'finish'`)
   * run to the end for up to `finishWithin` ms (default the scheduler's), then stop the rest through their signal.
   * A job stopped part-way is never recorded as done: its firing goes back to the queue and runs again, with its key.
   */
  async stop(finishWithin: number = this.#finishWithin): Promise<void> {
    this.#held = true;
    this.#cancelSchedules();
    this.#handOff();
    const deadline = this.#clock() + finishWithin;
    while (this.#running.size > 0 && this.#clock() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    if (this.#running.size > 0) this.#log.warn('jobs.stopped-unfinished', { jobs: [...this.#running.keys()], finishWithin });
    this.#stop?.abort();
    this.#stop = undefined;
    if (this.#engineStarted) { this.#engineStarted = false; await this.#work.stop(); }
    await this.#leases?.releaseAll();
  }

  /** Run one job now (tests, an admin's "run now"); false when it was already running here, or the hub is holding. */
  async runNow(name: string): Promise<boolean> {
    const job = this.#jobs.get(name);
    if (job === undefined) throw new Error(`no scheduled job named ${name}`);
    if (this.#held) return false;
    return (await this.#run(job, { key: `${name}:now:${String(this.#clock())}`, attempt: 1 })) !== 'busy';
  }

  /** A firing taken from the queue: run its job, once per key. */
  async #fire(firing: Firing, attempt: number): Promise<void> {
    const job = this.#jobs.get(firing.job);
    // a job only another hub has (an extension this one lacks): the firing goes back for it
    if (job === undefined) throw new WorkDelayError({ delay: 5_000 });
    const doneKey = `jobs:done:${firing.key}`;
    if (await this.#ports.store.get(doneKey) !== undefined) return;
    if (this.#held) throw new HandedOff(`${job.name}: this hub is holding`);
    // one hub at a time per job: another hub running it now means this turn is skipped
    if (this.#leases !== undefined && await this.#leases.keep(`job:${job.name}`) === undefined) {
      this.#log.info('job.skipped', { job: job.name, key: firing.key, reason: 'running on another hub' });
      return;
    }
    try {
      const ended = await this.#run(job, { key: firing.key, attempt });
      // handed off, or stopped part-way by a stop: it runs again (here or on another hub) with the same key
      if (ended === 'handoff' || ended === 'stopped') throw new HandedOff(`${job.name} ${ended === 'handoff' ? 'handed off' : 'stopped before it finished'}`);
      if (ended === 'done') await this.#ports.store.set(doneKey, '1', DONE_TTL);
    } finally {
      await this.#leases?.release(`job:${job.name}`);
    }
  }

  /**
   * Run a job here: `busy` when it is running here already, `handoff` when a hold stopped it to hand it on, `stopped`
   * when a stop cut it short, else `done` (a job that threw is logged and counts as done: the next occurrence runs).
   */
  async #run(job: ScheduledJob, info: JobRunInfo): Promise<'busy' | 'done' | 'handoff' | 'stopped'> {
    if (this.#running.has(job.name)) return 'busy';
    const controller = new AbortController();
    const stopped = this.#stop?.signal;
    const onStop = (): void => { controller.abort(stopped?.reason); };
    stopped?.addEventListener('abort', onStop, { once: true });
    const running = { controller, handoff: false };
    this.#running.set(job.name, running);
    const began = this.#clock();
    let threw = false;
    try {
      await during(`job ${job.name}`, () => job.run(controller.signal, info));
      this.#failures.delete(job.name);
    } catch (error) {
      threw = true;
      if (!running.handoff) {
        this.#log.warn('job.failed', { job: job.name, key: info.key }, error);
        const count = (this.#failures.get(job.name) ?? 0) + 1;
        this.#failures.set(job.name, count);
        if (count === JOB_FAILING_AFTER) this.#failing?.({ job: job.name, error: error instanceof Error ? error.message : String(error), count });
      }
    } finally {
      this.#running.delete(job.name);
      stopped?.removeEventListener('abort', onStop);
    }
    const ended = running.handoff ? 'handoff' : controller.signal.aborted ? 'stopped' : 'done';
    try { this.#ran?.({ job: job.name, status: ended === 'done' && threw ? 'failed' : ended, ms: Math.max(0, this.#clock() - began) }); } catch { /* a listener never changes how the job ended */ }
    return ended;
  }

  /** The next fire time after `now`, aligned to the clock so every hub computes the same occurrences. */
  #next(job: ScheduledJob, now: number): number {
    return (Math.floor(now / job.every) + 1) * job.every;
  }

  #schedule(job: ScheduledJob): void {
    if (this.#cancels.has(job.name)) return;
    const cancel = this.#work.schedule({
      name: `hub.job.${job.name}`,
      next: (now) => {
        const at = this.#next(job, now);
        this.#due.set(job.name, at);
        return at;
      },
      // keyed by the occurrence it fires for (the schedule computes the next one only after this)
      run: () => this.#firing({ job: job.name, key: `${job.name}:${String(this.#due.get(job.name) ?? Math.floor(this.#clock() / job.every) * job.every)}` }),
    });
    this.#cancels.set(job.name, cancel);
    if (job.runAtStart === true) void this.#atStart(job);
  }

  /** A job that runs at start: once across hubs per interval (the first hub to start in it). */
  async #atStart(job: ScheduledJob): Promise<void> {
    try {
      const slot = Math.floor(this.#clock() / job.every);
      if (!await this.#ports.store.setIfNotExists(`jobs:start:${job.name}:${String(slot)}`, '1', job.every)) return;
      this.#work.enqueue(this.#firing({ job: job.name, key: `${job.name}:start:${String(slot)}` }));
    } catch (error) {
      this.#log.warn('job.start.failed', { job: job.name }, error);
    }
  }

  #cancelSchedules(): void {
    for (const cancel of this.#cancels.values()) cancel();
    this.#cancels.clear();
  }
}
