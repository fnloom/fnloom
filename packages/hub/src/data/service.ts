/**
 * The data system on the hub store (build 8). Records live in the `records` table with a version per change in
 * `recordVersions`, written together in one transaction. Reads go to the database (`HubStore.recordQueries`: filters
 * and sorts on the value's top-level fields, and filters on its lists of texts by their values, counted and
 * offset-paged); text search goes to the store's text index and, for a type that asks for it (`records.search.embed`),
 * meaning too through the hub's search, keyed `<type>#<record id>` (`<type>#<owner>#<record id>` for a person-owned
 * type), so the index query itself keeps a search
 * to one type and, for anyone but an admin, to their own records. Nothing loads a whole set. Each committed change is
 * told (`DataDeps.changed`), so the type's own system hears of the ones made outside it. A change's `run` is the
 * asker's (the run the hub checked), never one the caller names.
 */
import { reject } from '@ayepi/core';
import {
  DataRecord, mintId, recordVersionId,
  type DataSetPage, type InputProblem, type RecordChange, type DataSetQuery, type DataSetView, type Filter, type IdRandom, type QualifiedName, type RecordGet, type RecordId, type RecordPage,
  type RecordQuery, type RecordRemove, type RecordSave, type RecordStorage, type RecordTableQuery, type RecordUpdate, type RecordVersion, type RecordVersionsPage,
  type RecordVersionsQuery, type ResultTable, type Sort, type TypeRecord,
} from '@fnloom/core';
import type { Catalog } from '../catalog/index.ts';
import type { Indexer, Search } from '../index/index.ts';
import type { HubStore } from '../store/index.ts';
import { actingAs } from '../store/acting.ts';
import { RECORD_FIELD } from '../store/records.ts';
import type { DataEnv } from './env.ts';
import type { PeopleRules } from '../access/people.ts';
import { columnOf, fieldOpsOf, filterable, queryable, recordFields, type RecordField } from './fields.ts';
import type { DataAsker, DataService } from './index.ts';
import type { DataQueryService } from './query/service.ts';

/** What the data service uses. */
export interface DataDeps {
  readonly store: HubStore;
  readonly catalog: Pick<Catalog, 'type' | 'entries' | 'check'>;
  readonly indexer: () => Pick<Indexer, 'upsert' | 'remove'>;
  readonly search: () => Pick<Search, 'search'>;
  readonly settings: DataEnv;
  readonly clock: () => number;
  readonly random?: IdRandom;
  /** One person or several (`access/people.ts`): a system names whose record it saves only as the hub's rules allow. Absent (a test), no such rule. */
  readonly people?: Pick<PeopleRules, 'onlyOwn'>;
  /**
   * Told of every change once it is committed (the bus's `record.changed`): the type's own system hears of the ones
   * made outside it (`link/events.ts`). Absent (a test), nobody is told.
   */
  readonly changed?: (change: RecordChange) => void;
  /** The hub data query over these records (`query/service.ts`); absent in a test that needs none. */
  readonly query?: DataQueryService;
}

/** A stored type as the service works with it. */
interface Stored {
  readonly type: TypeRecord & { readonly records: RecordStorage };
  readonly fields: readonly RecordField[];
}

/**
 * The index key of a record: its type, so a search keeps to one type, its owner when it has one, so a search keeps to
 * one person's, and its id (always last).
 */
export const indexKey = (record: Pick<DataRecord, 'type' | 'id' | 'owner'>): string => `${indexPrefix(record.type, record.owner)}${record.id}`;

/** The record table's id column (`ResultTable.records.id`). */
const RECORD_ID_COLUMN = 'id';

/** The start of the index keys of a type's records (of one owner's, when given). */
const indexPrefix = (type: QualifiedName, owner: DataRecord['owner']): string => (owner === undefined ? `${type}#` : `${type}#${owner}#`);

/** An offset cursor, as the record pages give them out. */
function offsetOf(cursor: string | undefined): number {
  if (cursor === undefined) { return 0; }
  const offset = Number.parseInt(cursor, 10);
  if (!Number.isSafeInteger(offset) || offset < 0 || String(offset) !== cursor) { throw reject(400, 'BAD_CURSOR', 'That cursor is not one this list gave out.'); }
  return offset;
}

/** The text a record is searched by: its search fields' values, in order. */
export function searchText(value: unknown, storage: RecordStorage, title: string): string {
  const fields = typeof value === 'object' && value !== null ? Object.entries(value) : [];
  const texts = storage.search.text.flatMap((name) => fields.filter(([key]) => key === name).map(([, v]) => (typeof v === 'string' ? v : JSON.stringify(v))));
  return [title, ...texts].filter((text) => text !== '').join('\n');
}

