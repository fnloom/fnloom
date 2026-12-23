/** Workers' tunables (`workers/`), as an `@ayepi/env` slice. Durations are milliseconds. */
import { availableParallelism } from 'node:os';
import { env } from '@ayepi/env';
import { z } from 'zod';

/** The local pool's size when none is set: 2 worker processes, 1 on a machine with 4 cores or fewer. */
export function defaultLocalWorkers(cores: number = availableParallelism()): number {
  return cores <= 4 ? 1 : 2;
}

export const workersEnv = env({
  FNLOOM_WORKERS: z.enum(['auto', 'off']).default('auto').describe('`auto`: the launcher (`fnloom start`, `npm run dev`) keeps a local pool of worker processes that do the hub\'s heavy work (converting files people add, the pictures of scanned PDF pages, packing system zips), so it never holds the hub; other work runs in the hub when no worker answers. `off`: no workers; the hub does that work itself. Word, Excel and PDF files are always read outside the hub\'s own process: with no worker, each in a short-lived process of its own. An admin can also switch workers off under Admin › Workers.'),
  FNLOOM_WORKERS_LOCAL: z.number().int().min(0).max(64).default(defaultLocalWorkers()).describe('How many local worker processes the launcher keeps. Unset: 2, or 1 on a machine with 4 cores or fewer.'),
  FNLOOM_WORKER_MIN_BYTES: z.number().int().min(0).default(262_144).describe('Work on less than this many bytes runs in the hub at once: handing it to a worker would cost more than it saves. (Word, Excel and PDF files go to a worker whatever their size.)'),
  FNLOOM_WORKER_TASKS: z.number().int().min(1).default(4).describe('How many worker tasks one hub runs at once (on workers, or in the hub when none answers).'),
  FNLOOM_WORKER_INLINE_AFTER: z.number().int().min(0).default(10_000).describe('How long a task someone is waiting for waits for a busy worker before the hub runs it itself (a Word, Excel or PDF file is read in a process of its own after a second at most). Background work (indexing) waits for a worker instead.'),
  FNLOOM_WORKER_CANCEL_GRACE: z.number().int().min(100).default(5_000).describe('How long a worker has to stop a cancelled task before it is ended (the launcher starts a new one).'),
  FNLOOM_WORKER_TASK_TIMEOUT: z.number().int().min(1_000).default(600_000).describe('The longest one task may run on a worker; past it the task is tried again elsewhere, and a late result is refused.'),
  FNLOOM_WORKER_ATTEMPTS: z.number().int().min(1).max(10).default(3).describe('How many times a task is tried. A task that ends its worker twice (out of memory, a crash) is not tried again.'),
  FNLOOM_WORKER_RECYCLE: z.number().int().min(1).default(200).describe('A local worker is replaced with a fresh one after this many tasks.'),
  FNLOOM_WORKER_MEMORY: z.number().int().min(128).default(2_048).describe('The most memory one local worker may use, in megabytes; a task that needs more ends the worker, not the hub. Also the limit of the process a Word, Excel or PDF file is read in when no worker takes it.'),
  FNLOOM_WORKER_HASH_MIN: z.number().int().min(0).default(16 * 1024 * 1024).describe('Bytes the hub stores that are this large or larger are hashed on a worker (the sha-256 of a 50 MB file holds a thread for about 100 ms).'),
  FNLOOM_WORKER_SANDBOX: z.enum(['on', 'off']).default('on').describe('`on`: the launcher runs each local worker under Node\'s permission model: it may read fnloom\'s own code and the content folder, write nothing, and start no processes or threads. `off`: as any process.'),
  FNLOOM_WORKERS_REMOTE: z.enum(['on', 'off']).default('on').describe('`on`: other machines may join as workers (`fnloom worker --hub <url>`) with a join token an admin made under Admin › Workers, or a pool token from `FNLOOM_WORKER_POOL_TOKENS`. `off`: the hub refuses them.'),
  FNLOOM_WORKER_POOL_TOKENS: z.string().default('').describe('Reusable tokens remote workers join a pool with, as `pool=token` pairs separated by commas (each token at least 32 characters): a cluster gives each pool\'s worker pods its own from a Secret. Empty: only tokens made under Admin › Workers.'),
  FNLOOM_SYSTEM_REPLICAS: z.string().regex(/^([a-z][a-z0-9-]*=\d{1,2})?(,[a-z][a-z0-9-]*=\d{1,2})*$/, 'system=count pairs separated by commas').default('').describe('Worker replicas `fnloom start` runs beside a premade system, as `system=count` pairs separated by commas (`web=2`): extra copies that serve only the system\'s heavy fns routed to replicas (web pictures and page drawing), so they spread over several processes.'),
  FNLOOM_WORKER_POOL_TOKENS_DIR: z.string().min(1).optional().describe('A folder of pool tokens, one file per pool named by the pool and holding its token (a mounted Secret with a key per pool), read again every 30 seconds, so tokens can be rotated or pools added without a restart. Beside `FNLOOM_WORKER_POOL_TOKENS`.'),
  FNLOOM_WORKER_RECONNECT_GRACE: z.number().int().min(0).default(30_000).describe('How long a remote worker that lost its connection keeps its tasks: reconnecting within it, what it runs carries on.'),
  FNLOOM_WORKER_MAX_INPUT_MB: z.number().int().min(1).max(1_000).default(200).describe('The largest message (a task\'s inputs, or its outputs) a remote worker\'s connection carries, in megabytes.'),
  FNLOOM_WORKERS_METRICS_TOKEN: z.string().min(32).optional().describe('A token that reads the worker pools\' queue depth (`/internal/workers/depth`, and `/internal/workers/metrics` in Prometheus text) for an autoscaler. Unset: those routes answer 404.'),
  FNLOOM_LOOP_HELD: z.number().int().min(10).default(100).describe('A stretch over this many milliseconds in which the hub\'s event loop ran nothing else is logged (`hub.loop.held`) and listed under Admin › Workers.'),
  FNLOOM_LOOP_PROFILE: z.enum(['on', 'off']).default('off').describe('`on`: a sampling profiler runs in the hub, and each `hub.loop.held` is followed by `hub.loop.profile`, naming the functions that held the loop and the fnloom code they ran under. Costs a few percent of the hub\'s CPU; for finding what makes the hub stall.'),
});

/** The parsed workers tunables. */
export type WorkersTuning = ReturnType<typeof workersEnv.parse>;
