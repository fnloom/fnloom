/**
 * The fake hub's data system, for tests only: records of stored types kept in memory and answered the way the hub
 * answers `records`, `record`, `recordTable`, `saveRecord` and `removeRecord` (filters and sorts on top-level fields,
 * text search over the type's text fields, offset cursors, versions, `expect`, person-owned records, and declared refs
 * between the types it knows: a save naming a record that isn't there is refused, a removal refuses or clears as each
 * ref says). The real hub keeps them in its database and searches them there, and checks refs to people, groups and
 * resources too; nothing here is a pattern for a system's own code.
 */
import { ApiError, reject } from '@ayepi/core';
import {
  isRecordTarget, mintId, RECORD_MOVED_ON, recordVersionId, refsTo,
  type ActorId, type ColumnKind, type DataRecord, type Filter, type GinTypeDef, type Json, type ListQuery, type QualifiedName, type RecordGet, type RecordPage,
  type RecordId, type RecordQuery, type RecordRemove, type RecordSave, type RecordsGet, type RecordsRemove, type RecordsSave, type RecordsSaved, type RecordStorage, type RecordTableQuery, type RecordVersion, type ResultColumn, type ResultTable, type RunId, type TypeDecl,
} from '@fnloom/core';

/** A stored type as the fake knows it: its declaration (with `records`). */
export type StoredTypeDecl = TypeDecl & { readonly records: RecordStorage };

/** How many records a page holds when the query names no limit. */
const DEFAULT_PAGE = 50;

/** Records of stored types in memory, answered like the hub's data endpoints. */
export class FakeRecords {
  /** Every record, by id, in the order saved. */
  readonly records = new Map<string, DataRecord>();
  /** Every version written, oldest first. */
  readonly versions: RecordVersion[] = [];
  readonly #types: (name: QualifiedName) => StoredTypeDecl | undefined;
  readonly #owner: () => ActorId;
  readonly #all: () => Iterable<{ readonly name: QualifiedName; readonly decl: StoredTypeDecl }>;

  /**
   * `types` finds a stored type's declaration (the system's manifest); `owner` is the person a run acts for; `all` lists
   * every stored type it knows, by qualified name (for the refs a removal applies; none by default).
   */
  constructor(types: (name: QualifiedName) => StoredTypeDecl | undefined, owner: () => ActorId, all: () => Iterable<{ readonly name: QualifiedName; readonly decl: StoredTypeDecl }> = () => []) {
    this.#types = types;
    this.#owner = owner;
    this.#all = all;
  }

