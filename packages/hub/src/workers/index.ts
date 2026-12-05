/**
 * The workers module: the hub's heavy work off its event loop (`docs/architecture.md` › Workers).
 *
 * - `HubTasks` (`tasks.run()`): converting files, the pictures of scanned PDF pages, packing and unpacking zips,
 *   hashing big content and cutting big texts into sections, queued on `@ayepi/work` (`worker.cpu`) and run by the
 *   launcher's local workers or remote workers, or in the hub when none answers.
 * - `WorkerBroker`: the workers' connections; workers lease their work through it, never from the database.
 * - `RemoteWorkers`: the join tokens and the remote workers that joined (`/workers`).
 * - `LoopWatch`: how responsive the hub is (event-loop delay, and every stretch that held it, with what ran).
 * - The admin's switch (the `workers` hub option): off, the hub does the work itself; pools can be paused.
 */
import type { UpgradeHandler } from '@ayepi/node';
import type { ActorId, WorkerPoolName, WorkersSetting, WorkersView } from '@fnloom/core';
import type { FileRoute } from '../api/serve.ts';
import type { LoopWatch } from '../metrics/loop.ts';
import type { HubTasks } from './hub-tasks.ts';
import type { RemoteWorkers } from './remote.ts';

/** The workers module's services. */
export interface WorkersServices {
  readonly tasks: HubTasks;
  readonly loop: LoopWatch;
  readonly remote: RemoteWorkers;
  /** `/internal/workers/depth` and `/internal/workers/metrics`, for an autoscaler (with `FNLOOM_WORKERS_METRICS_TOKEN`). */
  readonly route: FileRoute;
  /** The socket routes remote workers connect on, by path. */
  readonly upgrades: Readonly<Record<string, UpgradeHandler>>;
  /** Taking tasks off the queue: a hub asked to hold (a stop, an update's handover) leases none. */
  readonly intake: { hold(): void; resume(): void; held(): boolean };
  /** The Workers page. */
  view(): Promise<WorkersView>;
  /** Switch handing work to workers on or off (and which pools are paused). */
  set(value: WorkersSetting, by: ActorId): Promise<WorkersView>;
  /** Pause a pool, or let it run again. */
  pause(pool: WorkerPoolName, paused: boolean, by: ActorId): Promise<WorkersView>;
  /** Try a dead letter again, or drop it. */
  retry(id: string): Promise<WorkersView>;
  drop(id: string): Promise<WorkersView>;
  /** The content hash of big bytes, worked out on a worker; undefined when they are small enough to hash here. */
  hash(bytes: Uint8Array): Promise<string | undefined>;
}

export { HubTasks, TaskFailed, type TaskRequest, type TaskResult } from './hub-tasks.ts';
export { during } from '../metrics/loop.ts';
