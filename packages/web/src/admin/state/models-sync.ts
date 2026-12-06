/**
 * The daily model list (Admin › Models): when it was last updated, whether fnloom.com could be reached, Sync now, and
 * the switch for the daily pull. A sync that brings a newer list rebuilds the hub's AI, so the models are loaded again.
 */
import type { ModelsSyncSetting, ModelsSyncView } from '@fnloom/core';
import { Loaded, Task, type Outcome } from '../../state/loaded.ts';
import type { AdminApi } from '../api.ts';

type ModelsSyncApi = Pick<AdminApi, 'modelsSync' | 'setModelsSync' | 'updateModels'>;

/** The daily model list. */
export class ModelsSyncStore {
  readonly #api: ModelsSyncApi;
  readonly view = new Loaded<ModelsSyncView>();
  readonly saving = new Task();
  readonly syncing = new Task();

  constructor(api: ModelsSyncApi) {
    this.#api = api;
  }

  async load(quiet = false): Promise<void> {
    await this.view.load(() => this.#api.modelsSync.call({}), "Couldn't load when the model list was updated.", quiet);
  }

  /** Turn the daily pull on or off. */
  async save(value: ModelsSyncSetting): Promise<Outcome<ModelsSyncView>> {
    const result = await this.saving.run(() => this.#api.setModelsSync.call(value), "Couldn't save the daily model list setting.");
    if (result.ok) { this.view.set(result.value); }
    return result;
  }

  /** Pull the list now; answers how it went (a failure to reach fnloom.com is in the view, not an error). */
  async sync(): Promise<Outcome<ModelsSyncView>> {
    const result = await this.syncing.run(() => this.#api.updateModels.call({}), "Couldn't sync the model list.");
    if (result.ok) { this.view.set(result.value); }
    return result;
  }
}