/**
 * Whether reads of a type keep to the asker's own records: a person-owned type, for anyone but an admin or its own
 * system outside a run. The Data page, the record fns and the hub data query all read by it.
 */
export function readsOwnOnly(type: Pick<TypeRecord, 'system'> & { readonly records: RecordStorage }, asker: Pick<DataAsker, 'access' | 'system' | 'run'>): boolean {
  if (type.records.owner !== 'person' || asker.access.admin) return false;
  // a system keeps the records of its own types outside a run (a session's status as it changes): it reads and
  // writes all of them, and a save keeps each record's owner
  return !(asker.system !== undefined && asker.run === undefined && asker.system === type.system);
}

/** A record a search found: its id, and how close its meaning is (0 to 1) when meaning was compared. */
export interface FoundRecord {
  readonly id: RecordId;
  readonly similarity?: number;
}

/**
 * The records of one type whose words (and meaning, for an embedded type) match some text, best first, up to the search
 * depth. The index query keeps to the type's keys (and one owner's, when given), so other records never use up the
 * depth. `words-or-meaning` searches the way the type is indexed; `words` keeps to its words, `meaning` to its meaning
 * (an embedded type only: none otherwise).
 */
export async function searchRecords(
  deps: Pick<DataDeps, 'store' | 'search' | 'settings'>, target: { readonly type: QualifiedName; readonly embed: boolean; readonly owner: DataRecord['owner'] },
  text: string, how: 'words-or-meaning' | 'words' | 'meaning',
): Promise<FoundRecord[]> {
  const prefix = indexPrefix(target.type, target.owner);
  const depth = deps.settings.FNLOOM_RECORD_SEARCH_DEPTH;
  const idOf = (key: string): RecordId | undefined => DataRecord.shape.id.safeParse(key.slice(key.lastIndexOf('#') + 1)).data;
  if (how === 'meaning' && !target.embed) return [];
  if (target.embed && how !== 'words') {
    const hits = await deps.search().search({ text, kinds: ['record'], limit: depth, prefix, ...(how === 'meaning' ? { match: 'semantic' as const } : {}) });
    return hits.flatMap((hit) => { const id = idOf(hit.key); return id === undefined ? [] : [{ id, ...(hit.similarity === undefined ? {} : { similarity: hit.similarity }) }]; });
  }
  const hits = await deps.store.text.search({ text, kinds: ['record'], limit: depth, prefix });
  return hits.flatMap((hit) => { const id = idOf(hit.key); return id === undefined ? [] : [{ id }]; });
}

/** The data system over the hub store. */
export class StoreDataService implements DataService {
  readonly #deps: DataDeps;

  constructor(deps: DataDeps) {
    this.#deps = deps;
  }

  get query(): DataQueryService | undefined {
    return this.#deps.query;
  }

