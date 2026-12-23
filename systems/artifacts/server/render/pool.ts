/**
 * Heavy rendering off the system's event loop: one worker thread (`worker.ts`) runs the jobs (`jobs.ts`) one at a time,
 * so the link keeps answering the hub's heartbeat and the supervisor's checks while a diagram is laid out, a picture
 * drawn or a document typeset. Each job has a time limit counted from when the worker starts it: a job over it is
 * answered with `RenderTimedOut` and the worker is stopped (a held thread can't be interrupted any other way), and the
 * next job starts a fresh one. A worker that dies fails only the job it was running. Imports run in a pool of their own
 * (`import/offload.ts`), with a heap limit and a new thread for each file.
 */
import { Worker } from 'node:worker_threads';

/** The role a worker of this pool is started in (`workerData.role`), which the entry reads to serve jobs. */
export const RENDER_WORKER_ROLE = 'fnloom-artifacts-render';
/** The role of a worker that reads files for import (`import/worker.ts`). */
export const IMPORT_WORKER_ROLE = 'fnloom-artifacts-import';

/** A job that ran over its time limit and was stopped. */
export class RenderTimedOut extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RenderTimedOut';
  }
}

/** A job the worker answered with an error: its name, message and any details (a Typst compile's problems). */
export interface JobError {
  readonly name: string;
  readonly message: string;
  readonly problems?: unknown;
}

/** What the worker posts back for one job. */
export type JobAnswer = { readonly id: number; readonly ok: true; readonly value: unknown } | { readonly id: number; readonly ok: false; readonly error: JobError };

/** One job waiting or running. */
interface Pending {
  readonly job: string;
  readonly args: unknown[];
  readonly timeout: number;
  readonly late: string;
  readonly done: (value: unknown) => void;
  readonly fail: (error: unknown) => void;
}

/** How the pool starts its worker. */
export interface RenderPoolOptions {
  /** The module the worker runs (the system's entry, which serves jobs when started in `RENDER_WORKER_ROLE`). */
  readonly entry: URL;
  /** How long a job may run unless it names its own limit (ms). */
  readonly timeout: number;
  /** Turn a job's error answer back into an error (a Typst compile's `TypstFailed`). */
  readonly revive?: (error: JobError) => Error;
  /** The role its worker is started in, when it isn't the renderer's. */
  readonly role?: string;
  /** The heap (MB) its worker may use: past it the worker dies, not the system. */
  readonly heapMb?: number;
  /** Stop the worker after each job, so what one job left behind never reaches the next. */
  readonly fresh?: boolean;
  /** The error for a job whose worker died, from why it did. */
  readonly died?: (why: string) => Error;
  /** Told when the worker is stopped or dies, for the log. */
  readonly onStopped?: (why: string, job: string) => void;
}

/** One render worker and its queue. */
export class RenderPool {
  readonly #options: RenderPoolOptions;
  readonly #queue: Pending[] = [];
  #worker: Worker | undefined;
  #running: { readonly id: number; readonly pending: Pending; readonly timer: ReturnType<typeof setTimeout> } | undefined;
  #nextId = 1;
  #closed = false;

  constructor(options: RenderPoolOptions) {
    this.#options = options;
  }

  /**
   * Run `job` with `args` in the worker; `late` is the error's words when it runs over `timeout` (ms). Jobs run one
   * at a time, in order.
   */
  run(job: string, args: unknown[], limits: { timeout?: number | undefined; late: string }): Promise<unknown> {
    if (this.#closed) { return Promise.reject(new Error('The renderer is stopped.')); }
    return new Promise((done, fail) => {
      this.#queue.push({ job, args, timeout: limits.timeout ?? this.#options.timeout, late: limits.late, done, fail });
      this.#pump();
    });
  }

  /** Stop the worker; waiting jobs fail. */
  async close(): Promise<void> {
    this.#closed = true;
    const stopped = new Error('The renderer is stopped.');
    for (const pending of this.#queue.splice(0)) { pending.fail(stopped); }
    if (this.#running !== undefined) { clearTimeout(this.#running.timer); this.#running.pending.fail(stopped); this.#running = undefined; }
    await this.#stopWorker();
  }

  #start(): Worker {
    const worker = new Worker(this.#options.entry, {
      workerData: { role: this.#options.role ?? RENDER_WORKER_ROLE },
      ...(this.#options.heapMb === undefined ? {} : { resourceLimits: { maxOldGenerationSizeMb: this.#options.heapMb } }),
    });
    worker.on('message', (answer: JobAnswer) => { this.#answered(worker, answer); });
    worker.on('error', (error) => { this.#died(worker, `it failed: ${error.message}`); });
    worker.on('exit', (code) => { this.#died(worker, `it exited with code ${String(code)}`); });
    return worker;
  }

  #pump(): void {
    if (this.#running !== undefined || this.#closed) { return; }
    const pending = this.#queue.shift();
    if (pending === undefined) { this.#worker?.unref(); return; }
    let worker: Worker;
    try {
      worker = this.#worker ?? this.#start();
    } catch (error) {
      pending.fail(error);
      this.#pump();
      return;
    }
    this.#worker = worker;
    worker.ref();
    const id = this.#nextId++;
    const timer = setTimeout(() => { this.#timedOut(id); }, pending.timeout);
    this.#running = { id, pending, timer };
    worker.postMessage({ id, job: pending.job, args: pending.args });
  }

  #answered(worker: Worker, answer: JobAnswer): void {
    const running = this.#running;
    if (worker !== this.#worker || running?.id !== answer.id) { return; }
    clearTimeout(running.timer);
    this.#running = undefined;
    if (answer.ok) {
      running.pending.done(answer.value);
    } else {
      running.pending.fail(this.#options.revive?.(answer.error) ?? Object.assign(new Error(answer.error.message), { name: answer.error.name }));
    }
    if (this.#options.fresh === true) { void this.#stopWorker().then(() => { this.#pump(); }); return; }
    this.#pump();
  }

  #timedOut(id: number): void {
    const running = this.#running;
    if (running?.id !== id) { return; }
    this.#running = undefined;
    this.#options.onStopped?.(`a job ran over ${String(running.pending.timeout)} ms`, running.pending.job);
    running.pending.fail(new RenderTimedOut(running.pending.late));
    void this.#stopWorker().then(() => { this.#pump(); });
  }

  #died(worker: Worker, why: string): void {
    if (worker !== this.#worker) { return; }
    this.#worker = undefined;
    const running = this.#running;
    if (running === undefined) { return; }
    clearTimeout(running.timer);
    this.#running = undefined;
    this.#options.onStopped?.(why, running.pending.job);
    running.pending.fail(this.#options.died?.(why) ?? new Error(`The renderer stopped while working (${why}); try again.`));
    this.#pump();
  }

  async #stopWorker(): Promise<void> {
    const worker = this.#worker;
    this.#worker = undefined;
    if (worker !== undefined) { await worker.terminate().catch(() => undefined); }
  }
}
