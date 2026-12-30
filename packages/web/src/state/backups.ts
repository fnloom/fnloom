/**
 * Settings › Updates › Backups: the backups this hub made, the one being made (its step and how far it has got), and
 * making one now. Loaded when the section opens, and again every few seconds while one is being made.
 */
import type { HubBackupsView } from '@fnloom/core';
import { shallowRef } from 'vue';
import type { BackupsApi } from '../api/backups.ts';
import { Task, type Outcome } from './loaded.ts';

/** The Backups card's state. */
export class BackupsStore {
  readonly #api: BackupsApi;
  readonly view = shallowRef<HubBackupsView | undefined>(undefined);
  readonly loading = new Task();
  readonly acting = new Task();

  constructor(api: BackupsApi) {
    this.#api = api;
  }

  async load(): Promise<void> {
    const outcome = await this.loading.run(() => this.#api.hubBackups.call({}), "Couldn't read the backups.");
    if (outcome.ok) this.view.value = outcome.value;
  }

  /** Start a backup now; `passphrase` seals the hub's keys in it. */
  async make(passphrase?: string): Promise<Outcome<HubBackupsView>> {
    const outcome = await this.acting.run(() => this.#api.makeHubBackup.call(passphrase === undefined ? {} : { passphrase }), "Couldn't start the backup.");
    if (outcome.ok) this.view.value = outcome.value;
    return outcome;
  }
}
