/**
 * The hub data query's engine ("Hub data query", `hub/records_*`): every stored type the asker sees becomes an
 * `@aeye/query` type over the one `records` table, so the shared query pipeline (`@fnloom/sdk/query`) checks, plans and
 * runs queries over the hub's records as it does over a database's tables.
 *
 * - **Types.** One `TypeDef` per visible stored type, named like the Data page (`tasks/Task` is `tasks.Task`). Its
 *   fields are the type's top-level fields, each nested object's fields one level down (`estimate.time`), and the
 *   record's own columns where no field takes the name: `id` (the identity), `title`, `createdAt`, `updatedAt` and, for
 *   a person-owned type, `owner`.
 * - **Backing.** Each type is backed by `records` (`TypeBacking.name`); each field computes the dialect's JSON read of
 *   the record's `value` at a path that comes from the type's own field names (checked against `RECORD_FIELD`), never
 *   from a query; `createdAt` / `updatedAt` read the stored milliseconds as timestamps.
 * - **Access.** `TypeBacking.access` (row security, which `@aeye/query` ANDs into every occurrence of the type: the
 *   FROM, every join, every subquery) keeps each occurrence to its own type's records and, for a person-owned type the
 *   asker reads only their own of (`ownOnly`), to the asker's records. The engine holds only types the asker sees, so a
 *   join to a type they can't see can't be written at all.
 * - **Relations (declared refs).** A stored type's refs (`RecordStorage.refs`, read with core's `relationsOf`) become
 *   `@aeye/query` relations joined by name (`board` → `tasks/Board`, with the declared inverse as the has-many on the
 *   target). A ref to a type the asker can't see stays a plain id field (no join); a list ref stays a list of ids.
 * - **Reads the indexes serve.** A field is read with the store driver's SQL (`StoreSql.queryValueText`, the expression
 *   the record indexes are made on), so a filter, join or group on a declared ref or listed field finds its rows through
 *   an index; on Postgres a comparison of a number, bool, date or timestamp field with a bound value is written on the
 *   index's read rather than the typed value (`compare.ts`).
 */
import { createHash } from 'node:crypto';
import { PostgresDialect, QueryEngine, SqliteDialect, SqlText, createRegistry, type Dialect, type FieldDef, type FieldTypeDef, type SqlContext, type TypeBacking, type TypeDef } from '@aeye/query';
import { isRecordTarget, relationsOf, type ActorId, type GinTypeDef, type QualifiedName, type RecordRelation, type RecordStorage, type TypeRecord } from '@fnloom/core';
import { z } from 'zod';
import type { StoreSql } from '../../store/driver.ts';
import { RECORD_FIELD } from '../../store/records.ts';
import { KEY_COLUMN } from '../../store/schema.ts';
import { indexedComparisons, type IndexedCompare } from './compare.ts';

/** A stored type as the engine is built from it: its record, how many records the asker sees, and whether only theirs. */
export interface EngineType {
  readonly type: TypeRecord & { readonly records: RecordStorage };
  /** How many of its records the asker sees (the cost estimate's row count). */
  readonly count: number;
  /** Reads keep to the asker's own records (a person-owned type, for anyone but an admin or its own system outside a run). */
  readonly ownOnly: boolean;
}

/**
 * The relations the engine joins over, for the stored types the asker sees (`seen`): each type's declared refs
 * (`RecordStorage.refs`), read with core's `relationsOf` (`record-refs.ts`). Only an `out` ref to a stored type the
 * asker sees, holding one id, becomes a relation (its inverse, when declared, the has-many on the target); a list ref
 * stays a list of ids, and a ref to a type the asker can't see stays a plain id field, with no join.
 */
export type RelationsOf = (type: EngineType['type'], seen: readonly EngineType['type'][]) => readonly RecordRelation[];

/** The declared refs of the stored types, as core reads them. */
export const DECLARED_RELATIONS: RelationsOf = (type, seen) => {
  const names = new Set(seen.map((one) => one.name));
  return relationsOf(type.name, seen.map((one) => ({ name: one.name, records: one.records })), (name) => names.has(name));
};

