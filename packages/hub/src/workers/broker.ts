/**
 * The hub's side of every worker connection: the launcher's local workers on the local channel (`paths.ts`), and
 * remote workers on the hub's `/workers` WebSocket (`remote.ts`). It checks who each worker is (the data folder's
 * token for a local one; a pool token, a one-time join token or a key it joined with for a remote one), and hands
 * tasks to workers with a free slot in the pool a task asks for. Workers never touch the database: the hub leases work
 * from the queue on their behalf (`hub-tasks.ts`) and gives them only the inputs a task names (bytes, or for a local
 * worker the path of a content file it may read).
 *
 * Each task a worker runs is under a **lease**: a token the hub signs naming the queue item (`leases.ts`). The hub ends
 * a lease when the task is cancelled, runs past its time, or its worker goes away; a result that comes later on an
 * ended lease is **refused** (counted, logged and told to the worker), so a slow or stale worker can never answer for
 * work that moved on. A cancelled task gets a grace period to stop; a local worker still busy after it is ended (the
 * launcher starts a fresh one), since a task deep in a parser can't stop by itself.
 *
 * **Reconnects.** A remote worker that drops its connection keeps its leases for a grace period
 * (`FNLOOM_WORKER_RECONNECT_GRACE`): reconnecting, it says which leases it still holds and they carry on. A worker that
 * reaches a hub that never leased its task (the hub restarted, or drained for an update) says so too: that hub takes
 * the task over when it leases the item (`adopt`), or keeps a result that arrives first for whoever leases it
 * (`onOrphan`), so a long task isn't run twice.
 */
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { rmSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { resolve as resolvePath } from 'node:path';
import type { Logger } from '@ayepi/log';
import type { Json, WorkerView } from '@fnloom/core';
import type { LeaseTokens } from './leases.ts';
import {
  socketChannel, WORKER_PROTOCOL, WorkerMessage, type Blob, type Channel, type ChannelEvents, type Frame, type HubMessage, type TaskFile, type WorkerAuth,
} from './protocol.ts';

/** How long a new connection has to say hello. */
const HELLO_TIMEOUT = 10_000;
/** The pool the hub's own tasks run in. */
export const CPU_POOL = 'cpu';
/** The most progress reports a lease passes on per second. */
const PROGRESS_PER_SECOND = 4;
/** Refused hellos from one address in a minute before it is turned away without a look. */
const REFUSALS_PER_MINUTE = 20;
/** Remote sockets that haven't proved themselves yet, from one address and in all: more are closed at once. */
export const UNPROVEN_PER_ADDRESS = 8;
export const UNPROVEN_TOTAL = 64;

/** A failed lease: the worker that held it, where it runs, and for how long by the hub's clock. */
export interface LeaseHeld {
  readonly worker: string;
  readonly placement: 'local' | 'remote';
  readonly ms: number;
}

/** The failed leases' `LeaseHeld`, by the error they failed with (`leaseHeldOf`). */
const leasesHeld = new WeakMap<Error, LeaseHeld>();

/** Which worker held the lease a task failed on, and how long by the hub's clock; undefined when no worker held it. */
export function leaseHeldOf(error: unknown): LeaseHeld | undefined {
  return error instanceof Error ? leasesHeld.get(error) : undefined;
}

/** The worker went away while it ran a task (it crashed, ran out of memory, or was ended): try again elsewhere. */
export class WorkerLost extends Error {
  override readonly name = 'WorkerLost';
}

/** The task ran past its time on a worker: its lease ended, and it is tried again. */
export class WorkerTimedOut extends Error {
  override readonly name = 'WorkerTimedOut';
}

/** The task was cancelled while a worker ran it. */
export class WorkerCancelled extends Error {
  override readonly name = 'WorkerCancelled';
}

/** This hub let its workers go (it is stopping or handing over): the task goes back on the queue, no attempt spent. */
export class WorkerReleased extends Error {
  override readonly name = 'WorkerReleased';
}

/** The task failed on the worker: `retry` says whether trying again may help; `kind` is its error's name. */
export class WorkerTaskFailed extends Error {
  override readonly name = 'WorkerTaskFailed';
  readonly retry: boolean;
  readonly kind: string | undefined;

  constructor(message: string, retry: boolean, kind?: string) {
    super(message);
    this.retry = retry;
    this.kind = kind;
  }
}

/** What a task gave back. */
export interface DispatchResult {
  readonly output: Json;
  readonly blobs: readonly Blob[];
  /** The worker that ran it. */
  readonly worker: string;
  /** It was a task the worker already ran when this hub leased it (taken over, not run again). */
  readonly resumed?: boolean;
  /** Where the worker runs, and what the task took there, as it said. */
  readonly placement?: 'local' | 'remote';
  readonly compute?: { readonly wallMs: number; readonly cpuMs: number } | undefined;
  /** How long the worker held the lease, by the hub's clock: what a remote worker is charged for at least. */
  readonly leaseMs?: number | undefined;
}

/** What the broker tells the hub (its auditable worker events). */
export interface BrokerEvents {
  joined(event: { worker: string; id: string; placement: 'local' | 'remote'; identity: string; pools: readonly string[]; version: string; address?: string | undefined }): void;
  left(event: { worker: string; id: string; placement: 'local' | 'remote'; identity: string }): void;
  refused(event: { id: string; placement: 'local' | 'remote'; why: string; address?: string | undefined }): void;
}

/** How far a task has got, as its worker said. */
export interface TaskProgress {
  readonly done: number;
  readonly total?: number | undefined;
  readonly note?: string | undefined;
}

/** One input of a task: its bytes in memory, or content by hash (and, on disk, its path). */
export interface TaskInputRef {
  readonly bytes?: Uint8Array | undefined;
  readonly hash?: string | undefined;
  /** The content file on this machine, for a local worker that may read the content folder. */
  readonly path?: string | undefined;
  readonly size?: number | undefined;
  /** Read its bytes (content by hash), for a worker that can't read the content folder itself. */
  readonly load?: (() => Promise<Uint8Array>) | undefined;
}

/** How to run one task. */
export interface DispatchOptions {
  /** How long to wait for a free worker (Infinity: until one frees up). */
  readonly wait: number;
  readonly timeout: number;
  readonly signal: AbortSignal;
  /** The pool whose workers may run it (default `cpu`). */
  readonly pool?: string | undefined;
  /** The queue item it is for: the lease names it, so a result can reach the next hub. */
  readonly item?: string | undefined;
  readonly onProgress?: ((progress: TaskProgress) => void) | undefined;
}

/** Who a remote worker is, once its proof checks out. */
export interface RemoteIdentity {
  /** What it proved itself as (`token:<id>`, `key:<fingerprint>`): its leases survive a reconnect only as the same. */
  readonly identity: string;
  /** The name the Workers page shows. */
  readonly name: string;
  /** The pools it may serve. */
  readonly pools: readonly string[];
  readonly labels: readonly string[];
  /** It joined just now with a one-time token. */
  readonly paired?: boolean;
}

/** Checks remote workers' proofs (`remote.ts`). */
export interface RemoteGate {
  check(auth: WorkerAuth | undefined, nonce: string, worker: { readonly id: string; readonly address?: string | undefined }): Promise<RemoteIdentity | { readonly refused: string }>;
  /** Told when a remote worker is seen (it connected, or answered). */
  seen?(identity: string): void;
}

/** A task on a worker, until it settles. */
interface Lease {
  readonly lease: string;
  readonly task: string;
  readonly item: string | undefined;
  readonly resolve: (result: DispatchResult) => void;
  readonly reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  readonly unlisten: () => void;
  readonly onProgress: ((progress: TaskProgress) => void) | undefined;
  lastProgress: number;
}

/** A connected worker. */
interface Conn {
  readonly channel: Channel;
  readonly placement: 'local' | 'remote';
  /** What a remote worker is asked to sign. */
  readonly nonce: string;
  id: string;
  name: string;
  identity: string;
  pid: number;
  version: string;
  tasks: ReadonlySet<string>;
  pools: ReadonlySet<string>;
  labels: readonly string[];
  slots: number;
  state: 'hello' | 'checking' | 'ready' | 'draining' | 'parked' | 'replaced';
  readonly leases: Map<string, Lease>;
  /** Leases told to stop, not answered yet (each holds a slot until it is, or the grace ends). */
  readonly stopping: Map<string, { readonly task: string; readonly timer: ReturnType<typeof setTimeout> }>;
  /** Leases another hub (or this one before a restart) gave it, by queue item: it runs them still. */
  readonly holding: Map<string, string>;
  /** Slots taken by tasks being handed to it. */
  reserved: number;
  contentDir: string | undefined;
  host: string | undefined;
  cpus: number | undefined;
  gpus: ReadonlyArray<{ readonly name: string; readonly vramMb: number }>;
  sandboxed: boolean;
  done: number;
  failed: number;
  memoryMb: number;
  connectedAt: number;
  lastSeenAt: number;
}

/** What the broker needs. */
export interface BrokerOptions {
  readonly log: Pick<Logger, 'info' | 'warn'>;
  readonly clock: () => number;
  /** The token local workers must say (`paths.ts`). */
  readonly token: string;
  /** The hub's version: only workers on it are given work. */
  readonly version: string;
  /** How long a cancelled task has to stop before its worker is ended. */
  readonly grace: number;
  /** End a worker process (default: `process.kill`; its launcher starts a new one). */
  readonly kill?: (pid: number) => void;
  /** Lease tokens (default: random ones no other hub can read). */
  readonly leases?: () => LeaseTokens | undefined;
  /** Read content by hash, for a worker that can't read the content folder itself. */
  readonly load?: (hash: string) => Promise<Uint8Array>;
  /** The hub's content folder (files on disk); a local worker that may read it is handed paths. */
  readonly contentDir?: string | undefined;
  /** Checks remote workers (absent: remote workers are refused). */
  readonly remote?: RemoteGate | undefined;
  /** How long a remote worker's leases wait for it to reconnect. */
  readonly reconnectGrace?: number;
  /**
   * How long after it starts listening the hub waits for its workers to come back before it runs their work itself
   * (a worker that kept running a task across the restart hands it over instead of it running twice). Default 0.
   */
  readonly startupWait?: number;
  /**
   * A result for a lease this hub didn't give (its worker kept running while another hub, or this one before a
   * restart, gave it): keep it for whoever leases the item. Resolves to whether it was kept.
   */
  readonly onOrphan?: (item: string, result: DispatchResult) => Promise<boolean>;
  /** Told when a worker joins, leaves or is refused. */
  readonly events?: Partial<BrokerEvents> | undefined;
}

/** A worker waiting to be handed out, or a caller waiting for one. */
interface Waiter {
  readonly task: string;
  readonly pool: string;
  /** The queue item it is for: a worker that joins holding it takes it over. */
  readonly item: string | undefined;
  readonly give: (got: Got | undefined) => void;
}

/** A worker for a task: with a free slot, or holding the task already (`adopt`: its lease). */
interface Got {
  readonly conn: Conn;
  readonly adopt?: string;
}

/** The hub's end of every worker connection. */
export class WorkerBroker {
  readonly #o: BrokerOptions;
  readonly #conns = new Set<Conn>();
  readonly #waiting: Waiter[] = [];
  /** Remote workers' leases waiting for them to reconnect, by identity and worker id. */
  readonly #detached = new Map<string, { readonly leases: Map<string, Lease>; readonly timer: ReturnType<typeof setTimeout> }>();
  /** Refused hellos per address this minute. */
  readonly #refusals = new Map<string, { count: number; since: number }>();
  #server: Server | undefined;
  /** When it started listening. */
  #startedAt: number | undefined;
  #refused = 0;
  #closing = false;
  /** Listeners told when the workers change (one connects, leaves, or finishes a task). */
  readonly #changed = new Set<() => void>();

  constructor(options: BrokerOptions) {
    this.#o = options;
  }

  /**
   * Listen for local workers at `path`, taking it over once another hub on the same data and port lets it go: during
   * an update's handover the old hub holds the channel until it exits, and the new one (waiting as a standby) takes it
   * then, so the workers, which reconnect to the same channel, move to it. Resolves once listening (true), or when
   * `stop` aborts the wait (false). `waiting` is told once while it waits.
   */
  async listenWhenFree(path: string, options: { readonly every?: number; readonly signal?: AbortSignal; readonly waiting?: (error: unknown) => void } = {}): Promise<boolean> {
    let told = false;
    for (;;) {
      if (options.signal?.aborted === true || this.#closing) return false;
      try {
        await this.listen(path);
        return true;
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && (error.code === 'EADDRINUSE' || error.code === 'EACCES'))) throw error;
        if (!told) { told = true; options.waiting?.(error); }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, options.every ?? 1_000);
          timer.unref();
          options.signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
        });
      }
    }
  }

  /** Whether it is listening for local workers now. */
  get listening(): boolean {
    return this.#server !== undefined;
  }

  /** Listen for local workers at `path`; a stale socket file left by a hub that crashed is removed first. */
  async listen(path: string): Promise<void> {
    const server = createServer((socket) => { this.#acceptLocal(socket); });
    const tryListen = (): Promise<void> => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => { server.off('error', reject); resolve(); });
    });
    try {
      await tryListen();
    } catch (error) {
      if (process.platform === 'win32' || !(error instanceof Error) || !('code' in error) || error.code !== 'EADDRINUSE' || await answers(path)) throw error;
      rmSync(path, { force: true });
      await tryListen();
    }
    this.#server = server;
    this.#startedAt = this.#o.clock();
    const wait = this.#o.startupWait ?? 0;
    if (wait > 0) {
      // once warm, callers still waiting for a worker nobody serves have the hub run their tasks
      setTimeout(() => {
        for (const waiter of [...this.#waiting]) {
          if (!this.serves(waiter.task, waiter.pool)) { this.#waiting.splice(this.#waiting.indexOf(waiter), 1); waiter.give(undefined); }
        }
      }, wait + 10).unref();
    }
  }

  /**
   * Let every worker go: tasks they run go back on the queue (`WorkerReleased`, no attempt spent) and the workers
   * reconnect to the next hub, where what they still run is taken over.
   */
  async close(): Promise<void> {
    this.#closing = true;
    const server = this.#server;
    this.#server = undefined;
    for (const conn of [...this.#conns]) {
      for (const lease of [...conn.leases.values()]) this.#settle(conn, lease, new WorkerReleased('this hub let its workers go'));
      conn.channel.close();
    }
    for (const [key, detached] of this.#detached) {
      clearTimeout(detached.timer);
      for (const lease of detached.leases.values()) { clearTimeout(lease.timer); lease.unlisten(); lease.reject(new WorkerReleased('this hub let its workers go')); }
      this.#detached.delete(key);
    }
    for (const waiter of this.#waiting.splice(0)) waiter.give(undefined);
    if (server !== undefined) await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  }

  /** Whether any worker that can run `task` in `pool` on the hub's version is connected (busy or not). */
  serves(task: string, pool: string = CPU_POOL): boolean {
    return [...this.#conns].some((conn) => this.#usable(conn, task, pool));
  }

  /** The slots of the workers serving `pool`, and how many are in use. */
  slots(pool: string = CPU_POOL): { readonly total: number; readonly used: number } {
    let total = 0;
    let used = 0;
    for (const conn of this.#conns) {
      if (!this.#ready(conn) || !conn.pools.has(pool)) continue;
      total += conn.slots;
      used += Math.min(conn.slots, usedSlots(conn));
    }
    return { total, used };
  }

  /** How many results came on an ended lease and were refused. */
  get refused(): number {
    return this.#refused;
  }

  /** Be told when workers come, go or free up. */
  onChange(listener: () => void): () => void {
    this.#changed.add(listener);
    return () => { this.#changed.delete(listener); };
  }

  /** Tell the local workers to end once they have finished what they run (the admin switched the pool off). */
  park(): number {
    let parked = 0;
    for (const conn of this.#conns) {
      if (conn.placement !== 'local' || conn.state !== 'ready') continue;
      conn.state = 'parked';
      void conn.channel.send({ type: 'park' } satisfies HubMessage);
      parked += 1;
    }
    if (parked > 0) { this.#o.log.info('workers.parked', { workers: parked }); this.#notify(); }
    return parked;
  }

  /** Close the connections of remote workers that proved themselves as `identity` (it was revoked). */
  disconnect(match: (identity: string) => boolean): number {
    let closed = 0;
    for (const conn of [...this.#conns]) {
      if (conn.placement !== 'remote' || !match(conn.identity)) continue;
      conn.state = 'replaced';
      for (const lease of [...conn.leases.values()]) this.#settle(conn, lease, new WorkerLost(`worker ${conn.name} was removed while it ran ${lease.task}`));
      conn.channel.close();
      closed += 1;
    }
    for (const [key, detached] of [...this.#detached]) {
      if (!match(key.slice(0, key.lastIndexOf('/')))) continue;
      clearTimeout(detached.timer);
      this.#detached.delete(key);
      for (const lease of detached.leases.values()) { clearTimeout(lease.timer); lease.unlisten(); lease.reject(new WorkerLost('the worker was removed')); }
    }
    return closed;
  }

  /** What the remote workers connected now proved themselves as (`key:<fingerprint>`, `token:<id>`, `pool:<name>`). */
  identities(): string[] {
    return [...this.#conns].filter((conn) => conn.placement === 'remote' && conn.state !== 'hello' && conn.state !== 'checking').map((conn) => conn.identity);
  }

  /** The connected workers, as the Workers page lists them. */
  views(): WorkerView[] {
    return [...this.#conns].filter((conn) => conn.state !== 'hello' && conn.state !== 'checking' && conn.state !== 'replaced').map((conn) => {
      const running = [...conn.leases.values()].map((lease) => lease.task);
      const stopping = [...conn.stopping.values()].map((stop) => stop.task);
      const state = conn.state === 'draining' ? 'draining' : conn.state === 'parked' ? 'parked' : running.length > 0 ? 'busy' : stopping.length > 0 ? 'stopping' : 'idle';
      const task = running[0] ?? stopping[0];
      return {
        id: conn.id, name: conn.name, placement: conn.placement, pid: conn.pid, version: conn.version, current: conn.version === this.#o.version,
        state, ...(task === undefined ? {} : { task }), running: running.length + stopping.length + conn.holding.size, slots: conn.slots,
        pools: [...conn.pools], labels: [...conn.labels],
        ...(conn.channel.address === undefined ? {} : { address: conn.channel.address }), ...(conn.host === undefined ? {} : { host: conn.host }),
        ...(conn.cpus === undefined ? {} : { cpus: conn.cpus }), ...(conn.gpus.length === 0 ? {} : { gpus: conn.gpus.map((gpu) => ({ ...gpu })) }), sandboxed: conn.sandboxed,
        done: conn.done, failed: conn.failed, memoryMb: conn.memoryMb, connectedAt: conn.connectedAt, lastSeenAt: conn.lastSeenAt,
      } satisfies WorkerView;
    });
  }

  /**
   * Run a task on a worker: one with a free slot now, or the next to free up within `wait` ms. Resolves to undefined
   * when no worker can run it (none connected, or none freed up in time): the caller runs it in the hub. Rejects with
   * `WorkerLost`, `WorkerTimedOut`, `WorkerCancelled`, `WorkerReleased` or `WorkerTaskFailed`.
   */
  async run(task: string, input: Json, inputs: readonly TaskInputRef[], options: DispatchOptions): Promise<DispatchResult | undefined> {
    const pool = options.pool ?? CPU_POOL;
    if (options.item !== undefined) {
      const adopted = this.adopt(options.item, task, options);
      if (adopted !== undefined) return adopted;
    }
    const got = await this.#acquire(task, pool, options.wait, options.signal, options.item);
    if (got === undefined) return undefined;
    if (got.adopt !== undefined) {
      this.#o.log.info('workers.task.adopted', { worker: got.conn.name, task, item: options.item });
      return this.#track(got.conn, got.adopt, task, options.item, options, true);
    }
    return this.#dispatch(got.conn, task, input, inputs, options);
  }

  /**
   * Whether this hub is still waiting for its workers to come back after it started (they reconnect within a couple of
   * seconds): until then, work waits for them rather than running in the hub.
   */
  #warmingUp(): boolean {
    return this.#startedAt !== undefined && this.#o.clock() - this.#startedAt < (this.#o.startupWait ?? 0);
  }

  /**
   * Take over a task a worker already runs for queue item `item` (it was given it before this hub leased the item):
   * resolves as `run` does when its result comes. Undefined when no connected worker holds it.
   */
  adopt(item: string, task: string, options: Pick<DispatchOptions, 'timeout' | 'signal' | 'onProgress'>): Promise<DispatchResult> | undefined {
    for (const conn of this.#conns) {
      const lease = conn.holding.get(item);
      if (lease === undefined || !this.#ready(conn)) continue;
      conn.holding.delete(item);
      this.#o.log.info('workers.task.adopted', { worker: conn.name, task, item });
      return this.#track(conn, lease, task, item, options, true);
    }
    return undefined;
  }

  /** Accept a remote worker's WebSocket (its channel): it is challenged, and must prove itself in time. */
  acceptRemote(make: (events: ChannelEvents) => Channel): void {
    const nonce = randomBytes(24).toString('base64url');
    const conn = this.#newConn(make, 'remote', nonce);
    if (conn === undefined) return;
    void conn.channel.send({ type: 'challenge', nonce, protocol: WORKER_PROTOCOL } satisfies HubMessage);
  }

  /** An idle worker for `task` in `pool`, or the next to free up within `wait` ms; undefined when none is connected or in time. */
  #acquire(task: string, pool: string, wait: number, signal: AbortSignal, item: string | undefined): Promise<Got | undefined> {
    if (signal.aborted) return Promise.reject(new WorkerCancelled('the task was cancelled'));
    const free = this.#freeFor(task, pool);
    if (free !== undefined) {
      free.reserved += 1;
      return Promise.resolve({ conn: free });
    }
    const warming = this.#warmingUp();
    if ((!this.serves(task, pool) && !warming) || wait <= 0) return Promise.resolve(undefined);
    // with no worker yet while the hub starts, wait for them only as long as they take to come back
    const until = this.serves(task, pool) ? wait : Math.min(wait, (this.#startedAt ?? 0) + (this.#o.startupWait ?? 0) - this.#o.clock());
    return new Promise((resolve, reject) => {
      const done = (got: Got | undefined, error?: Error): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', aborted);
        const at = this.#waiting.indexOf(waiter);
        if (at >= 0) this.#waiting.splice(at, 1);
        if (error !== undefined) reject(error); else resolve(got);
      };
      const waiter: Waiter = { task, pool, item, give: (got) => { done(got); } };
      const aborted = (): void => { done(undefined, new WorkerCancelled('the task was cancelled')); };
      const timer = Number.isFinite(until) ? setTimeout(() => {
        // still nobody for it once the hub is warm: the hub runs it; else it keeps waiting for a slot
        if (!this.serves(task, pool) || Number.isFinite(wait)) done(undefined);
      }, Math.max(0, until)) : undefined;
      signal.addEventListener('abort', aborted, { once: true });
      this.#waiting.push(waiter);
    });
  }

  /** The least busy worker with a free slot for `task` in `pool` (local ones first on a tie: no bytes cross a network). */
  #freeFor(task: string, pool: string): Conn | undefined {
    let best: Conn | undefined;
    let load = Infinity;
    for (const conn of this.#conns) {
      if (!this.#usable(conn, task, pool) || usedSlots(conn) >= conn.slots) continue;
      const share = usedSlots(conn) / conn.slots + (conn.placement === 'local' ? 0 : 0.001);
      if (share < load) { best = conn; load = share; }
    }
    return best;
  }

  #ready(conn: Conn): boolean {
    return conn.state === 'ready' && !conn.channel.closed;
  }

  /** Whether a worker can run a task: ready, on the hub's version, carrying the task and serving the pool. */
  #usable(conn: Conn, task: string, pool: string): boolean {
    return this.#ready(conn) && conn.version === this.#o.version && conn.tasks.has(task) && conn.pools.has(pool);
  }

  /** Hand a worker's free slots to the callers waiting for one it can serve. */
  #handOut(conn: Conn): void {
    while (this.#ready(conn) && conn.version === this.#o.version && usedSlots(conn) < conn.slots) {
      const at = this.#waiting.findIndex((waiter) => conn.tasks.has(waiter.task) && conn.pools.has(waiter.pool));
      if (at < 0) return;
      const [waiter] = this.#waiting.splice(at, 1);
      conn.reserved += 1;
      waiter?.give({ conn });
    }
  }

  async #dispatch(conn: Conn, task: string, input: Json, inputs: readonly TaskInputRef[], options: DispatchOptions): Promise<DispatchResult> {
    const lease = this.#o.leases?.()?.mint(options.item ?? randomUUID()) ?? `${randomUUID()}.local.lease`;
    // a local worker that may read the hub's content folder is handed paths; anyone else gets the bytes
    const readsFiles = conn.placement === 'local' && conn.contentDir !== undefined && this.#o.contentDir !== undefined && samePath(conn.contentDir, this.#o.contentDir);
    const files: TaskFile[] = [];
    const blobs: Uint8Array[] = [];
    try {
      for (const [at, one] of inputs.entries()) {
        if (readsFiles && one.path !== undefined) { files.push({ at, path: one.path, size: one.size ?? 0 }); continue; }
        if (one.bytes !== undefined) { blobs.push(one.bytes); continue; }
        if (one.load !== undefined) { blobs.push(await one.load()); continue; }
        if (one.hash === undefined || this.#o.load === undefined) throw new WorkerTaskFailed(`${task} has an input with no bytes`, false, 'BadInput');
        blobs.push(await this.#o.load(one.hash));
      }
    } catch (error) {
      conn.reserved = Math.max(0, conn.reserved - 1);
      this.#handOut(conn);
      throw error;
    }
    conn.reserved = Math.max(0, conn.reserved - 1);
    const settled = this.#track(conn, lease, task, options.item, options);
    void conn.channel.send({ type: 'task', lease, task, input, ...(files.length === 0 ? {} : { files }) } satisfies HubMessage, blobs).then((sent) => {
      const current = conn.leases.get(lease);
      if (!sent && current !== undefined) this.#settle(conn, current, new WorkerLost(`worker ${conn.name} went away before it took ${task}`));
    });
    return settled;
  }

  /** Keep a lease on a worker until its result, failure, time-out or cancel. */
  #track(conn: Conn, lease: string, task: string, item: string | undefined, options: Pick<DispatchOptions, 'timeout' | 'signal' | 'onProgress'>, resumed = false): Promise<DispatchResult> {
    return new Promise<DispatchResult>((resolve, reject) => {
      const aborted = (): void => {
        const current = this.#leaseOf(lease);
        if (current !== undefined) this.#endLease(current.conn, current.lease, new WorkerCancelled('the task was cancelled'), true);
      };
      const unlisten = (): void => { options.signal.removeEventListener('abort', aborted); };
      const timer = setTimeout(() => {
        const current = this.#leaseOf(lease);
        if (current === undefined) return;
        this.#o.log.warn('workers.task.timeout', { worker: current.conn.name, task, ms: options.timeout });
        this.#endLease(current.conn, current.lease, new WorkerTimedOut(`${task} ran past ${options.timeout} ms on worker ${current.conn.name}`), true);
      }, options.timeout);
      // what the lease took, by the hub's clock, goes with its end (a result, or a failure), for metering
      const leasedAt = this.#o.clock();
      const held = (): number => Math.max(0, this.#o.clock() - leasedAt);
      const done = (result: DispatchResult): void => { resolve({ ...result, leaseMs: held(), ...(resumed ? { resumed: true } : {}) }); };
      const failed = (error: Error): void => { leasesHeld.set(error, { worker: conn.name || conn.id, placement: conn.placement, ms: held() }); reject(error); };
      conn.leases.set(lease, { lease, task, item, resolve: done, reject: failed, timer, unlisten, onProgress: options.onProgress, lastProgress: 0 });
      options.signal.addEventListener('abort', aborted, { once: true });
      if (options.signal.aborted) aborted();
      this.#notify();
    });
  }

  /** A lease on a connected worker, by its token. */
  #leaseOf(token: string): { conn: Conn; lease: Lease } | undefined {
    for (const conn of this.#conns) {
      const lease = conn.leases.get(token);
      if (lease !== undefined) return { conn, lease };
    }
    return undefined;
  }

  /** Settle a lease with an error (it no longer runs anywhere this hub can see). */
  #settle(conn: Conn, lease: Lease, error: Error): void {
    if (conn.leases.get(lease.lease) !== lease) return;
    conn.leases.delete(lease.lease);
    clearTimeout(lease.timer);
    lease.unlisten();
    lease.reject(error);
  }

  /**
   * End a worker's lease with an error. `stop`: the worker may still be running it (cancelled, timed out), so it is
   * asked to stop; a local worker that hasn't within the grace period is ended, a remote one's slot is given back.
   */
  #endLease(conn: Conn, lease: Lease, error: Error, stop: boolean): void {
    this.#settle(conn, lease, error);
    if (!stop || conn.channel.closed) return;
    void conn.channel.send({ type: 'cancel', lease: lease.lease } satisfies HubMessage);
    const timer = setTimeout(() => {
      if (!conn.stopping.has(lease.lease)) return;
      conn.stopping.delete(lease.lease);
      if (conn.placement === 'remote') {
        this.#o.log.warn('workers.slot.given-back', { worker: conn.name, task: lease.task, why: 'it did not stop a cancelled task in time' });
        this.#handOut(conn);
        this.#notify();
        return;
      }
      this.#o.log.warn('workers.ended', { worker: conn.id, pid: conn.pid, task: lease.task, why: 'it did not stop a cancelled task in time' });
      try { (this.#o.kill ?? ((pid: number) => { process.kill(pid); }))(conn.pid); } catch (killError) { this.#o.log.warn('workers.end.failed', { worker: conn.id, error: String(killError) }); }
      conn.channel.close();
    }, this.#o.grace);
    timer.unref();
    conn.stopping.set(lease.lease, { task: lease.task, timer });
    this.#notify();
  }

  #newConn(make: (events: ChannelEvents) => Channel, placement: 'local' | 'remote', nonce: string): Conn | undefined {
    const now = this.#o.clock();
    const made: { conn?: Conn } = {};
    const channel = make({
      frame: (frame) => { if (made.conn !== undefined) this.#onFrame(made.conn, frame); },
      close: () => { if (made.conn !== undefined) this.#onClose(made.conn); },
      bad: (error) => { this.#o.log.warn('workers.frame.bad', { worker: made.conn?.name, error: String(error) }); },
    });
    if (placement === 'remote' && this.#turnedAway(channel.address)) {
      void channel.send({ type: 'refused', reason: 'too many refused tries from this address: wait a minute' } satisfies HubMessage).finally(() => { channel.close(); });
      return undefined;
    }
    if (placement === 'remote' && this.#tooManyUnproven(channel.address)) {
      this.#o.log.warn('workers.unproven.closed', { address: channel.address });
      channel.close();
      return undefined;
    }
    const conn: Conn = {
      channel, placement, nonce, id: '', name: '', identity: placement, pid: 0, version: '', tasks: new Set(), pools: new Set(), labels: [], slots: 1, state: 'hello',
      leases: new Map(), stopping: new Map(), holding: new Map(), reserved: 0, contentDir: undefined, host: undefined, cpus: undefined, gpus: [], sandboxed: false,
      done: 0, failed: 0, memoryMb: 0, connectedAt: now, lastSeenAt: now,
    };
    made.conn = conn;
    this.#conns.add(conn);
    setTimeout(() => { if (conn.state === 'hello' || conn.state === 'checking') conn.channel.close(); }, HELLO_TIMEOUT).unref();
    return conn;
  }

  /** A new local connection: it must say hello with the token in time. */
  #acceptLocal(socket: Socket): void {
    this.#newConn((events) => socketChannel(socket, events), 'local', '');
  }

  /** Whether there are too many remote sockets that haven't proved themselves yet: from this address, or in all. */
  #tooManyUnproven(address: string | undefined): boolean {
    let total = 0;
    let fromAddress = 0;
    for (const conn of this.#conns) {
      if (conn.placement !== 'remote' || (conn.state !== 'hello' && conn.state !== 'checking')) continue;
      total += 1;
      if (conn.channel.address === address) fromAddress += 1;
    }
    return total >= UNPROVEN_TOTAL || fromAddress >= UNPROVEN_PER_ADDRESS;
  }

  /** Whether an address has been refused too often this minute. */
  #turnedAway(address: string | undefined): boolean {
    const key = address ?? '?';
    const now = this.#o.clock();
    const seen = this.#refusals.get(key);
    if (seen === undefined || now - seen.since > 60_000) return false;
    return seen.count >= REFUSALS_PER_MINUTE;
  }

  #refuse(conn: Conn, reason: string, why: string, id: string): void {
    const key = conn.channel.address ?? '?';
    const now = this.#o.clock();
    const seen = this.#refusals.get(key);
    if (seen === undefined || now - seen.since > 60_000) this.#refusals.set(key, { count: 1, since: now }); else seen.count += 1;
    void conn.channel.send({ type: 'refused', reason } satisfies HubMessage).finally(() => { conn.channel.close(); });
    this.#o.log.warn('workers.refused', { worker: id, placement: conn.placement, address: conn.channel.address, why });
    this.#o.events?.refused?.({ id, placement: conn.placement, why, ...(conn.channel.address === undefined ? {} : { address: conn.channel.address }) });
  }

  #onClose(conn: Conn): void {
    this.#conns.delete(conn);
    for (const stop of conn.stopping.values()) clearTimeout(stop.timer);
    conn.stopping.clear();
    const leases = [...conn.leases.values()];
    if (conn.state !== 'replaced' && leases.length > 0) {
      if (conn.placement === 'remote' && !this.#closing) {
        // a remote worker may come back: its leases wait for it a while
        const key = `${conn.identity}/${conn.id}`;
        const timer = setTimeout(() => {
          const detached = this.#detached.get(key);
          if (detached === undefined) return;
          this.#detached.delete(key);
          for (const lease of detached.leases.values()) { clearTimeout(lease.timer); lease.unlisten(); lease.reject(new WorkerLost(`worker ${conn.name} went away while it ran ${lease.task} and didn't come back`)); }
        }, this.#o.reconnectGrace ?? 30_000);
        timer.unref();
        this.#detached.set(key, { leases: new Map(conn.leases), timer });
        conn.leases.clear();
        this.#o.log.info('workers.dropped', { worker: conn.name, leases: leases.length, waiting: this.#o.reconnectGrace ?? 30_000 });
      } else {
        for (const lease of leases) this.#settle(conn, lease, new WorkerLost(`worker ${conn.name || conn.id} went away while it ran ${lease.task}`));
      }
    }
    if (conn.state !== 'hello' && conn.state !== 'checking') {
      this.#o.log.info('workers.left', { worker: conn.name || conn.id, pid: conn.pid, placement: conn.placement });
      this.#o.events?.left?.({ worker: conn.name || conn.id, id: conn.id, placement: conn.placement, identity: conn.identity });
    }
    // with no worker left for them, callers waiting for one run their tasks in the hub
    for (const waiter of [...this.#waiting]) {
      if (!this.serves(waiter.task, waiter.pool) && !this.#warmingUp()) {
        this.#waiting.splice(this.#waiting.indexOf(waiter), 1);
        waiter.give(undefined);
      }
    }
    this.#notify();
  }

  #onFrame(conn: Conn, frame: Frame): void {
    const parsed = WorkerMessage.safeParse(frame.message);
    if (!parsed.success) { this.#o.log.warn('workers.message.bad', { worker: conn.name }); conn.channel.close(); return; }
    const message = parsed.data;
    conn.lastSeenAt = this.#o.clock();
    if (conn.state === 'hello') {
      if (message.type !== 'hello') { conn.channel.close(); return; }
      void this.#hello(conn, message).catch((error: unknown) => {
        this.#o.log.warn('workers.hello.failed', { worker: message.id, error: String(error) });
        conn.channel.close();
      });
      return;
    }
    if (conn.state === 'checking' || conn.state === 'replaced') return;
    switch (message.type) {
      case 'hello': return;
      case 'status':
        Object.assign(conn, { memoryMb: message.memoryMb, done: message.done, failed: message.failed });
        return;
      case 'draining':
        conn.state = 'draining';
        this.#o.log.info('workers.draining', { worker: conn.name });
        this.#notify();
        return;
      case 'progress': {
        const lease = conn.leases.get(message.lease);
        if (lease?.onProgress === undefined) return;
        const now = this.#o.clock();
        if (now - lease.lastProgress < 1_000 / PROGRESS_PER_SECOND) return;
        lease.lastProgress = now;
        lease.onProgress({ done: message.done, total: message.total, note: message.note });
        return;
      }
      case 'result':
      case 'fail':
        this.#answer(conn, message, frame.blobs);
        return;
    }
  }

  async #hello(conn: Conn, message: Extract<WorkerMessage, { type: 'hello' }>): Promise<void> {
    if (message.protocol !== WORKER_PROTOCOL) {
      this.#refuse(conn, `this hub speaks worker protocol ${WORKER_PROTOCOL}`, 'protocol', message.id);
      return;
    }
    let identity: RemoteIdentity;
    if (conn.placement === 'local') {
      if (!sameToken(message.token, this.#o.token)) { this.#refuse(conn, 'wrong token', 'token', message.id); return; }
      identity = { identity: 'local', name: message.id, pools: message.pools, labels: message.labels };
    } else {
      const gate = this.#o.remote;
      if (gate === undefined) { this.#refuse(conn, 'this hub takes no remote workers', 'remote off', message.id); return; }
      conn.state = 'checking';
      const checked = await gate.check(message.auth, conn.nonce, { id: message.id, address: conn.channel.address });
      if (conn.channel.closed) return;
      if ('refused' in checked) { this.#refuse(conn, checked.refused, 'auth', message.id); return; }
      identity = checked;
      gate.seen?.(identity.identity);
    }
    const pools = conn.placement === 'local' ? message.pools : identity.pools.filter((pool) => message.pools.includes(pool) || message.pools.length === 0);
    Object.assign(conn, {
      id: message.id, name: identity.name, identity: identity.identity, pid: message.pid, version: message.version, tasks: new Set(message.tasks),
      pools: new Set(pools.length > 0 ? pools : identity.pools), labels: [...new Set([...identity.labels, ...(conn.placement === 'local' ? [] : message.labels)])],
      slots: message.slots, done: message.done, failed: message.failed, memoryMb: message.memoryMb, contentDir: message.contentDir, host: message.host,
      cpus: message.cpus, gpus: message.gpus ?? [], sandboxed: message.sandboxed === true, state: 'ready',
    });
    this.#resume(conn, message.holding);
    await conn.channel.send({ type: 'welcome', name: conn.name, pools: [...conn.pools], ...(identity.paired === true ? { paired: true } : {}) } satisfies HubMessage);
    this.#o.log.info('workers.joined', {
      worker: conn.name, id: conn.id, placement: conn.placement, pid: conn.pid, version: conn.version, current: conn.version === this.#o.version,
      pools: [...conn.pools], slots: conn.slots, holding: message.holding.length, ...(conn.channel.address === undefined ? {} : { address: conn.channel.address }),
    });
    this.#o.events?.joined?.({
      worker: conn.name, id: conn.id, placement: conn.placement, identity: conn.identity, pools: [...conn.pools], version: conn.version,
      ...(conn.channel.address === undefined ? {} : { address: conn.channel.address }),
    });
    this.#handOut(conn);
    this.#notify();
  }

  /**
   * The leases a worker says it holds as it connects: those this hub was waiting on (it dropped and came back, or an
   * older connection of the same worker is still open) carry on; the rest are another hub's, kept for `adopt`.
   */
  #resume(conn: Conn, holding: readonly string[]): void {
    const key = `${conn.identity}/${conn.id}`;
    const waiting = new Map<string, Lease>();
    const detached = this.#detached.get(key);
    if (detached !== undefined) {
      clearTimeout(detached.timer);
      this.#detached.delete(key);
      for (const [token, lease] of detached.leases) waiting.set(token, lease);
    }
    for (const other of [...this.#conns]) {
      if (other === conn || other.identity !== conn.identity || other.id !== conn.id || other.placement !== conn.placement) continue;
      // the same worker on a connection that hasn't noticed it dropped: this one replaces it
      for (const [token, lease] of other.leases) waiting.set(token, lease);
      other.leases.clear();
      other.state = 'replaced';
      other.channel.close();
    }
    const held = new Set(holding);
    for (const [token, lease] of waiting) {
      if (held.has(token)) {
        conn.leases.set(token, lease);
        held.delete(token);
      } else {
        clearTimeout(lease.timer);
        lease.unlisten();
        lease.reject(new WorkerLost(`worker ${conn.name} came back without ${lease.task}`));
      }
    }
    const tokens = this.#o.leases?.();
    for (const token of held) {
      const item = tokens?.item(token);
      if (item !== undefined) conn.holding.set(item, token);
    }
    if (conn.leases.size > 0) this.#o.log.info('workers.resumed', { worker: conn.name, leases: conn.leases.size });
    // callers already waiting for an item it holds take it over
    for (const waiter of [...this.#waiting]) {
      const token = waiter.item === undefined ? undefined : conn.holding.get(waiter.item);
      if (token === undefined || waiter.item === undefined) continue;
      conn.holding.delete(waiter.item);
      this.#waiting.splice(this.#waiting.indexOf(waiter), 1);
      waiter.give({ conn, adopt: token });
    }
  }

  /** A worker's result or failure. */
  #answer(conn: Conn, message: Extract<WorkerMessage, { type: 'result' | 'fail' }>, blobs: Uint8Array[]): void {
    const lease = conn.leases.get(message.lease);
    if (lease === undefined) {
      this.#unleased(conn, message, blobs);
      return;
    }
    conn.leases.delete(message.lease);
    clearTimeout(lease.timer);
    lease.unlisten();
    if (message.type === 'result') {
      conn.done += 1;
      if (message.mimes.length !== blobs.length) {
        lease.reject(new WorkerTaskFailed(`worker ${conn.name} sent ${blobs.length} blobs for ${message.mimes.length} types`, true));
      } else {
        lease.resolve({
          output: message.output, blobs: blobs.map((bytes, i) => ({ bytes, mime: message.mimes[i] ?? 'application/octet-stream' })), worker: conn.name, placement: conn.placement,
          ...(message.compute === undefined ? {} : { compute: message.compute }),
        });
        void conn.channel.send({ type: 'took', lease: message.lease } satisfies HubMessage);
      }
    } else {
      conn.failed += 1;
      lease.reject(new WorkerTaskFailed(message.error, message.retry, message.kind));
    }
    this.#handOut(conn);
    this.#notify();
  }

  /**
   * An answer on a lease this hub isn't waiting on: one it ended (refused, `late`), or one another hub gave (kept for
   * whoever leases the item, when its token holds).
   */
  #unleased(conn: Conn, message: Extract<WorkerMessage, { type: 'result' | 'fail' }>, blobs: Uint8Array[]): void {
    const stopped = conn.stopping.get(message.lease);
    if (stopped !== undefined) {
      clearTimeout(stopped.timer);
      conn.stopping.delete(message.lease);
    }
    const item = stopped === undefined ? this.#o.leases?.()?.item(message.lease) : undefined;
    if (item !== undefined && conn.holding.get(item) === message.lease) conn.holding.delete(item);
    if (message.type === 'result' && item !== undefined && this.#o.onOrphan !== undefined && message.mimes.length === blobs.length) {
      const result: DispatchResult = { output: message.output, blobs: blobs.map((bytes, i) => ({ bytes, mime: message.mimes[i] ?? 'application/octet-stream' })), worker: conn.name };
      void this.#o.onOrphan(item, result).then((kept) => {
        if (kept) this.#o.log.info('workers.result.kept', { worker: conn.name, item, why: 'another hub gave its lease' });
        void conn.channel.send({ type: kept ? 'took' : 'late', lease: message.lease } satisfies HubMessage);
      }, () => { void conn.channel.send({ type: 'late', lease: message.lease } satisfies HubMessage); });
    } else if (message.type === 'result') {
      // a result on an ended lease is refused
      this.#refused += 1;
      this.#o.log.warn('workers.result.refused', { worker: conn.name, lease: message.lease, why: 'its lease had ended' });
      void conn.channel.send({ type: 'late', lease: message.lease } satisfies HubMessage);
    }
    // the worker is free again once it has answered for the task it was told to stop
    this.#handOut(conn);
    this.#notify();
  }

  #notify(): void {
    for (const listener of [...this.#changed]) listener();
  }
}

/** The slots a worker has in use: its leases, those told to stop, those it holds from before, and those being handed to it. */
function usedSlots(conn: Conn): number {
  return conn.leases.size + conn.stopping.size + conn.holding.size + conn.reserved;
}

/** Whether two folder paths are the same folder. */
function samePath(a: string, b: string): boolean {
  const x = resolvePath(a);
  const y = resolvePath(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/** Whether two tokens are the same, in constant time. */
function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Whether something answers on a socket path (a live hub), so a stale file is only removed when nothing does. */
function answers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(path);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => { resolve(false); });
  });
}
