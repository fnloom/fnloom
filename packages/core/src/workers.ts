/**
 * Workers: the hub's heavy work (converting files people add, the pictures of scanned PDF pages, packing and unpacking
 * system zips) runs in worker processes beside the hub, so one big spreadsheet never holds every chat, page and socket
 * while it converts. The launcher (`fnloom start`, `npm run dev`) keeps a small local pool of them (2, or 1 on a
 * machine with 4 cores or fewer); they lease their work through the hub, never from the database, and work runs in the
 * hub as before whenever no worker answers.
 *
 * The admin's switch (the `workers` hub option) turns the pool's use on or off for the whole hub; off, the hub does
 * the work itself, as it always did, and the launcher's local workers end. A pool can be paused (its queued tasks wait;
 * a person waiting has theirs done in the hub). The Workers page also shows how responsive the hub is (the delay of its
 * event loop and the longest times something held it), the tasks that failed for good (dead letters, which an admin
 * can try again), and the remote workers: other machines that joined with a token an admin made, or a pool token the
 * hub was started with (`FNLOOM_WORKER_POOL_TOKENS`).
 */
import { z } from 'zod';
import { ActorId, Timestamp } from './primitives.ts';

/** The hub option keyed `workers`. */
export const WORKERS_OPTION = 'workers';

/** A worker pool's name: `cpu` (the hub's own heavy work), `gpu`, or one an admin names. */
export const WorkerPoolName = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/, 'lower-case letters, digits, dots and dashes');
export type WorkerPoolName = z.infer<typeof WorkerPoolName>;

/**
 * Models served by GPU pools that scale: a call to one waits for a GPU worker to answer and says so ("Starting a GPU
 * worker, usually 2–5 minutes"), up to `waitMs` (default 5 minutes); past it, while the model is cold, calls someone
 * waits on go to `fallback` (`provider/model`) when set and the model policy allows it. Background work just waits.
 */
export const GpuModelsSetting = z.object({
  models: z.array(z.string().min(1).max(200)).max(64),
  waitMs: z.number().int().min(10_000).max(3_600_000).optional(),
  fallback: z.string().min(1).max(200).optional(),
});
export type GpuModelsSetting = z.infer<typeof GpuModelsSetting>;

/**
 * What worker compute costs, in US dollars per hour: a CPU pool's tasks by the CPU time they used, a GPU pool's (`gpu`,
 * `gpu-…`) by their running time. Set, each task a run asked for is a compute line in the spend ledger, charged to the
 * run's person (the hub's own work to the hub), counted by their budgets like model spend. Unset: off.
 */
export const ComputePrices = z.object({
  cpuHour: z.number().min(0).max(1_000).optional(),
  gpuHour: z.number().min(0).max(10_000).optional(),
});
export type ComputePrices = z.infer<typeof ComputePrices>;

/** The admin's switch: whether the hub hands its heavy work to workers, the pools paused (their tasks wait), GPU models and compute prices. */
export const WorkersSetting = z.object({
  enabled: z.boolean(), paused: z.array(WorkerPoolName).max(64).optional(), gpu: GpuModelsSetting.optional(), compute: ComputePrices.optional(),
});
export type WorkersSetting = z.infer<typeof WorkersSetting>;

/** Before any admin chose: on (work falls back to the hub when no worker answers, so it can't make things worse). */
export const WORKERS_DEFAULT: WorkersSetting = { enabled: true };

/**
 * How a worker stands: waiting for work, running tasks, told to stop a cancelled task, stopping by itself (`draining`:
 * it finishes what it runs and takes nothing new), or ending because the admin switched the local pool off (`parked`).
 */
export const WorkerState = z.enum(['idle', 'busy', 'stopping', 'draining', 'parked']);
export type WorkerState = z.infer<typeof WorkerState>;

