/**
 * `ctx.data`: the data system over the hub link (`records`, `record`, `recordTable`, `saveRecord`, `removeRecord`, and
 * the batches `recordsGet`, `recordsSave`, `recordsRemove` on a hub with `dataBatch`).
 * Values cross the wire as JSON and are checked against the stored type both ways: encoded before a save, decoded
 * from every record read. The hub does the finding, filtering, sorting and paging in its database; nothing is loaded
 * whole here.
 */
import { DATA_BATCH_FEATURE, RECORD_BATCH_MAX, type ActorId, type DataRecord, type RecordId, type ResultTable, type RunId } from '@fnloom/core';
import type { Data, RecordFind, RecordSaveItem, RecordSaveOutcome, StoredRecord, StoredType } from '../ctx.ts';
import type { HubAccess } from './link.ts';
import { decodeOrThrow, encodeOrThrow } from './wire.ts';

/** `Data` over the link, as the run's person (`run`) or as the system outside a run. */
export class HubData implements Data {
  readonly #hub: HubAccess;
  readonly #run: RunId | undefined;
  readonly #signal: AbortSignal | undefined;

  constructor(hub: HubAccess, scope: { run?: RunId | undefined; signal?: AbortSignal | undefined }) {
    this.#hub = hub;
    this.#run = scope.run;
    this.#signal = scope.signal;
  }

