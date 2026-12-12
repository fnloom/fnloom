/**
 * Keeps the record indexes stored types ask for (`RecordStorage.refs` and `indexes`, `store/record-indexes.ts`) in step
 * with the catalog: once as the hub starts, then after every catalog change that leaves a different set wanted (a system
 * declared, changed or dropped a stored type). One sync at a time; a change while one runs syncs again after it.
 */
import { messageOf } from '@fnloom/core';
import type { HubServices } from '../boot/index.ts';
import { recordIndexesOf, type RecordIndex } from '../store/record-indexes.ts';

/** What the sync reads: the catalog's stored types, the store, the bus and the log. */
export type RecordIndexHub = Pick<HubServices, 'catalog' | 'store' | 'bus' | 'log'>;

/** The indexes the catalog's stored types want now. */
export async function wantedRecordIndexes(catalog: Pick<HubServices['catalog'], 'entries'>): Promise<RecordIndex[]> {
  const types = (await catalog.entries('types')).flatMap((entry) => (entry.decl.records === undefined ? [] : [{ def: entry.decl.def, records: entry.decl.records }]));
  return recordIndexesOf(types);
}

/** The record indexes, kept in step with the catalog while the hub runs. */
export class RecordIndexSync {
  readonly #hub: RecordIndexHub;
  #stop: (() => void) | undefined;
  /** What the last sync made the store hold (JSON), so an unchanged set asks nothing of the store. */
  #synced: string | undefined;
  #running: Promise<void> = Promise.resolve();
  /** How many syncs were asked for: one asked while a sync runs makes it go round again. */
  #asked = 0;
  #busy = false;

  constructor(hub: RecordIndexHub) {
    this.#hub = hub;
  }

  /** Sync now, and after every catalog change. */
  start(): void {
    this.#stop = this.#hub.bus.subscribe('catalog.changed', () => { void this.sync(); });
    void this.sync();
  }

  /** Stop following the catalog; resolves once a sync under way is done. */
  async stop(): Promise<void> {
    this.#stop?.();
    this.#stop = undefined;
    await this.#running;
  }

  /** Sync (again, once the one under way ends). Resolves when the store holds what the catalog wants. */
  sync(): Promise<void> {
    this.#asked++;
    if (this.#busy) { return this.#running; }
    this.#busy = true;
    this.#running = (async () => {
      try {
        let done: number;
        do {
          done = this.#asked;
          await this.#once();
        } while (done !== this.#asked);
      } finally {
        this.#busy = false;
      }
    })();
    return this.#running;
  }

  async #once(): Promise<void> {
    const { store, log } = this.#hub;
    if (store.recordIndexes === undefined) { return; }
    try {
      const wanted = await wantedRecordIndexes(this.#hub.catalog);
      const key = JSON.stringify(wanted);
      if (key === this.#synced) { return; }
      await store.recordIndexes(wanted);
      this.#synced = key;
    } catch (error) {
      // the records stay readable without them (each filter reads the type's rows); the next change tries again
      log.warn('data.record-indexes.failed', { error: messageOf(error) });
    }
  }
}
