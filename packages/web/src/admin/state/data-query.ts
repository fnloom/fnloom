/**
 * The hub data query's limits (Admin › Limits › Data query): how long one query may run, how many rows one may be
 * estimated to read, and how many characters a `types` answer may take. A field left empty is its default.
 */
import type { RecordsQuerySettings, RecordsQuerySettingsView } from '@fnloom/core';
import { Loaded, Task, type Outcome } from '../../state/loaded.ts';
import type { AdminApi } from '../api.ts';

/** The callers the card uses. */
export type DataQueryApi = Pick<AdminApi, 'recordsQuerySettings' | 'setRecordsQuerySettings'>;

/** The data query's settings. */
export class DataQueryStore {
  readonly #api: DataQueryApi;
  readonly view = new Loaded<RecordsQuerySettingsView>();
  readonly save = new Task();

  constructor(api: DataQueryApi) {
    this.#api = api;
  }

  /** Fetch them (quietly when shown already). */
  load(): Promise<void> {
    return this.view.load(() => this.#api.recordsQuerySettings.call({}), 'Couldn’t load the data query limits.', this.view.value.value !== undefined);
  }

  /** Keep new settings; a field left out goes back to its default. */
  async set(value: RecordsQuerySettings): Promise<Outcome<RecordsQuerySettingsView>> {
    const done = await this.save.run(() => this.#api.setRecordsQuerySettings.call({ value }), 'Couldn’t save the data query limits.');
    if (done.ok) { this.view.set(done.value); }
    return done;
  }
}