  async find<T>(type: StoredType<T>, find: RecordFind = {}): Promise<{ readonly items: StoredRecord<T>[]; readonly cursor?: string }> {
    const hub = await this.#ready();
    const page = await hub.call('records', { type: type.name, ...findBody(find), ...this.#scope() }, this.#options());
    return { items: page.items.map((record) => decoded(type, record)), ...(page.cursor === undefined ? {} : { cursor: page.cursor }) };
  }

  async get<T>(type: StoredType<T>, id: RecordId): Promise<StoredRecord<T> | undefined> {
    const hub = await this.#ready();
    const { record } = await hub.call('record', { type: type.name, id, ...this.#scope() }, this.#options());
    return record === undefined ? undefined : decoded(type, record);
  }

  async table<T>(type: StoredType<T>, find: Parameters<Data['table']>[1] = {}): Promise<ResultTable> {
    const hub = await this.#ready();
    return hub.call('recordTable', {
      type: type.name,
      ...findBody(find),
      ...(find.offset === undefined ? {} : { offset: find.offset }),
      ...(find.limit === undefined ? {} : { limit: find.limit }),
      ...this.#scope(),
    }, this.#options());
  }

  async save<T>(type: StoredType<T>, value: T, options: { readonly id?: RecordId; readonly expect?: number; readonly owner?: ActorId } = {}): Promise<StoredRecord<T>> {
    const hub = await this.#ready();
    const saved = await hub.call('saveRecord', {
      type: type.name,
      value: encodeOrThrow(type, value, `The ${type.name} record`),
      ...(options.id === undefined ? {} : { id: options.id }),
      ...(options.expect === undefined ? {} : { expect: options.expect }),
      ...(options.owner === undefined ? {} : { owner: options.owner }),
      ...this.#scope(),
    }, this.#options());
    return decoded(type, saved);
  }

  async remove(type: StoredType<unknown>, id: RecordId): Promise<boolean> {
    const hub = await this.#ready();
    const { removed } = await hub.call('removeRecord', { type: type.name, id, ...this.#scope() }, this.#options());
    return removed;
  }

  async getMany<T>(type: StoredType<T>, ids: readonly RecordId[]): Promise<ReadonlyMap<RecordId, StoredRecord<T>>> {
    const out = new Map<RecordId, StoredRecord<T>>();
    const wanted = [...new Set(ids)];
    if (!this.#batches()) {
      for (const id of wanted) {
        const record = await this.get(type, id);
        if (record !== undefined) { out.set(id, record); }
      }
      return out;
    }
    for (const part of chunks(wanted)) {
      const hub = await this.#ready();
      const { records } = await hub.call('recordsGet', { type: type.name, ids: part, ...this.#scope() }, this.#options());
      for (const record of records) { out.set(record.id, decoded(type, record)); }
    }
    return out;
  }

  async saveMany<T>(type: StoredType<T>, items: readonly RecordSaveItem<T>[]): Promise<RecordSaveOutcome<T>[]> {
    // every value is checked before anything is sent, as one save checks its own
    const encoded = items.map((item) => ({
      value: encodeOrThrow(type, item.value, `The ${type.name} record`),
      ...(item.id === undefined ? {} : { id: item.id }),
      ...(item.expect === undefined ? {} : { expect: item.expect }),
      ...(item.owner === undefined ? {} : { owner: item.owner }),
    }));
    const out: RecordSaveOutcome<T>[] = [];
    if (!this.#batches()) {
      for (const item of encoded) {
        const hub = await this.#ready();
        try {
          out.push({ ok: true, record: decoded(type, await hub.call('saveRecord', { type: type.name, ...item, ...this.#scope() }, this.#options())) });
        } catch (error) {
          const refused = refusalOf(error);
          if (refused === undefined) { throw error; }
          out.push({ ok: false, refused });
        }
      }
      return out;
    }
    for (const part of chunks(encoded)) {
      const hub = await this.#ready();
      const { results } = await hub.call('recordsSave', { type: type.name, items: part, ...this.#scope() }, this.#options());
      for (const result of results) { out.push('record' in result ? { ok: true, record: decoded(type, result.record) } : { ok: false, refused: result.refused }); }
    }
    return out;
  }

  async removeMany(type: StoredType<unknown>, ids: readonly RecordId[]): Promise<RecordId[]> {
    const wanted = [...new Set(ids)];
    if (!this.#batches()) {
      const removed: RecordId[] = [];
      for (const id of wanted) { if (await this.remove(type, id)) { removed.push(id); } }
      return removed;
    }
    const removed: RecordId[] = [];
    for (const part of chunks(wanted)) {
      const hub = await this.#ready();
      removed.push(...(await hub.call('recordsRemove', { type: type.name, ids: part, ...this.#scope() }, this.#options())).removed);
    }
    return removed;
  }

  /** Whether the hub answers the batch endpoints; an older one is asked one record at a time. */
  #batches(): boolean {
    return this.#hub.features?.().includes(DATA_BATCH_FEATURE) === true;
  }

  #ready() {
    return this.#hub.ready(this.#signal);
  }

  #scope(): { run?: RunId } {
    return this.#run === undefined ? {} : { run: this.#run };
  }

  #options(): { signal?: AbortSignal } {
    return this.#signal === undefined ? {} : { signal: this.#signal };
  }
}

/** The query and search of a find, as the link body takes them (absent parts left out). */
function findBody<Q>(find: { readonly query?: Q; readonly search?: string }): { query?: Q; search?: string } {
  return {
    ...(find.query === undefined ? {} : { query: find.query }),
    ...(find.search === undefined || find.search === '' ? {} : { search: find.search }),
  };
}

/** A list in parts the batch endpoints take. */
function chunks<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < items.length; at += RECORD_BATCH_MAX) { out.push(items.slice(at, at + RECORD_BATCH_MAX)); }
  return out;
}

/** A hub refusal of one save (an error with a code), as a batch outcome gives it; undefined for anything else. */
function refusalOf(error: unknown): { code: string; message: string; status?: number } | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error) || typeof error.code !== 'string') { return undefined; }
  const status = 'status' in error && typeof error.status === 'number' ? error.status : undefined;
  return { code: error.code, message: error instanceof Error ? error.message : error.code, ...(status === undefined ? {} : { status }) };
}

/** A record with its value checked against the stored type. */
function decoded<T>(type: StoredType<T>, record: DataRecord): StoredRecord<T> {
  return { ...record, value: decodeOrThrow(type, record.value, `A ${type.name} record`) };
}