/** Where a field's value is read from: a column of the record, or a path inside its value. */
type FieldSource =
  | { readonly from: 'column'; readonly column: string; readonly time?: boolean }
  | { readonly from: 'value'; readonly path: readonly string[]; readonly kind: FieldTypeDef['kind'] };

/** One field of a record type as the engine reads it. */
export interface RecordQueryField {
  readonly name: string;
  readonly source: FieldSource;
}

/** One stored type in the engine. */
export interface RecordQueryType {
  /** Its name in queries (`tasks.Task`). */
  readonly name: string;
  readonly stored: EngineType;
  readonly def: TypeDef;
  readonly fields: readonly RecordQueryField[];
  /** A digest of its shape (its fields and their types), so a saved query knows when the type changed. */
  readonly hash: string;
  /** Each ref field that joins, by the relation beside it (`board` → `board_record`): what generated fns join over. */
  readonly refs: ReadonlyMap<string, string>;
}

/** The engine over the stored types one asker sees. */
export interface RecordsEngine {
  readonly engine: QueryEngine;
  readonly dialect: Dialect;
  readonly dialectName: 'sqlite' | 'postgres';
  /** Its types by name in queries. */
  readonly types: ReadonlyMap<string, RecordQueryType>;
  /** The name in queries of a stored type (`tasks/Task` → `tasks.Task`), when the asker sees it. */
  nameOf(type: QualifiedName): string | undefined;
}

/** A stored type's name in queries: `tasks/Task` is `tasks.Task`, as the Data page writes it. */
export function queryTypeName(type: QualifiedName): string {
  return type.replace('/', '.');
}

/** The record columns that are fields of every type (when no value field takes the name). */
const RECORD_COLUMNS = ['id', 'title', 'createdAt', 'updatedAt'] as const;

/** An object def's props, as gin writes them. */
const ObjDef = z.object({ name: z.literal('obj'), props: z.record(z.string(), z.object({ type: z.custom<GinTypeDef>((value) => typeof value === 'object' && value !== null), docs: z.string().optional() })) });
const Wrapped = z.object({ name: z.enum(['optional', 'nullable']), generic: z.object({ T: z.custom<GinTypeDef>((value) => typeof value === 'object' && value !== null) }) });
const EnumOptions = z.object({ values: z.record(z.string(), z.union([z.string(), z.number()])) });
const NumOptions = z.object({ min: z.number().optional(), max: z.number().optional(), whole: z.boolean().optional() });
const ListDef = z.object({ name: z.literal('list'), generic: z.object({ V: z.custom<GinTypeDef>((value) => typeof value === 'object' && value !== null) }) });

/** A gin type without its optional or nullable wrapper, and whether it had one. */
function unwrap(type: GinTypeDef): { readonly type: GinTypeDef; readonly nullable: boolean } {
  const wrapped = Wrapped.safeParse(type);
  return wrapped.success ? { type: unwrap(wrapped.data.generic.T).type, nullable: true } : { type, nullable: false };
}

/** A scalar gin type as a query field type, or undefined for anything that isn't one. */
function scalarOf(type: GinTypeDef, search: boolean, embed: boolean): FieldTypeDef | undefined {
  switch (type.name) {
    case 'text': case 'string': case 'email': case 'url': case 'uuid': case 'time':
      return { kind: 'text', ...(search ? { search: true } : {}), ...(embed ? { semantic: true } : {}) };
    case 'num': case 'number': case 'int': {
      const options = NumOptions.safeParse(type.options ?? {});
      const bounds = options.success ? options.data : {};
      return { kind: 'number', ...(bounds.min === undefined ? {} : { min: bounds.min }), ...(bounds.max === undefined ? {} : { max: bounds.max }), ...(bounds.whole === true || type.name === 'int' ? { whole: true } : {}) };
    }
    case 'bool': return { kind: 'bool' };
    case 'date': return { kind: 'date' };
    case 'timestamp': return { kind: 'timestamp' };
    case 'enum': {
      const options = EnumOptions.safeParse(type.options);
      const values = options.success ? Object.values(options.data.values) : [];
      const numeric = values.length > 0 && values.every((value) => typeof value === 'number');
      const members = values.map((value) => ({ value }));
      return numeric ? { kind: 'number', values: members } : { kind: 'text', values: members };
    }
    default: return undefined;
  }
}