  /** The records of one type, newest change first (what a test reads back). */
  of(type: QualifiedName): DataRecord[] {
    return [...this.records.values()].filter((record) => record.type === type).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  find(query: RecordQuery): RecordPage {
    const { rows, offset, limit } = this.#select(query, query.query);
    const items = rows.slice(offset, offset + limit);
    return { items, ...(offset + limit < rows.length ? { cursor: String(offset + limit) } : {}) };
  }

  get(body: RecordGet): { record?: DataRecord } {
    this.#stored(body.type);
    const record = this.records.get(body.id);
    return record === undefined || record.type !== body.type || !this.#sees(record, body.run) ? {} : { record };
  }

  table(body: RecordTableQuery): ResultTable {
    const decl = this.#stored(body.type);
    const offset = body.offset ?? 0;
    const limit = body.limit ?? DEFAULT_PAGE;
    const { rows } = this.#select(body, body.query);
    const fields = Object.entries(decl.def.props ?? {});
    const columns: ResultColumn[] = [
      ...fields.map(([name, prop]): ResultColumn => ({ name, kind: columnKind(prop.type), nullable: prop.type.name === 'optional' })),
      { name: 'id', kind: 'text', nullable: false, ref: body.type },
    ];
    const page = rows.slice(offset, offset + limit);
    return {
      columns,
      rows: page.map((record) => [...fields.map(([name]) => fieldOf(record.value, name) ?? null), record.id]),
      offset,
      limit,
      total: rows.length,
      truncated: offset + limit < rows.length,
      sort: [],
    };
  }

  save(body: RecordSave, time = Date.now()): DataRecord {
    const decl = this.#stored(body.type);
    const existing = body.id === undefined
      ? (decl.records.shape === 'value' ? this.of(body.type).find((record) => this.#sees(record, body.run)) : undefined)
      : this.records.get(body.id);
    if (body.id !== undefined && (existing === undefined || existing.type !== body.type || !this.#sees(existing, body.run))) {
      throw reject(404, 'NOT_FOUND', `No ${body.type} record ${body.id}.`);
    }
    if (body.expect !== undefined && existing !== undefined && existing.version !== body.expect) {
      throw reject(409, RECORD_MOVED_ON, `The record is at version ${String(existing.version)}, not ${String(body.expect)}.`);
    }
    // as the hub: only the type's own system, outside a run, names a new person-owned record's owner
    if (body.owner !== undefined && (decl.records.owner !== 'person' || body.run !== undefined)) {
      throw reject(403, 'RECORD_OWNER_REFUSED', `Only the system itself, outside a run, names whose ${body.type} record it saves.`);
    }
    // as the hub: each declared ref to a stored type it knows names a record of that type
    for (const [field, ref] of Object.entries(decl.records.refs ?? {})) {
      if (!isRecordTarget(ref.to) || this.#types(ref.to) === undefined) { continue; }
      const missing = idsOf(body.value, field).filter((id) => this.records.get(id)?.type !== ref.to);
      if (missing.length > 0) { throw reject(400, 'RECORD_REF_MISSING', `the value doesn't fit ${body.type}: ${field}: no ${ref.to} ${missing.join(', ')}`); }
    }
    const record: DataRecord = {
      id: existing?.id ?? mintId('record'),
      type: body.type,
      value: body.value,
      ...(decl.records.owner === 'person' ? { owner: existing?.owner ?? body.owner ?? this.#owner() } : {}),
      title: titleOf(decl, body.value),
      version: (existing?.version ?? 0) + 1,
      createdAt: existing?.createdAt ?? time,
      updatedAt: time,
      updatedBy: this.#owner(),
      ...(body.run === undefined ? {} : { run: body.run }),
    };
    this.records.set(record.id, record);
    this.#version(record, existing === undefined ? 'created' : 'updated', time);
    return record;
  }

  /** The batch read (`recordsGet`): the records found, in the order asked. */
  getMany(body: RecordsGet): { records: DataRecord[] } {
    return { records: [...new Set(body.ids)].flatMap((id) => this.get({ type: body.type, id, ...(body.run === undefined ? {} : { run: body.run }) }).record ?? []) };
  }

  /** The batch save (`recordsSave`): each save on its own, a refused one told with its code, as the hub does. */
  saveMany(body: RecordsSave, time = Date.now()): RecordsSaved {
    return {
      results: body.items.map((item) => {
        try {
          return { record: this.save({ ...item, type: body.type, ...(body.run === undefined ? {} : { run: body.run }) }, time) };
        } catch (error) {
          if (!(error instanceof ApiError)) { throw error; }
          return { refused: { code: error.code, message: error.message, status: error.status } };
        }
      }),
    };
  }

  /** The batch removal (`recordsRemove`): the ids that were there. */
  removeMany(body: RecordsRemove, time = Date.now()): { removed: RecordId[] } {
    return { removed: [...new Set(body.ids)].filter((id) => this.remove({ type: body.type, id, ...(body.run === undefined ? {} : { run: body.run }) }, time).removed) };
  }

  remove(body: RecordRemove, time = Date.now()): { removed: boolean } {
    this.#stored(body.type);
    const record = this.records.get(body.id);
    if (record === undefined || record.type !== body.type || !this.#sees(record, body.run)) { return { removed: false }; }
    // as the hub: the refs other types declare onto this one refuse the removal, or are cleared
    const rules = refsTo(body.type, [...this.#all()].map(({ name, decl }) => ({ name, records: decl.records })));
    const holders = (from: QualifiedName, field: string) => this.of(from).filter((held) => held.id !== record.id && idsOf(held.value, field).includes(record.id));
    for (const { from, field } of rules.filter(({ ref }) => ref.onRemove === 'refuse')) {
      const count = holders(from, field).length;
      if (count > 0) { throw reject(409, 'RECORD_REFERENCED', `${record.id} is named by ${String(count)} ${from} record${count === 1 ? '' : 's'} (${field}), which refuse its removal`); }
    }
    for (const { from, field, ref } of rules.filter(({ ref }) => ref.onRemove === 'clear')) {
      for (const held of holders(from, field)) {
        const value = typeof held.value === 'object' && held.value !== null && !Array.isArray(held.value) ? held.value : {};
        const cleared: Json = ref.many === true
          ? { ...value, [field]: idsOf(held.value, field).filter((id) => id !== record.id) }
          : Object.fromEntries(Object.entries(value).filter(([name]) => name !== field));
        const next: DataRecord = { ...held, value: cleared, version: held.version + 1, updatedAt: time, updatedBy: this.#owner() };
        this.records.set(next.id, next);
        this.#version(next, 'updated', time);
      }
    }
    this.records.delete(body.id);
    this.#version({ ...record, version: record.version + 1 }, 'removed', time);
    return { removed: true };
  }

  /** The records a query selects, filtered, searched and sorted, with its offset and limit. */
  #select(query: RecordQuery, list: Omit<ListQuery, 'cursor' | 'limit'> & Partial<Pick<ListQuery, 'cursor' | 'limit'>> | undefined): { rows: DataRecord[]; offset: number; limit: number } {
    const decl = this.#stored(query.type);
    const fields = new Set(Object.keys(decl.def.props ?? {}));
    for (const field of [...(list?.filters ?? []).map((f) => f.field), ...(list?.sort ?? []).map((s) => s.field)]) {
      if (!fields.has(field)) { throw reject(400, 'UNKNOWN_FIELD', `${query.type} has no field ${field}.`); }
    }
    const words = [list?.text, query.search].filter((text): text is string => text !== undefined && text !== '').join(' ').toLowerCase().split(/\s+/).filter((word) => word !== '');
    const rows = this.of(query.type)
      .filter((record) => this.#sees(record, query.run))
      .filter((record) => (list?.filters ?? []).every((filter) => matches(filter, fieldOf(record.value, filter.field))))
      .filter((record) => words.length === 0 || words.every((word) => decl.records.search.text.some((field) => textOf(fieldOf(record.value, field)).toLowerCase().includes(word))));
    for (const sort of [...(list?.sort ?? [])].reverse()) {
      rows.sort((a, b) => compare(fieldOf(a.value, sort.field), fieldOf(b.value, sort.field)) * (sort.dir === 'asc' ? 1 : -1));
    }
    return { rows, offset: Number(list?.cursor ?? '0'), limit: list?.limit ?? DEFAULT_PAGE };
  }

  /** A stored type's declaration (one of the system's own). */
  #stored(type: QualifiedName): StoredTypeDecl {
    const decl = this.#types(type);
    if (decl === undefined) { throw reject(404, 'NOT_FOUND', `${type} is not a stored type (declare it with type({ records })).`); }
    return decl;
  }

  /**
   * Whether the asker sees a record: in a run, a person-owned one only its owner; outside a run the system keeps the
   * records of its own types, every one, as the hub lets it.
   */
  #sees(record: DataRecord, run: RunId | undefined): boolean {
    return run === undefined || record.owner === undefined || record.owner === this.#owner();
  }

  #version(record: DataRecord, change: RecordVersion['change'], at: number): void {
    this.versions.push({
      id: recordVersionId(record.id, record.version), record: record.id, type: record.type, number: record.version, change, value: record.value, at,
      ...(record.updatedBy === undefined ? {} : { by: record.updatedBy }),
      ...(record.run === undefined ? {} : { run: record.run }),
    });
  }
}

/** A field value as text for matching: text as itself, anything else as JSON (a list of tags matches by its items). */
function textOf(value: Json | undefined): string {
  return value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value);
}

/** The ids a ref field holds: one, a list, or none. */
function idsOf(value: Json, field: string): string[] {
  const held = fieldOf(value, field);
  return typeof held === 'string' ? [held] : Array.isArray(held) ? held.filter((id): id is string => typeof id === 'string') : [];
}

/** A top-level field of a JSON value. */
function fieldOf(value: Json, field: string): Json | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value[field] : undefined;
}

/** A record's title: its type's `display.title` field, as text. */
function titleOf(decl: TypeDecl, value: Json): string {
  const field = decl.display.title;
  const title = field === undefined ? undefined : fieldOf(value, field);
  return title === undefined || title === null ? '' : typeof title === 'object' ? JSON.stringify(title) : String(title);
}

/** The result column kind of a field's gin type. */
function columnKind(type: GinTypeDef): ColumnKind {
  const inner = type.name === 'optional' || type.name === 'nullable' ? type.generic?.['T'] ?? type : type;
  switch (inner.name) {
    case 'text': case 'enum': return 'text';
    case 'num': return isWhole(inner) ? 'integer' : 'number';
    case 'bool': return 'boolean';
    case 'date': return 'date';
    case 'timestamp': return 'datetime';
    default: return 'json';
  }
}

/** Whether a num type holds whole numbers. */
function isWhole(type: GinTypeDef): boolean {
  const options: unknown = type.options;
  return typeof options === 'object' && options !== null && 'whole' in options && options.whole === true;
}

/** Order two field values: numbers and text as such, absent last. */
function compare(a: Json | undefined, b: Json | undefined): number {
  if (a === undefined || a === null) { return b === undefined || b === null ? 0 : 1; }
  if (b === undefined || b === null) { return -1; }
  if (typeof a === 'number' && typeof b === 'number') { return a - b; }
  return textOf(a).localeCompare(textOf(b));
}

/**
 * Whether a field value passes one filter. A list (`categories: text[]`) passes as the hub's does: when any of its
 * values passes (none, for `isNot` and `notIn`), the list operators comparing its values as a set, `empty` with none.
 */
function matches(filter: Filter, value: Json | undefined): boolean {
  if (Array.isArray(value)) { return listMatches(filter, value); }
  switch (filter.op) {
    case 'is': case 'has': return value === filter.value;
    case 'isNot': return value !== filter.value;
    case 'gt': return compare(value, filter.value) > 0 && value !== undefined;
    case 'gte': return compare(value, filter.value) >= 0 && value !== undefined;
    case 'lt': return compare(value, filter.value) < 0 && value !== undefined;
    case 'lte': return compare(value, filter.value) <= 0 && value !== undefined;
    case 'contains': return textOf(value).toLowerCase().includes(String(filter.value).toLowerCase());
    case 'in': case 'hasAny': return filter.values.some((one) => one === value);
    case 'notIn': case 'hasNone': return !filter.values.some((one) => one === value);
    case 'hasAll': return filter.values.every((one) => one === value);
    case 'between': return value !== undefined && compare(value, filter.from) >= 0 && compare(value, filter.to) <= 0;
    case 'empty': return value === undefined || value === null || value === '';
    case 'notEmpty': return !(value === undefined || value === null || value === '');
  }
}

/** Whether a list field's values pass one filter (`matches`). */
function listMatches(filter: Filter, values: readonly Json[]): boolean {
  switch (filter.op) {
    case 'empty': return values.length === 0;
    case 'notEmpty': return values.length > 0;
    case 'isNot': return !values.some((one) => one === filter.value);
    case 'notIn': case 'hasNone': return !values.some((one) => filter.values.some((wanted) => wanted === one));
    case 'hasAll': return filter.values.every((wanted) => values.includes(wanted));
    case 'is': case 'has': case 'gt': case 'gte': case 'lt': case 'lte': case 'contains': case 'in': case 'hasAny': case 'between': return values.some((one) => matches(filter, one));
  }
}
