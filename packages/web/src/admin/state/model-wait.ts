/**
 * How long the hub waits on a chat model call (Settings › Hub, admins): seconds a call may send nothing before it is
 * stopped and its step tried again, how many tries, and when the chat says what a call waits on (`core/model-wait.ts`).
 */
import type { ModelWaitSetting, ModelWaitView } from '@fnloom/core';
import { Loaded, Task, type Outcome } from '../../state/loaded.ts';
import type { AdminApi } from '../api.ts';

/** The callers the card uses. */
export type ModelWaitApi = Pick<AdminApi, 'modelWait' | 'setModelWait'>;

/** The setting, and saving it. */
export class ModelWaitStore {
  readonly #api: ModelWaitApi;
  readonly setting = new Loaded<ModelWaitView>();
  readonly save = new Task();

  constructor(api: ModelWaitApi) {
    this.#api = api;
  }

  /** Fetch it (quietly when shown already). */
  load(): Promise<void> {
    return this.setting.load(() => this.#api.modelWait.call({}), 'Couldn’t load the model wait setting.', this.setting.value.value !== undefined);
  }

  /** Save it (unset fields use the hub's defaults). */
  async set(value: ModelWaitSetting): Promise<Outcome<ModelWaitView>> {
    const done = await this.save.run(() => this.#api.setModelWait.call({ value }), 'Couldn’t save the model wait setting.');
    if (done.ok) { this.setting.set(done.value); }
    return done;
  }
}