/** A field's query type: a scalar, a list (of scalars), or JSON for anything else. */
function fieldTypeOf(type: GinTypeDef, search: boolean, embed: boolean): FieldTypeDef {
  const scalar = scalarOf(type, search, embed);
  if (scalar !== undefined) { return scalar; }
  const list = ListDef.safeParse(type);
  if (list.success) {
    const item = scalarOf(unwrap(list.data.generic.V).type, false, false);
    return item === undefined ? { kind: 'array' } : { kind: 'array', item };
  }
  return { kind: 'json' };
}

/** A path as SQLite's JSON path (`$.estimate.time`): only names `RECORD_FIELD` passes reach here. */
function jsonPath(path: readonly string[]): string {
  return `$.${path.join('.')}`;
}

/** A record's `value` column on a query's alias, as SQL text (the driver's reads take it so). */
function valueColumn(alias: string, ctx: SqlContext): string {
  return ctx.dialect.field(alias, 'value').render(ctx.dialect).sql;
}

/** A field's text read: the driver's (`StoreSql.queryValueText`), else the engine's own. */
function textRead(dialect: 'sqlite' | 'postgres', reads: FieldReads, column: string, path: readonly string[]): string {
  return reads.queryValueText?.(column, path) ?? (dialect === 'sqlite' ? `json_extract(${column}, '${jsonPath(path)}')` : `((${column})::jsonb #>> '{${path.join(',')}}')`);
}

/** A field's JSON read on Postgres: the driver's (`StoreSql.queryValueJson`), else the engine's own. */
function jsonRead(reads: FieldReads, column: string, path: readonly string[]): string {
  return reads.queryValueJson?.(column, path) ?? `((${column})::jsonb #> '{${path.join(',')}}')`;
}

/**
 * A field's value read from a record's `value`, as the dialect reads JSON. For a top-level field the text read is the
 * SQL the record indexes are made on (`store/record-indexes.ts`, through the driver's `StoreSql.queryValueText`), so a
 * filter, join or group on a declared ref or a listed field reads its index: SQLite's `json_extract(value, '$.field')`
 * (the table alias doesn't matter to the planner), which already reads numbers and bools natively; Postgres' text read
 * (NUL-safe, `collate "C"`), cast for a number, bool, date or timestamp field. Postgres' comparisons of those with bound
 * values are written on the indexes' reads instead (`indexedCompare`).
 */
function valueSql(dialect: 'sqlite' | 'postgres', reads: FieldReads, alias: string, path: readonly string[], kind: FieldTypeDef['kind'], ctx: SqlContext): SqlText {
  const column = valueColumn(alias, ctx);
  if (dialect === 'sqlite') { return SqlText.raw(textRead(dialect, reads, column, path)); }
  if (kind === 'array') { return SqlText.raw(`ARRAY(SELECT jsonb_array_elements_text(${jsonRead(reads, column, path)}))`); }
  if (kind === 'json') { return SqlText.raw(jsonRead(reads, column, path)); }
  const text = textRead(dialect, reads, column, path);
  switch (kind) {
    case 'number': case 'money': return SqlText.raw(`(${text})::numeric`);
    case 'bool': return SqlText.raw(`(${text})::boolean`);
    case 'date': return SqlText.raw(`(${text})::date`);
    case 'text': case 'relation': return SqlText.raw(text);
    case 'timestamp': return SqlText.raw(`(${text})::timestamptz`);
  }
}

/** A date as JSON writes one (`YYYY-MM-DD`), which orders as its text does. */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * How a field of a kind compares with bound values on Postgres through an index (`compare.ts`), when the driver gives
 * the read: a number or bool as `jsonb` (`queryValueJson`), a date or timestamp as its text (`queryValueText`).
 */