/** Where a worker runs: the launcher's pool on this machine, or another machine that joined over the network. */
export const WorkerPlacement = z.enum(['local', 'remote']);
export type WorkerPlacement = z.infer<typeof WorkerPlacement>;

/** One connected worker, as the Workers page lists it. */
export const WorkerView = z.object({
  /** The worker's own id (`local-1`, a remote machine's host name). */
  id: z.string(),
  /** The name the hub knows it by (a remote worker's join token or pairing names it); the id when it has none. */
  name: z.string().optional(),
  placement: WorkerPlacement,
  pid: z.number().int(),
  /** The fnloom version it runs; a task runs only on a worker of the hub's version. */
  version: z.string(),
  /** Whether it runs the hub's version (an outdated one is given no work). */
  current: z.boolean(),
  state: WorkerState,
  /** The task it is running, when it is (the first, when it runs several). */
  task: z.string().optional(),
  /** How many tasks it runs now, and at most at once. */
  running: z.number().int().min(0).default(0),
  slots: z.number().int().min(1).default(1),
  /** The pools it serves (`cpu`: the hub's own heavy work). */
  pools: z.array(z.string()).default(['cpu']),
  labels: z.array(z.string()).default([]),
  /** A remote worker: the address it connects from, its machine's name, its cores and GPUs. */
  address: z.string().optional(),
  host: z.string().optional(),
  cpus: z.number().int().min(0).optional(),
  gpus: z.array(z.object({ name: z.string(), vramMb: z.number().min(0) })).optional(),
  /** It runs under Node's permission model: it reads only fnloom's code and what its tasks need, and starts nothing. */
  sandboxed: z.boolean().optional(),
  /** Tasks it finished and failed since it started (it counts them itself, so they outlive a hub restart). */
  done: z.number().int().min(0),
  failed: z.number().int().min(0),
  /** Its memory in use, in megabytes, as it last said. */
  memoryMb: z.number().min(0),
  connectedAt: Timestamp,
  lastSeenAt: Timestamp,
});
export type WorkerView = z.infer<typeof WorkerView>;

/** A time something held the hub's event loop (nothing else ran meanwhile). */
export const LoopHold = z.object({
  at: Timestamp,
  /** How long it held the loop, in milliseconds. */
  ms: z.number().min(0),
  /** What was running then, when the hub knows (`convert xlsx`, `vector search`); empty when it doesn't. */
  during: z.array(z.string()),
});
export type LoopHold = z.infer<typeof LoopHold>;

/** How responsive the hub's event loop has been over a window. */
export const LoopWindow = z.object({
  /** Delay percentiles and the longest delay, in milliseconds. */
  p50: z.number().min(0),
  p99: z.number().min(0),
  max: z.number().min(0),
  /** The window's start and length. */
  from: Timestamp,
  ms: z.number().int().min(0),
});
export type LoopWindow = z.infer<typeof LoopWindow>;

/** The event loop's numbers: the last minute, the last hour, and the longest recent holds. */
export const LoopView = z.object({
  minute: LoopWindow,
  hour: LoopWindow,
  /** The holds over the logged threshold, newest first. */
  held: z.array(LoopHold),
  /** The threshold a hold is logged over, in milliseconds. */
  threshold: z.number().int().min(0),
});
export type LoopView = z.infer<typeof LoopView>;

/** The work queue's numbers on this hub. */
export const WorkerTasksView = z.object({
  /** Tasks waiting on the queue (every hub's). */
  queued: z.number().int().min(0),
  /** Tasks this hub is running now: on a worker, or in the hub. */
  running: z.number().int().min(0),
  /** Since this hub started: tasks done on workers, done in the hub, failed, cancelled, retried, and late results refused. */
  onWorkers: z.number().int().min(0),
  inHub: z.number().int().min(0),
  failed: z.number().int().min(0),
  cancelled: z.number().int().min(0),
  retried: z.number().int().min(0),
  refused: z.number().int().min(0),
  /** Tasks a worker kept running while its hub changed, taken over (or their result taken) by this hub. */
  resumed: z.number().int().min(0).default(0),
});
export type WorkerTasksView = z.infer<typeof WorkerTasksView>;

