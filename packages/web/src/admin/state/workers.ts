/**
 * Workers (an admin page for the whole hub): whether heavy work goes to workers, the workers connected now (the
 * launcher's on this machine, and remote ones), each pool's queue (and pausing one), the tasks that failed for good
 * (trying one again), the join tokens remote workers use, and how responsive the hub has been. The page reloads it
 * every few seconds while open.
 */
import { InstanceName, SystemName, type RemoteWorkerId, type WorkerTokenId, type WorkerTokenInput, type WorkerTokenMade, type WorkersSetting, type WorkersView } from '@fnloom/core';
import { Loaded, Task, type Outcome } from '../../state/loaded.ts';
import type { AdminApi } from '../api.ts';

type WorkersApi = Pick<AdminApi, 'workers' | 'setWorkers' | 'pauseWorkerPool' | 'retryWorkerTask' | 'dropWorkerTask' | 'addWorkerToken' | 'revokeWorkerToken' | 'removeRemoteWorker' | 'setSystemReplicas'>;

/** The Workers page's state. */
export class WorkersStore {
  readonly #api: WorkersApi;
  readonly view = new Loaded<WorkersView>();
  readonly saving = new Task();

  constructor(api: WorkersApi) {
    this.#api = api;
  }

  async load(quiet = false): Promise<void> {
    await this.view.load(() => this.#api.workers.call({}), "Couldn't load the workers.", quiet);
  }

  /** Switch handing heavy work to workers on or off; answers the page as it stands after. */
  async save(value: WorkersSetting): Promise<Outcome<WorkersView>> {
    return this.#apply(() => this.#api.setWorkers.call(value), "Couldn't save the workers setting.");
  }

  /** Pause a pool (its queued tasks wait) or let it run again. */
  async pause(pool: string, paused: boolean): Promise<Outcome<WorkersView>> {
    return this.#apply(() => this.#api.pauseWorkerPool.call({ pool, paused }), paused ? "Couldn't pause the pool." : "Couldn't let the pool run again.");
  }

  /** Try a task that failed for good again. */
  async retry(id: string): Promise<Outcome<WorkersView>> {
    return this.#apply(() => this.#api.retryWorkerTask.call({ id }), "Couldn't try the task again.");
  }

  /** Drop a task that failed for good from the list. */
  async drop(id: string): Promise<Outcome<WorkersView>> {
    return this.#apply(() => this.#api.dropWorkerTask.call({ id }), "Couldn't drop the task.");
  }

  /** Make a join token; the answer holds the token itself, shown once. */
  async addToken(input: WorkerTokenInput): Promise<Outcome<WorkerTokenMade>> {
    const result = await this.saving.run(() => this.#api.addWorkerToken.call(input), "Couldn't make the join token.");
    if (result.ok) { void this.load(true); }
    return result;
  }

  /** Revoke a join token. */
  async revokeToken(id: WorkerTokenId): Promise<Outcome<WorkersView>> {
    return this.#apply(() => this.#api.revokeWorkerToken.call({ id }), "Couldn't revoke the join token.");
  }

  /** Remove a remote worker that joined. */
  async removeRemote(id: RemoteWorkerId): Promise<Outcome<WorkersView>> {
    return this.#apply(() => this.#api.removeRemoteWorker.call({ id }), "Couldn't remove the worker.");
  }

  /** Keep this many worker replicas of an installed system's instance (0 removes them). */
  async replicas(system: string, instance: string | undefined, count: number): Promise<Outcome<WorkersView>> {
    return this.#apply(() => this.#api.setSystemReplicas.call({ system: SystemName.parse(system), ...(instance === undefined ? {} : { instance: InstanceName.parse(instance) }), count }), "Couldn't change the system's copies.");
  }

  async #apply(call: () => Promise<WorkersView>, problem: string): Promise<Outcome<WorkersView>> {
    const result = await this.saving.run(call, problem);
    if (result.ok) { this.view.set(result.value); }
    return result;
  }
}