function indexedCompare(reads: FieldReads, path: readonly string[], kind: FieldTypeDef['kind']): IndexedCompare | undefined {
  const { queryValueJson, queryValueText } = reads;
  const cast = (value: number | boolean, type: string): SqlText => SqlText.concat([SqlText.raw('to_jsonb(CAST('), SqlText.param(value), SqlText.raw(` AS ${type}))`)]);
  switch (kind) {
    case 'number': case 'money':
      return queryValueJson === undefined ? undefined : {
        read: (alias, ctx) => SqlText.raw(queryValueJson(valueColumn(alias, ctx), path)),
        bind: (value) => (typeof value === 'number' && Number.isFinite(value) ? cast(value, 'numeric') : undefined),
      };
    case 'bool':
      return queryValueJson === undefined ? undefined : {
        read: (alias, ctx) => SqlText.raw(queryValueJson(valueColumn(alias, ctx), path)),
        bind: (value) => (typeof value === 'boolean' ? cast(value, 'boolean') : undefined),
      };
    case 'date':
      return queryValueText === undefined ? undefined : {
        read: (alias, ctx) => SqlText.raw(`(${queryValueText(valueColumn(alias, ctx), path)})`),
        bind: (value) => (typeof value === 'string' && ISO_DATE.test(value) ? SqlText.param(value) : undefined),
      };
    case 'timestamp':
      return queryValueText === undefined ? undefined : {
        read: (alias, ctx) => SqlText.raw(`(${queryValueText(valueColumn(alias, ctx), path)})`),
        // as a stored timestamp is written (`toISOString`), so the two order as their text does
        bind: (value) => {
          const time = typeof value === 'string' ? Date.parse(value) : Number.NaN;
          return Number.isFinite(time) ? SqlText.param(new Date(time).toISOString()) : undefined;
        },
      };
    // text (and a ref's id) already reads as its index has it; JSON and lists have no such index
    case 'text': case 'relation': case 'json': case 'array': return undefined;
  }
}

/** A stored milliseconds column read as a timestamp. */
function timeSql(dialect: 'sqlite' | 'postgres', alias: string, column: string, ctx: SqlContext): SqlText {
  const value = ctx.dialect.field(alias, column);
  return dialect === 'sqlite'
    ? SqlText.concat([SqlText.raw('strftime(\'%Y-%m-%dT%H:%M:%fZ\', '), value, SqlText.raw(' / 1000.0, \'unixepoch\')')])
    : SqlText.concat([SqlText.raw('to_timestamp('), value, SqlText.raw(' / 1000.0)')]);
}

/**
 * A declared ref's join: the ref's value is the target's id, read from its key (`_key`, the primary key). On SQLite
 * the equality is written twice, against the key as a column and against `+key` (no affinity): the column's text
 * affinity keeps the planner from probing the ref's expression index with it (the index's expression has none), so a
 * join from the target's side (a board's tasks, the has-many) would read every record of the type; the column form
 * keeps the primary key for a join from the ref's side. Postgres has no affinity: one equality serves both.
 */
function refJoinSql(dialect: 'sqlite' | 'postgres', value: SqlText, id: SqlText): SqlText {
  const equal = SqlText.concat([value, SqlText.raw(' = '), id]);
  return dialect === 'sqlite' ? SqlText.concat([SqlText.raw('('), equal, SqlText.raw(' AND '), value, SqlText.raw(' = +'), id, SqlText.raw(')')]) : equal;
}

/** The name of the relation a ref field gets beside it: `<field>_record` (another when a field takes it). */
export function relationFieldName(field: string, defs: readonly FieldDef[]): string {
  const taken = new Set(defs.map((def) => def.name));
  for (const candidate of [`${field}_record`, `${field}_ref`]) { if (!taken.has(candidate)) { return candidate; } }
  return `${field}_${String(taken.size)}`;
}

/** How many bytes a record is guessed to take, for the cost estimate. */
const RECORD_BYTES = 400;