/** A task that failed for good: kept so an admin can see why and try it again. */
export const WorkerDeadLetter = z.object({
  id: z.string(),
  task: z.string(),
  /** What it was about (`budget.xlsx`), when its caller said. */
  label: z.string().optional(),
  pool: z.string(),
  error: z.string(),
  /** The error's kind: `Poison` (it ended its worker twice), `WorkerTaskFailed`, a task's own error name. */
  kind: z.string(),
  at: Timestamp,
  attempts: z.number().int().min(0),
  /** Whether it can be tried again (its input is content any hub can read, not bytes only its hub had in memory). */
  retryable: z.boolean(),
});
export type WorkerDeadLetter = z.infer<typeof WorkerDeadLetter>;

/** One pool's queue, as the Workers page shows it (and the depth metric scalers read). */
export const WorkerPoolView = z.object({
  name: WorkerPoolName,
  /** Tasks waiting, the oldest one's wait (ms), and tasks leased now. */
  queued: z.number().int().min(0),
  oldestWaitMs: z.number().min(0),
  inFlight: z.number().int().min(0),
  /** Connected workers serving it, and their slots in all and in use. */
  workers: z.number().int().min(0),
  slots: z.number().int().min(0),
  used: z.number().int().min(0),
  /** The admin paused it: its queued tasks wait. */
  paused: z.boolean(),
});
export type WorkerPoolView = z.infer<typeof WorkerPoolView>;

/** The hub option keyed `workerRemotes`: the join tokens admins made and the remote workers that joined with one. */
export const WORKER_REMOTES_OPTION = 'workerRemotes';

/** A worker join token's id. */
export const WorkerTokenId = z.string().regex(/^wjt_[A-Za-z0-9_-]{8,64}$/);
export type WorkerTokenId = z.infer<typeof WorkerTokenId>;

/** A remote worker's id (one that joined with a one-time token and a key of its own). */
export const RemoteWorkerId = z.string().regex(/^rw_[A-Za-z0-9_-]{8,64}$/);
export type RemoteWorkerId = z.infer<typeof RemoteWorkerId>;

/** What an admin says about a new join token. */
export const WorkerTokenInput = z.object({
  /** What it is for (`Desk GPU`, `Build box`): the workers that join with it are shown with it. */
  name: z.string().trim().min(1).max(80),
  pool: WorkerPoolName.default('cpu'),
  labels: z.array(z.string().trim().min(1).max(64)).max(32).default([]),
  /** Many machines may join with it (a pool's pods), sending it each time; otherwise one machine joins once, with a key. */
  reusable: z.boolean().default(false),
  /**
   * How many hours it may be joined with. Default: a one-time token 24 hours (once a machine joined, it proves itself
   * with its key, so the token isn't needed again); a reusable one never expires (its machines send it on each connection).
   */
  expiresInHours: z.number().int().min(1).max(24 * 365).optional(),
});
export type WorkerTokenInput = z.input<typeof WorkerTokenInput>;

/** A join token as stored: only its hash. */
export const WorkerJoinToken = z.object({
  id: WorkerTokenId,
  name: z.string(),
  pool: WorkerPoolName,
  labels: z.array(z.string()),
  reusable: z.boolean(),
  /** sha-256 of the token (hex); the token itself is shown once, when it is made. */
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  createdBy: ActorId,
  createdAt: Timestamp,
  usedAt: Timestamp.optional(),
  revokedAt: Timestamp.optional(),
  /** When no machine may join with it any more (absent: never). */
  expiresAt: Timestamp.optional(),
});
export type WorkerJoinToken = z.infer<typeof WorkerJoinToken>;