  async sets(query: DataSetQuery, asker: DataAsker): Promise<DataSetPage> {
    const text = query.text?.trim().toLowerCase() ?? '';
    // the stored types come from the catalog's accepted manifests (kept for gin's synchronous lookups), never a table scan
    const entries = (await this.#deps.catalog.entries('types', query.system === undefined ? {} : { system: query.system }))
      .filter((entry) => entry.decl.records !== undefined)
      .filter((entry) => text === '' || `${entry.name} ${entry.decl.description} ${entry.decl.display.label}`.toLowerCase().includes(text))
      .sort((a, b) => a.name.localeCompare(b.name));
    const seen: Array<Stored['type']> = [];
    for (const entry of entries) {
      const type = await this.#deps.catalog.type(entry.name);
      if (type?.records !== undefined && asker.access.seesType(type)) { seen.push({ ...type, records: type.records }); }
    }
    const offset = offsetOf(query.cursor);
    const page = seen.slice(offset, offset + (query.limit ?? this.#deps.settings.FNLOOM_DATA_SET_PAGE));
    const counts = this.#deps.store.recordQueries;
    const shared = await counts.counts(page.filter((t) => !this.#ownOnly(t, asker)).map((t) => t.name));
    const own = await counts.counts(page.filter((t) => this.#ownOnly(t, asker)).map((t) => t.name), asker.actor);
    const items = page.map((type): DataSetView => {
      const count = shared.get(type.name) ?? own.get(type.name);
      return {
        type: type.name, system: type.system, description: type.description, storage: type.records, records: count?.count ?? 0,
        ...(count?.updatedAt === undefined ? {} : { updatedAt: count.updatedAt }),
      };
    });
    const next = offset + page.length;
    return next < seen.length ? { items, cursor: String(next) } : { items };
  }

  async find(query: RecordQuery, asker: DataAsker): Promise<RecordPage> {
    const stored = await this.#stored(query.type, asker);
    const list = query.query ?? {};
    const offset = offsetOf(list.cursor);
    const limit = list.limit ?? this.#deps.settings.FNLOOM_RECORD_PAGE;
    const { filters, sort, lists } = this.#checked(stored, list.filters ?? [], list.sort ?? []);
    const text = [query.search, list.text].filter((t): t is string => t !== undefined && t.trim() !== '').join(' ');
    const ranked = text === '' ? undefined : await this.#searched(stored, text, asker);
    const ownOnly = this.#ownOnly(stored.type, asker);
    const found = await this.#asAsker(ownOnly, asker, () => this.#deps.store.recordQueries.find({
      type: stored.type.name, owner: ownOnly ? asker.actor : undefined,
      ids: ranked, filters, lists, sort,
      // a search with no sort of its own is read in rank order below, so it pages over the whole ranked set
      offset: ranked !== undefined && sort.length === 0 ? 0 : offset, limit: ranked !== undefined && sort.length === 0 ? ranked.length || 1 : limit,
    }));
    const items = ranked !== undefined && sort.length === 0
      ? [...found.items].sort((a, b) => ranked.indexOf(a.id) - ranked.indexOf(b.id)).slice(offset, offset + limit)
      : found.items;
    const next = offset + items.length;
    return next < found.total ? { items, cursor: String(next) } : { items };
  }

  async get(query: RecordGet, asker: DataAsker): Promise<DataRecord | undefined> {
    const stored = await this.#stored(query.type, asker);
    const record = await this.#asAsker(this.#ownOnly(stored.type, asker), asker, () => this.#deps.store.table('records').get(query.id));
    return record === undefined || !this.#sees(record, stored, asker) ? undefined : record;
  }

  async table(query: RecordTableQuery, asker: DataAsker): Promise<ResultTable> {
    const stored = await this.#stored(query.type, asker);
    const offset = query.offset ?? 0;
    const limit = query.limit ?? this.#deps.settings.FNLOOM_RECORD_PAGE;
    const page = await this.find({ type: query.type, query: { ...query.query, cursor: offset === 0 ? undefined : String(offset), limit }, ...(query.search === undefined ? {} : { search: query.search }) }, asker);
    const fields = stored.fields;
    const untrusted = new Set(stored.type.records.untrusted ?? []);
    return {
      // one column per field (a scalar one editable in place), then the record's id: the key, and a ref to its type so a
      // row's actions find their record
      columns: [
        // a field someone other than the person wrote is marked, so the model reads its cells fenced as untrusted
        ...fields.map((field) => ({ ...columnOf(field), ...(queryable(field) ? { editable: true } : {}), ...(untrusted.has(field.name) ? { untrusted: true } : {}) })),
        { name: RECORD_ID_COLUMN, label: 'Record', kind: 'text', nullable: false, ref: stored.type.name, key: true },
      ],
      records: { type: stored.type.name, id: RECORD_ID_COLUMN },
      rows: page.items.map((record) => {
        const value = typeof record.value === 'object' && record.value !== null && !Array.isArray(record.value) ? record.value : {};
        return [...fields.map((field) => value[field.name] ?? null), record.id];
      }),
      offset, limit, truncated: page.cursor !== undefined,
      sort: (query.query?.sort ?? []).map((s) => ({ column: s.field, dir: s.dir })),
    };
  }

  async save(input: RecordSave, asker: DataAsker): Promise<DataRecord> {
    const stored = await this.#stored(input.type, asker);
    this.#mayWrite(stored, asker);
    const problems = await this.#deps.catalog.check(stored.type.system, stored.type.def, input.value);
    if (problems.length > 0) { throw reject(400, 'RECORD_INVALID', `the value doesn't fit ${stored.type.name}: ${problems.join('; ')}`); }
    const now = this.#deps.clock();
    if (input.owner !== undefined && !(stored.type.records.owner === 'person' && asker.system === stored.type.system && asker.run === undefined)) {
      throw reject(403, 'RECORD_OWNER_REFUSED', `only ${stored.type.system} itself, outside a run, names whose ${stored.type.name} record it saves`);
    }
    if (input.owner !== undefined) await this.#deps.people?.onlyOwn([input.owner]);
    const owner = stored.type.records.owner === 'person' ? input.owner ?? asker.actor : undefined;
    const { record, before } = await this.#deps.store.tx(async (tx) => {
      const records = tx.table('records');
      const existing = input.id !== undefined ? await records.get(input.id)
        : stored.type.records.shape === 'value' ? (await tx.recordQueries.find({ type: stored.type.name, owner, filters: [], sort: [], offset: 0, limit: 1 })).items[0] : undefined;
      if (input.id !== undefined && (existing === undefined || !this.#sees(existing, stored, asker))) { throw reject(404, 'RECORD_NOT_FOUND', `no record ${input.id} of ${stored.type.name}`); }
      if (input.expect !== undefined && existing !== undefined && existing.version !== input.expect) {
        throw reject(409, 'RECORD_MOVED_ON', `${existing.id} is at version ${String(existing.version)}, not ${String(input.expect)}: read it again and redo the change`);
      }
      const title = this.#titleOf(stored, input.value);
      const next = DataRecord.parse({
        id: existing?.id ?? mintId('record', this.#deps.random), type: stored.type.name, value: input.value, ...(owner === undefined ? {} : { owner: existing?.owner ?? owner }),
        title, version: (existing?.version ?? 0) + 1, createdAt: existing?.createdAt ?? now, updatedAt: now,
        updatedBy: asker.actor, ...(asker.system === undefined ? {} : { updatedBySystem: asker.system }), ...(asker.run === undefined ? {} : { run: asker.run }),
      });
      await records.put(next);
      await tx.table('recordVersions').put(this.#version(next, existing === undefined ? 'created' : 'updated', next.value));
      return { record: next, before: existing };
    });
    await this.#index(stored, record);
    this.#changed(record, before === undefined ? 'created' : 'updated', before?.value, record.value);
    return record;
  }

  async update(input: RecordUpdate, asker: DataAsker): Promise<DataRecord> {
    const stored = await this.#stored(input.type, asker);
    const current = await this.#deps.store.table('records').get(input.id);
    if (current === undefined || !this.#sees(current, stored, asker)) { throw reject(404, 'RECORD_NOT_FOUND', `no record ${input.id} of ${stored.type.name}`); }
    const fields = new Set(stored.fields.map((field) => field.name));
    const unknown = Object.keys(input.set).filter((name) => !fields.has(name));
    if (unknown.length > 0) { throw reject(400, 'RECORD_INVALID', `${stored.type.name} has no field ${unknown.join(', ')}`); }
    const value = typeof current.value === 'object' && current.value !== null && !Array.isArray(current.value) ? current.value : {};
    // the save checks the merged value and the version, in its own transaction
    return this.save({ type: input.type, id: input.id, value: { ...value, ...input.set }, expect: input.expect ?? current.version, ...(input.run === undefined ? {} : { run: input.run }) }, asker);
  }

  async problems(input: RecordSave | RecordUpdate, asker: DataAsker): Promise<InputProblem[]> {
    const type = await this.#deps.catalog.type(input.type);
    if (type?.records === undefined || !asker.access.seesType(type)) { return [{ path: 'type', message: `no stored type ${input.type}` }]; }
    const stored: Stored = { type: { ...type, records: type.records }, fields: recordFields(type.def) };
    if (!this.#writes(stored, asker)) { return [{ path: 'type', message: adminsOnly(type.name) }]; }
    if (!('set' in input)) { return (await this.#deps.catalog.check(type.system, type.def, input.value)).map((problem) => problemAt('value', problem)); }
    const fields = new Set(stored.fields.map((field) => field.name));
    const unknown = Object.keys(input.set).filter((name) => !fields.has(name));
    if (unknown.length > 0) { return unknown.map((name) => ({ path: `set.${name}`, message: `${type.name} has no field ${name}` })); }
    const current = await this.#deps.store.table('records').get(input.id);
    if (current === undefined || !this.#sees(current, stored, asker)) { return []; }
    const value = typeof current.value === 'object' && current.value !== null && !Array.isArray(current.value) ? current.value : {};
    return (await this.#deps.catalog.check(type.system, type.def, { ...value, ...input.set })).map((problem) => problemAt('set', problem));
  }

  async remove(input: RecordRemove, asker: DataAsker): Promise<boolean> {
    const stored = await this.#stored(input.type, asker);
    this.#mayWrite(stored, asker);
    const removed = await this.#deps.store.tx(async (tx) => {
      const record = await tx.table('records').get(input.id);
      if (record === undefined || !this.#sees(record, stored, asker)) { return undefined; }
      await tx.table('records').remove(record.id);
      // who removed it, not who changed it last: the system and run are the asker's (none when it has none)
      const { updatedBySystem: _system, run: _run, ...kept } = record;
      const gone: DataRecord = {
        ...kept, version: record.version + 1, updatedAt: this.#deps.clock(), updatedBy: asker.actor,
        ...(asker.system === undefined ? {} : { updatedBySystem: asker.system }), ...(asker.run === undefined ? {} : { run: asker.run }),
      };
      await tx.table('recordVersions').put(this.#version(gone, 'removed', record.value));
      return gone;
    });
    if (removed === undefined) { return false; }
    this.#changed(removed, 'removed', removed.value, undefined);
    const key = indexKey(removed);
    if (stored.type.records.search.embed) { await this.#deps.indexer().remove('record', [key]); } else { await this.#deps.store.text.remove('record', [key]); }
    return true;
  }

  async versions(query: RecordVersionsQuery, asker: DataAsker): Promise<RecordVersionsPage> {
    const stored = await this.#stored(query.type, asker);
    const page = await this.#deps.store.table('recordVersions').find({
      where: { record: query.id, type: stored.type.name }, order: [['number', 'desc']], limit: query.limit ?? this.#deps.settings.FNLOOM_RECORD_PAGE, cursor: query.cursor,
    });
    // a person-owned record's history is its owner's (and admins'), as the record is; a removed one's, whoever wrote it
    if (this.#ownOnly(stored.type, asker)) {
      const current = await this.#deps.store.table('records').get(query.id);
      const theirs = current === undefined ? page.items.every((version) => version.by === asker.actor) : this.#sees(current, stored, asker);
      if (!theirs) { return { items: [] }; }
    }
    return page;
  }

  async untrusted(type: QualifiedName): Promise<readonly string[]> {
    return (await this.#deps.catalog.type(type))?.records?.untrusted ?? [];
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  /** A stored type the asker sees, with its fields; refused (404) for anything else. */
  async #stored(name: QualifiedName, asker: DataAsker): Promise<Stored> {
    const type = await this.#deps.catalog.type(name);
    if (type?.records === undefined || !asker.access.seesType(type)) { throw reject(404, 'NO_STORED_TYPE', `no stored type ${name}`); }
    return { type: { ...type, records: type.records }, fields: recordFields(type.def) };
  }

  /** Whether the asker may change a type's records: anyone who sees it, unless only admins (and its own system) write it. */
  #writes(stored: Stored, asker: DataAsker): boolean {
    return stored.type.records.writers !== 'admins' || asker.access.admin || asker.system === stored.type.system;
  }

  /** Refused (403) unless the asker may change the type's records (`#writes`). */
  #mayWrite(stored: Stored, asker: DataAsker): void {
    if (!this.#writes(stored, asker)) { throw reject(403, 'RECORD_ADMINS_ONLY', adminsOnly(stored.type.name)); }
  }

  /** Whether reads of a type keep to the asker's own records (`readsOwnOnly`). */
  #ownOnly(type: Pick<TypeRecord, 'system'> & { readonly records: RecordStorage }, asker: DataAsker): boolean {
    return readsOwnOnly(type, asker);
  }

  /**
   * A read of a person-owned type's records made for the person reading (`store/acting.ts`), so a database that keeps
   * rows apart by person (Postgres row-level security) returns only theirs; any other read as the hub.
   */
  #asAsker<T>(ownOnly: boolean, asker: DataAsker, read: () => Promise<T>): Promise<T> {
    return ownOnly ? actingAs({ actor: asker.actor }, read) : read();
  }

  /** Whether the asker sees a record of a stored type. */
  #sees(record: DataRecord, stored: Stored, asker: DataAsker): boolean {
    return record.type === stored.type.name && (!this.#ownOnly(stored.type, asker) || record.owner === asker.actor);
  }

  /**
   * Filters on the type's filterable fields (a list of texts too) with operators their type takes, and sorts on its
   * queryable ones; refused (400) otherwise. `lists` names the filtered fields that hold lists.
   */
  #checked(stored: Stored, filters: readonly Filter[], sort: readonly Sort[]): { filters: Filter[]; sort: Sort[]; lists: string[] } {
    const byName = new Map(stored.fields.map((field) => [field.name, field]));
    const problems: string[] = [];
    for (const filter of filters) {
      const field = byName.get(filter.field);
      if (field === undefined || !filterable(field) || !RECORD_FIELD.test(field.name)) { problems.push(`${stored.type.name} has no filterable field "${filter.field}".`); continue; }
      if (!fieldOpsOf(field).includes(filter.op)) { problems.push(`${field.name} does not take "${filter.op}".`); }
    }
    for (const key of sort) {
      const field = byName.get(key.field);
      if (field === undefined || !queryable(field) || !RECORD_FIELD.test(field.name)) { problems.push(`${stored.type.name} cannot be sorted by "${key.field}".`); }
    }
    if (problems.length > 0) { throw reject(400, 'BAD_RECORD_QUERY', problems.join(' ')); }
    const lists = [...new Set(filters.map((filter) => filter.field))].filter((name) => byName.get(name)?.list === true);
    return { filters: [...filters], sort: [...sort], lists };
  }

  /**
   * The ids of a type's records that match text (and meaning, when the type is embedded), best first: the index query
   * keeps to the type's keys (and the asker's own, when reads keep to them), so other records never use up the depth.
   */
  async #searched(stored: Stored, text: string, asker: DataAsker): Promise<RecordId[]> {
    const found = await searchRecords(this.#deps, { type: stored.type.name, embed: stored.type.records.search.embed, owner: this.#ownOnly(stored.type, asker) ? asker.actor : undefined }, text, 'words-or-meaning');
    return found.map((hit) => hit.id);
  }

  /** Keep a record's search text current. */
  async #index(stored: Stored, record: DataRecord): Promise<void> {
    const text = searchText(record.value, stored.type.records, record.title);
    const key = indexKey(record);
    if (stored.type.records.search.embed) {
      // embedded by the hub's embedder, a model call like any other; the words are searchable at once
      await this.#deps.indexer().upsert([{ kind: 'record', key, text, system: stored.type.system }], { vectors: 'background' });
    } else {
      await this.#deps.store.text.upsert([{ kind: 'record', key, text }]);
    }
  }

  /** A record's title: its type's `display.title` field, else its first text field, else its type's label. */
  #titleOf(stored: Stored, value: unknown): string {
    const fields = new Map<string, unknown>(typeof value === 'object' && value !== null ? Object.entries(value) : []);
    const named = stored.type.display.title === undefined ? undefined : fields.get(stored.type.display.title);
    const first = stored.fields.find((field) => field.kind === 'text' && typeof fields.get(field.name) === 'string');
    const title = typeof named === 'string' ? named : first === undefined ? undefined : fields.get(first.name);
    return typeof title === 'string' && title.trim() !== '' ? title.slice(0, 200) : stored.type.display.label;
  }

  /** Tell whoever listens (`DataDeps.changed`) of a committed change, with the record's version after it. */
  #changed(record: DataRecord, change: RecordChange['change'], before: DataRecord['value'] | undefined, after: DataRecord['value'] | undefined): void {
    this.#deps.changed?.({
      type: record.type, id: record.id, change, version: record.version, ...(before === undefined ? {} : { before }), ...(after === undefined ? {} : { after }),
      ...(record.owner === undefined ? {} : { owner: record.owner }), ...(record.updatedBy === undefined ? {} : { by: record.updatedBy }),
      ...(record.updatedBySystem === undefined ? {} : { bySystem: record.updatedBySystem }), ...(record.run === undefined ? {} : { run: record.run }), at: record.updatedAt,
    });
  }

  /** A version row of a record. */
  #version(record: DataRecord, change: RecordVersion['change'], value: DataRecord['value']): RecordVersion {
    return {
      id: recordVersionId(record.id, record.version), record: record.id, type: record.type, number: record.version, change, value, at: record.updatedAt,
      ...(record.updatedBy === undefined ? {} : { by: record.updatedBy }), ...(record.updatedBySystem === undefined ? {} : { bySystem: record.updatedBySystem }),
      ...(record.run === undefined ? {} : { run: record.run }),
    };
  }
}

/** Why a change to an admins-only type was refused. */
function adminsOnly(type: QualifiedName): string {
  return `only an admin changes ${type} records`;
}

/** A catalog check's line (`stars: Expected a number`, or a message for the whole value) as a problem under an arg. */
function problemAt(arg: string, line: string): InputProblem {
  const split = /^([\w$.[\]-]+): (.+)$/s.exec(line);
  return split === null ? { path: arg, message: line } : { path: `${arg}.${split[1] ?? ''}`, message: split[2] ?? line };
}