/** What one type's fields are: its value's fields (nested objects one level down), then the record's columns. */
function fieldsOf(stored: EngineType): { defs: FieldDef[]; fields: RecordQueryField[] } {
  const records = stored.type.records;
  const search = new Set(records.search.text);
  const defs: FieldDef[] = [];
  const fields: RecordQueryField[] = [];
  const obj = ObjDef.safeParse(stored.type.def);
  const add = (name: string, path: readonly string[], type: GinTypeDef, nullable: boolean, docs: string | undefined): void => {
    const fieldType = fieldTypeOf(type, search.has(path[0] ?? ''), records.search.embed && search.has(path[0] ?? ''));
    defs.push({ name, type: fieldType, ...(nullable ? { nullable: true } : {}), ...(docs === undefined ? {} : { description: docs }) });
    fields.push({ name, source: { from: 'value', path, kind: fieldType.kind } });
  };
  for (const [name, prop] of Object.entries(obj.success ? obj.data.props : {})) {
    if (!RECORD_FIELD.test(name)) { continue; }
    const { type, nullable } = unwrap(prop.type);
    const nested = ObjDef.safeParse(type);
    if (!nested.success) { add(name, [name], type, nullable, prop.docs); continue; }
    // one level of nested objects, as dotted fields (`estimate.time`); deeper ones are JSON
    for (const [inner, innerProp] of Object.entries(nested.data.props)) {
      if (!RECORD_FIELD.test(inner)) { continue; }
      const unwrapped = unwrap(innerProp.type);
      const deeper = ObjDef.safeParse(unwrapped.type).success;
      add(`${name}.${inner}`, [name, inner], deeper ? { name: 'json' } : unwrapped.type, nullable || unwrapped.nullable, innerProp.docs ?? prop.docs);
    }
  }
  const taken = new Set(defs.map((def) => def.name));
  for (const column of RECORD_COLUMNS) {
    if (taken.has(column)) { continue; }
    const time = column === 'createdAt' || column === 'updatedAt';
    defs.push({
      name: column, type: time ? { kind: 'timestamp' } : { kind: 'text' },
      description: column === 'id' ? 'The record\'s id.' : column === 'title' ? 'The record\'s title, as lists show it.' : column === 'createdAt' ? 'When the record was made.' : 'When the record last changed.',
    });
    fields.push({ name: column, source: { from: 'column', column, ...(time ? { time: true } : {}) } });
  }
  if (records.owner === 'person' && !taken.has('owner')) {
    defs.push({ name: 'owner', type: { kind: 'text' }, description: 'The person the record belongs to.' });
    fields.push({ name: 'owner', source: { from: 'column', column: 'owner' } });
  }
  return { defs, fields };
}

/**
 * The store driver's reads of a record's field (`StoreSql`), which the engine writes its SQL with so the record indexes
 * serve it. Absent ones: the engine's own (what a driver from before them is read with).
 */
export type FieldReads = Pick<StoreSql, 'queryValueText' | 'queryValueJson'>;

/** How the engine is built. */
export interface RecordsEngineOptions {
  readonly dialect: 'sqlite' | 'postgres';
  readonly actor: ActorId;
  readonly relationsOf?: RelationsOf;
  /** The store driver's reads of a field (`HubStore.sql`); none: the engine's own. */
  readonly reads?: FieldReads;
}