/** A remote worker that joined with a one-time token, known from then on by its key. */
export const JoinedWorker = z.object({
  id: RemoteWorkerId,
  name: z.string(),
  pool: WorkerPoolName,
  labels: z.array(z.string()),
  /** Its public key (Ed25519, SPKI DER, base64) and that key's fingerprint (sha-256, hex, first 16). */
  key: z.string(),
  fingerprint: z.string(),
  /** The token it joined with. */
  token: WorkerTokenId,
  /** The worker's own id and machine when it joined. */
  workerId: z.string(),
  joinedAt: Timestamp,
  revokedAt: Timestamp.optional(),
});
export type JoinedWorker = z.infer<typeof JoinedWorker>;

/** A pool token from the hub's settings an admin revoked: its hash, so the setting's new token works again. */
export const RevokedPoolToken = z.object({ pool: WorkerPoolName, hash: z.string().regex(/^[0-9a-f]{64}$/), revokedBy: ActorId, revokedAt: Timestamp });
export type RevokedPoolToken = z.infer<typeof RevokedPoolToken>;

/** The stored remote workers. */
export const WorkerRemotes = z.object({
  tokens: z.array(WorkerJoinToken).default([]),
  workers: z.array(JoinedWorker).default([]),
  /** Pool tokens from the hub's settings that an admin revoked. */
  revokedPoolTokens: z.array(RevokedPoolToken).default([]),
});
export type WorkerRemotes = z.infer<typeof WorkerRemotes>;

/** A join token on the Workers page (never its secret). */
export const WorkerTokenView = WorkerJoinToken.omit({ hash: true }).extend({
  /**
   * Made from `FNLOOM_WORKER_POOL_TOKENS` (or its folder) when the hub started. Revoking it here lets its machines go and
   * refuses that token from then on; put a new token in the setting to let machines in again.
   */
  fromSettings: z.boolean().default(false),
});
export type WorkerTokenView = z.infer<typeof WorkerTokenView>;

/** A joined remote worker on the Workers page, and whether it is connected now. */
export const JoinedWorkerView = JoinedWorker.omit({ key: true }).extend({ connected: z.boolean() });
export type JoinedWorkerView = z.infer<typeof JoinedWorkerView>;

/** A join token just made: the token itself, shown once, and how a machine joins with it. */
export const WorkerTokenMade = z.object({ token: z.string(), view: WorkerTokenView, command: z.string() });
export type WorkerTokenMade = z.infer<typeof WorkerTokenMade>;

/** The Workers page: the switch, how the launcher was set up, the workers, the queue and the event loop. */
export const WorkersView = z.object({
  value: WorkersSetting,
  setBy: ActorId.optional(),
  updatedAt: Timestamp.optional(),
  /**
   * How this hub was started (`FNLOOM_WORKERS`): `auto` with a local pool from the launcher; `off` with none, so work
   * always runs in the hub whatever the switch says.
   */
  mode: z.enum(['auto', 'off']),
  /** How many local workers the launcher keeps (`FNLOOM_WORKERS_LOCAL`). */
  local: z.number().int().min(0),
  workers: z.array(WorkerView),
  tasks: WorkerTasksView,
  loop: LoopView,
  /** Each pool's queue. */
  pools: z.array(WorkerPoolView).default([]),
  /** Tasks that failed for good, newest first. */
  dead: z.array(WorkerDeadLetter).default([]),
  /** Installed systems' worker replicas the hub keeps: per instance, how many. */
  replicas: z.array(z.object({ system: z.string(), instance: z.string(), count: z.number().int().min(0) })).default([]),
  /** Whether remote workers may join (`FNLOOM_WORKERS_REMOTE`), the join tokens, and the workers that joined with one. */
  remote: z.object({ on: z.boolean(), tokens: z.array(WorkerTokenView), workers: z.array(JoinedWorkerView) }).default({ on: false, tokens: [], workers: [] }),
});
export type WorkersView = z.infer<typeof WorkersView>;
