/**
 * Settings › Updates: this hub's version, what was found, the update in progress (with its questions and the work it
 * waits for), history, required actions and the settings. Loaded when the section opens, and again every few seconds
 * while an update runs (the hub restarts during one, so the page asks again rather than waiting on a socket).
 */
import type { Json, RunId, UpdateSettings, UpdatesView } from '@fnloom/core';
import { shallowRef } from 'vue';
import type { UpdatesApi } from '../api/updates.ts';
import { Task, type Outcome } from './loaded.ts';

/** The Updates page's state. */
export class UpdatesStore {
  readonly #api: UpdatesApi;
  readonly view = shallowRef<UpdatesView | undefined>(undefined);
  readonly loading = new Task();
  readonly acting = new Task();

  constructor(api: UpdatesApi) {
    this.#api = api;
  }

  async load(): Promise<void> {
    const outcome = await this.loading.run(() => this.#api.updates.call({}), "Couldn't read the updates.");
    if (outcome.ok) this.view.value = outcome.value;
  }

  async #act(call: () => Promise<UpdatesView>, problem: string): Promise<Outcome<UpdatesView>> {
    const outcome = await this.acting.run(call, problem);
    if (outcome.ok) this.view.value = outcome.value;
    return outcome;
  }

  check(): Promise<Outcome<UpdatesView>> { return this.#act(() => this.#api.checkUpdates.call({}), "Couldn't check for updates."); }
  compatibility(): Promise<Outcome<UpdatesView>> { return this.#act(() => this.#api.checkCompatibility.call({}), "Couldn't run the check."); }
  /** Install an update; `allowData`: the person said yes to an installer that reads or changes data directly. */
  install(version: string, allowData = false): Promise<Outcome<UpdatesView>> { return this.#act(() => this.#api.installUpdate.call({ version, allowData, dryRun: false }), "Couldn't start the update."); }
  setSettings(change: Partial<UpdateSettings>): Promise<Outcome<UpdatesView>> { return this.#act(() => this.#api.setUpdateSettings.call(change), "Couldn't save the setting."); }
  answer(ask: string, answer: Json): Promise<Outcome<UpdatesView>> { return this.#act(() => this.#api.answerUpdateAsk.call({ ask, answer }), "Couldn't send the answer."); }
  stop(run: RunId): Promise<Outcome<UpdatesView>> { return this.#act(() => this.#api.stopUpdateWork.call({ run }), "Couldn't stop it."); }
  /** Move an agent run to the new version now (a rolling update). */
  move(run: RunId): Promise<Outcome<UpdatesView>> { return this.#act(() => this.#api.moveUpdateWork.call({ run }), "Couldn't move it."); }
  /** Stop everything left on the old version and finish now. */
  finishDrain(): Promise<Outcome<UpdatesView>> { return this.#act(() => this.#api.finishUpdateDrain.call({}), "Couldn't stop what was left."); }
  done(id: string, skip: boolean): Promise<Outcome<UpdatesView>> { return this.#act(() => this.#api.updateActionDone.call({ id, skip }), "Couldn't save it."); }
  rollback(): Promise<Outcome<UpdatesView>> { return this.#act(() => this.#api.rollbackUpdate.call({}), "Couldn't go back."); }
  /** Put back the copy made before the last update, and go back to the version before it. */
  restore(): Promise<Outcome<UpdatesView>> { return this.#act(() => this.#api.restoreUpdateBackup.call({}), "Couldn't put the copy back."); }
}