/** Build the engine over the stored types one asker sees. */
export function recordsEngine(stored: readonly EngineType[], options: RecordsEngineOptions): RecordsEngine {
  const dialectName = options.dialect;
  const reads = options.reads ?? {};
  const relationsFor = options.relationsOf ?? DECLARED_RELATIONS;
  const seen = stored.map((one) => one.type);
  const names = new Map(stored.map((one) => [one.type.name, queryTypeName(one.type.name)]));
  const registry = createRegistry();
  const backings: Record<string, TypeBacking> = {};
  const types = new Map<string, RecordQueryType>();
  for (const one of stored) {
    const name = queryTypeName(one.type.name);
    const { defs, fields } = fieldsOf(one);
    const identity = fields.find((field) => field.source.from === 'column' && field.source.column === 'id')?.name ?? 'id';
    const fieldBackings: NonNullable<TypeBacking['fields']> = {};
    const refs = new Map<string, string>();
    for (const field of fields) {
      const source = field.source;
      if (source.from === 'column' && source.time === true) {
        fieldBackings[field.name] = { compute: { sql: (alias, ctx) => timeSql(dialectName, alias, source.column, ctx) } };
      } else if (source.from === 'column') {
        // the record's id is read from its key (`_key`, the same text), so a filter, join or lookup by id uses the primary key
        const column = source.column === 'id' ? KEY_COLUMN : source.column;
        if (column !== field.name) { fieldBackings[field.name] = { name: column }; }
      } else {
        fieldBackings[field.name] = { compute: { sql: (alias, ctx) => valueSql(dialectName, reads, alias, source.path, source.kind, ctx) } };
      }
    }
    // declared refs: a single ref to a type the asker sees becomes a relation the model joins by name
    for (const relation of relationsFor(one.type, seen)) {
      if (relation.direction !== 'out' || !relation.visible || relation.many || !isRecordTarget(relation.to)) { continue; }
      const target = names.get(relation.to);
      const at = defs.findIndex((def) => def.name === relation.field);
      const field = fields.find((one2) => one2.name === relation.field);
      if (target === undefined || at < 0 || field?.source.from !== 'value') { continue; }
      const path = field.source.path;
      // the field keeps the id it holds; the relation beside it (`board_record`) is the record it names, joined by name
      const name = relationFieldName(relation.field, defs);
      refs.set(relation.field, name);
      defs.push({ name, type: { kind: 'relation', to: target, count: 1, ...(relation.inverse === undefined ? {} : { inverseRelation: relation.inverse }) }, nullable: true, insertable: false, updatable: false, description: `The ${relation.to} record ${relation.field} names (join over it by this name).` });
      fieldBackings[name] = {
        relation: {
          on: {
            sql: (local, joined, ctx) => refJoinSql(dialectName, valueSql(dialectName, reads, local, path, 'text', ctx), ctx.dialect.field(joined, KEY_COLUMN)),
          },
        },
      };
    }
    const ownOnly = one.ownOnly;
    const def: TypeDef = {
      name,
      label: one.type.display.label,
      description: one.type.description,
      fields: defs,
      identity,
      indexes: [{ exprs: [{ expr: { kind: 'field-ref', source: name, field: identity }, count: 1 }] }],
      count: Math.max(1, one.count),
      bytes: RECORD_BYTES,
      ...(one.type.records.search.text.length > 0 ? { search: true } : {}),
      ...(one.type.records.search.embed ? { semantic: true } : {}),
      insertable: false, updatable: false, deletable: false,
    };
    backings[name] = {
      name: 'records',
      // every occurrence keeps to this type's records, and to the asker's own where reads keep to them
      access: {
        sql: (alias, ctx) => SqlText.concat([
          ctx.dialect.field(alias, 'type'), SqlText.raw(' = '), SqlText.param(one.type.name),
          ...(ownOnly ? [SqlText.raw(' AND '), ctx.dialect.field(alias, 'owner'), SqlText.raw(' = '), SqlText.param(options.actor)] : []),
        ]),
      },
      fields: fieldBackings,
      // text and meaning search run on the hub's own indexes first and are swapped for the ids they found
      // (`DataQueryService.read`); emitted unswapped they match nothing
      search: { sql: () => SqlText.raw('(1 = 0)') },
      semantic: { sql: () => SqlText.raw('0') },
    };
    types.set(name, { name, stored: one, def, fields, hash: createHash('sha256').update(JSON.stringify(defs)).digest('hex').slice(0, 24), refs });
  }
  for (const type of types.values()) { registry.registerType(registry.parseType(type.def)); }
  // Postgres: comparisons with bound values on the indexes' reads, where the driver gives them
  if (dialectName === 'postgres') {
    indexedComparisons(registry, (name, field) => {
      const source = types.get(name)?.fields.find((one) => one.name === field)?.source;
      return source?.from === 'value' ? indexedCompare(reads, source.path, source.kind) : undefined;
    });
  }
  const engine = new QueryEngine(registry, { backings, textCasing: 'exact' });
  const dialect: Dialect = dialectName === 'sqlite' ? new SqliteDialect() : new PostgresDialect();
  return {
    engine, dialect, dialectName, types,
    nameOf: (type) => (types.has(queryTypeName(type)) ? queryTypeName(type) : undefined),
  };
}
