/**
 * Generated fns per type, made on request (`fns_generate` or a Data page button), for every query source: the hub's
 * own records and each system that serves queries (a database).
 *
 * `@aeye/query`'s `tableFns` lists every fn a table's columns, keys and relations make possible, each a checked query
 * with its args and signature; no model is involved, so the same types always give the same fns. It works on table
 * shapes (`TableSpec`), so each source's declared query types are read back as tables here (`specsOf`): a type's
 * scalar fields are columns, its identity the key, and each single relation a foreign key (the hub's refs: the ref
 * field holds the id and the relation beside it, `board_record`, joins; a system's relation field is both). The
 * queries it writes join over a relation by the foreign key's column, so each is renamed to the source's relation
 * (`toSourceQuery`) and checked against the source's own engine before it is offered.
 *
 * - **Which ops.** The ones the hub offers (`GENERATED_FN_KINDS`): reads, counts, stats, buckets, children, counts per
 *   parent, derived values, and create, update (a relation's setter too) and remove; at most `GENERATED_FNS_CAP` per
 *   type, the most useful first.
 * - **Writes.** The hub's records change only through the record save and remove checks (`DataService`), never a
 *   query: a write's query says which args set which fields (`writeOf`), and the hub saves the record with them. A
 *   system source runs a write query itself, after the person approves it.
 * - **Stale.** A generated fn keeps the op it was made from and the type's hash then (`QueryPayload.generated`); when
 *   it runs it is rebuilt from the op over the types as they are (`refresh`), so a change to the type reaches it at
 *   once, and generating it again saves the new version.
 */
import { TableFnError, tableFnQuery, tableFns, tableSchemaHash, type ColumnSpec, type FieldDef, type FieldTypeDef, type ForeignKeySpec, type QueryDef, type TableFn, type TableFnOp, type TableSpec, type TypeDef } from '@aeye/query';
import { GENERATED_FN_KINDS, GENERATED_FNS_CAP, QueryPayload, type TableFnOpValue } from '@fnloom/sdk/query';
import { Json } from '@fnloom/core';
import { z } from 'zod';

/** How many relation hops derived values follow. */
export const GENERATED_DEPTH = 2;

/** One type of a source as its fns are generated from it. */
export interface GeneratingType {
  /** Its name in queries (`tasks.Task`, `orders`). */
  readonly name: string;
  /** Its declared `@aeye/query` type. */
  readonly def: TypeDef;
  /** Fields the source fills itself (a record's id, title, times and owner): never a create or update arg. */
  readonly filled: ReadonlySet<string>;
  /**
   * Its relations that hold one id, by the field holding the id: the relation's name (the hub: `board` →
   * `board_record`; a system's relation field holds its own key: `owner` → `owner`).
   */
  readonly joins: ReadonlyMap<string, string>;
}

/** A source's types as tables, and how each foreign key's column joins in the source. */
export interface SpecSet {
  readonly specs: readonly TableSpec[];
  /** By type: foreign key column → the source's relation. */
  readonly joins: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

/** The ops the hub offers, as `@aeye/query` names them. */
const OFFERED: ReadonlySet<string> = new Set(GENERATED_FN_KINDS);

/** A field's column type, or undefined for a relation (a foreign key's column is typed by its target's key). */
function columnType(type: FieldTypeDef): ColumnSpec['type'] | undefined {
  switch (type.kind) {
    case 'text': return { kind: 'text' };
    case 'number': return type.whole === true ? { kind: 'integer' } : { kind: 'decimal' };
    case 'money': return { kind: 'decimal' };
    case 'bool': return { kind: 'bool' };
    case 'date': return { kind: 'date' };
    case 'timestamp': return { kind: 'timestamp' };
    case 'json': case 'array': return { kind: 'json' };
    case 'relation': return undefined;
  }
}

/** A field's closed set of values, as a column lists them. */
function valuesOf(type: FieldTypeDef): (string | number)[] | undefined {
  const values = 'values' in type && Array.isArray(type.values) ? type.values : undefined;
  if (values === undefined || values.length === 0) { return undefined; }
  return values.flatMap((one: unknown) => {
    const value = typeof one === 'object' && one !== null && 'value' in one ? one.value : one;
    return typeof value === 'string' || typeof value === 'number' ? [value] : [];
  });
}

/** A type's identity, as a list of field names. */
function identityOf(def: TypeDef): string[] {
  if (Array.isArray(def.identity)) { return [...def.identity]; }
  if (typeof def.identity === 'string') { return [def.identity]; }
  return def.fields.some((field) => field.name === 'id') ? ['id'] : [];
}

/** A source's types read back as tables: scalar fields as columns, identity as key, single relations as foreign keys. */
export function specsOf(types: readonly GeneratingType[]): SpecSet {
  const byName = new Map(types.map((type) => [type.name, type]));
  const joins = new Map<string, ReadonlyMap<string, string>>();
  const specs: TableSpec[] = [];
  for (const type of types) {
    const columns: ColumnSpec[] = [];
    const foreignKeys: ForeignKeySpec[] = [];
    const relationOf = new Map([...type.joins].map(([column, relation]) => [relation, column]));
    const typeJoins = new Map<string, string>();
    const field = (name: string): FieldDef | undefined => type.def.fields.find((one) => one.name === name);
    const column = (def: FieldDef, kind: ColumnSpec['type']): ColumnSpec => {
      const values = valuesOf(def.type);
      return {
        name: def.name, type: kind, nullable: def.nullable === true,
        ...(type.filled.has(def.name) || def.insertable === false ? { generated: true } : {}),
        ...(values === undefined ? {} : { values }),
        ...(def.description === undefined ? {} : { comment: def.description }),
      };
    };
    for (const def of type.def.fields) {
      if (def.type.kind !== 'relation') {
        const kind = columnType(def.type);
        if (kind !== undefined) { columns.push(column(def, kind)); }
        continue;
      }
      const relation = def.type;
      const target = byName.get(relation.to);
      const key = target === undefined ? [] : identityOf(target.def);
      const [targetKey] = key;
      // only a relation that holds one id, onto a type of this source with a single key, is a foreign key
      if (relation.count !== 1 || target === undefined || targetKey === undefined || key.length !== 1) { continue; }
      const holder = relationOf.get(def.name);
      // (a system's relation field is its own holder: it holds the key, so it is the column, below)
      if (holder !== undefined && holder !== def.name) {
        // the hub's ref: the field holding the id is a column already
        if (field(holder) === undefined) { continue; }
        foreignKeys.push({ columns: [holder], table: target.name, references: [targetKey] });
        typeJoins.set(holder, def.name);
        continue;
      }
      if (!type.joins.has(def.name)) { continue; }
      // a system's relation field holds the key itself: its column is typed as the target's key
      const keyField = target.def.fields.find((one) => one.name === targetKey);
      const kind = keyField === undefined ? { kind: 'text' as const } : columnType(keyField.type) ?? { kind: 'text' as const };
      columns.push(column(def, kind));
      foreignKeys.push({ columns: [def.name], table: target.name, references: [targetKey] });
      typeJoins.set(def.name, def.name);
    }
    specs.push({ name: type.name, columns, primaryKey: identityOf(type.def), foreignKeys, unique: [] });
    joins.set(type.name, typeJoins);
  }
  return { specs, joins };
}

/** A JSON object node of a query. */
const Node = z.record(z.string(), z.unknown());
const AliasedNode = z.object({ kind: z.literal('aliased'), type: z.string(), as: z.string() });
const RelationNode = z.object({ kind: z.literal('relation'), source: z.string(), field: z.string(), as: z.string() });

/**
 * A generated query in the source's names: each join over a foreign key's column joins over the source's relation
 * instead (the hub's `board` joins as `board_record`). Aliases are followed to the type they read.
 */
export function toSourceQuery(query: QueryDef, set: SpecSet): Json {
  const aliases = new Map<string, string>();
  const targets = new Map(set.specs.map((spec) => [spec.name, new Map(spec.foreignKeys.flatMap((key) => { const [column] = key.columns; return column === undefined ? [] : [[column, key.table] as const]; }))]));
  const collect = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(collect); return; }
    const object = Node.safeParse(node);
    if (!object.success) { return; }
    const aliased = AliasedNode.safeParse(node);
    if (aliased.success) { aliases.set(aliased.data.as, aliased.data.type); }
    const relation = RelationNode.safeParse(node);
    if (relation.success) {
      const from = aliases.get(relation.data.source) ?? relation.data.source;
      const target = targets.get(from)?.get(relation.data.field);
      if (target !== undefined) { aliases.set(relation.data.as, target); }
    }
    Object.values(object.data).forEach(collect);
  };
  // twice, so a relation read before the alias it starts from is placed too
  collect(query);
  collect(query);
  const rename = (node: unknown): unknown => {
    if (Array.isArray(node)) { return node.map(rename); }
    const object = Node.safeParse(node);
    if (!object.success) { return node; }
    const relation = RelationNode.safeParse(node);
    const renamed = Object.fromEntries(Object.entries(object.data).map(([key, value]) => [key, rename(value)]));
    if (!relation.success) { return renamed; }
    const from = aliases.get(relation.data.source) ?? relation.data.source;
    const joined = set.joins.get(from)?.get(relation.data.field);
    return joined === undefined ? renamed : { ...renamed, field: joined };
  };
  return Json.parse(rename(query));
}

/** The generators' options: derived values to a depth, the page sizes list fns take, and how many to list. */
function optionsOf(paging: { readonly page: number; readonly max: number }, cap: number): Parameters<typeof tableFns>[2] {
  return { depth: GENERATED_DEPTH, cap, paging: { page: paging.page, max: paging.max } };
}

/** A type's fns as the hub offers them: the offered ops, the most useful first, capped. */
export interface OfferedFns {
  readonly hash: string;
  readonly fns: readonly TableFn[];
  readonly more: number;
}

/** A type's offered fns (their queries in `@aeye/query`'s table names: see `toSourceQuery`). */
export function offeredFns(type: string, set: SpecSet, paging: { readonly page: number; readonly max: number }): OfferedFns {
  const listed = tableFns(type, set.specs, optionsOf(paging, Number.MAX_SAFE_INTEGER));
  const offered = listed.fns.filter((fn) => OFFERED.has(fn.kind));
  return { hash: listed.hash, fns: offered.slice(0, GENERATED_FNS_CAP), more: Math.max(0, offered.length - GENERATED_FNS_CAP) };
}

/** One fn rebuilt from its op over the types as they are, or why it can't be. */
export function rebuiltFn(op: TableFnOp, set: SpecSet, paging: { readonly page: number; readonly max: number }): TableFn | { problem: string } {
  if (!OFFERED.has(op.kind)) { return { problem: `${op.kind} is not a generated fn the hub offers.` }; }
  try {
    return tableFnQuery(op, set.specs, optionsOf(paging, Number.MAX_SAFE_INTEGER));
  } catch (error) {
    if (error instanceof TableFnError) { return { problem: error.message }; }
    throw error;
  }
}

/** The hash of a type's shape and the types it relates to, as generated fns keep it. */
export function typeHash(type: string, set: SpecSet): string {
  return tableSchemaHash(type, set.specs);
}

/** A stored op as `@aeye/query` takes it (its absent parts left out). */
export function toTableFnOp(op: TableFnOpValue): TableFnOp {
  return {
    kind: op.kind, table: op.table,
    ...(op.column === undefined ? {} : { column: op.column }),
    ...(op.child === undefined ? {} : { child: op.child }),
    ...(op.bucket === undefined ? {} : { bucket: op.bucket }),
    ...(op.derived === undefined ? {} : { derived: op.derived }),
  };
}

/** The payload a generated fn is kept with: its query in the source's names, and what it was generated from. */
export function generatedPayload(source: string, fn: TableFn, set: SpecSet, hash: string, types: Readonly<Record<string, string>>): QueryPayload {
  return QueryPayload.parse({
    source,
    description: fn.about,
    query: toSourceQuery(fn.query, set),
    sorters: [...fn.sorters],
    list: fn.list,
    ...(fn.optional.length === 0 ? {} : { optional: [...fn.optional] }),
    generated: { op: Json.parse(fn.op), hash },
    ...(Object.keys(types).length === 0 ? {} : { types }),
  });
}

/** Whether a generated fn changes data. */
export function writesOf(kind: TableFnOp['kind']): boolean {
  return kind === 'create' || kind === 'update' || kind === 'remove' || kind === 'updateWhere' || kind === 'removeWhere' || kind === 'findOrCreate';
}

/** What a generated write does to one record: add one with these fields, change these fields of one, or remove one. */
export type RecordWrite =
  | { readonly kind: 'create'; readonly fields: ReadonlyMap<string, string> }
  | { readonly kind: 'update'; readonly id: string; readonly fields: ReadonlyMap<string, string> }
  | { readonly kind: 'remove'; readonly id: string };

const ParamNode = z.object({ kind: z.literal('param'), name: z.string() });
const IdWhere = z.array(z.object({ kind: z.literal('comparison'), op: z.literal('='), left: z.object({ kind: z.literal('field-ref'), field: z.string() }), right: ParamNode })).min(1);
const InsertShape = z.object({ kind: z.literal('insert'), rows: z.array(z.record(z.string(), z.unknown())).length(1) });
const UpdateShape = z.object({ kind: z.literal('update'), set: z.record(z.string(), z.unknown()), where: IdWhere });
const DeleteShape = z.object({ kind: z.literal('delete'), where: IdWhere });

/** The first param a value reads (a plain param, or a "keep when empty" case around one). */
function paramIn(node: unknown): string | undefined {
  const param = ParamNode.safeParse(node);
  if (param.success) { return param.data.name; }
  if (Array.isArray(node)) {
    for (const item of node) { const found = paramIn(item); if (found !== undefined) { return found; } }
    return undefined;
  }
  const object = Node.safeParse(node);
  if (!object.success) { return undefined; }
  // a case's else holds the value set; its branches only test it
  if ('else' in object.data) { return paramIn(object.data['else']); }
  for (const value of Object.values(object.data)) { const found = paramIn(value); if (found !== undefined) { return found; } }
  return undefined;
}

/**
 * What a generated write's query does to records, read off its query: an insert's row (field → arg), an update's set
 * (field → arg) of the record whose id is an arg, or a delete of one by id. Undefined for anything else (a write by
 * conditions is not offered on records).
 */
export function writeOf(query: unknown, identity: string): RecordWrite | undefined {
  const fields = (entries: Record<string, unknown>): Map<string, string> => new Map(Object.entries(entries).flatMap(([field, value]) => { const param = paramIn(value); return param === undefined ? [] : [[field, param] as const]; }));
  const byId = (where: z.infer<typeof IdWhere>): string | undefined => (where.length === 1 && where[0]?.left.field === identity ? where[0].right.name : undefined);
  const insert = InsertShape.safeParse(query);
  if (insert.success) { const [row] = insert.data.rows; return row === undefined ? undefined : { kind: 'create', fields: fields(row) }; }
  const update = UpdateShape.safeParse(query);
  if (update.success) { const id = byId(update.data.where); return id === undefined ? undefined : { kind: 'update', id, fields: fields(update.data.set) }; }
  const removal = DeleteShape.safeParse(query);
  if (removal.success) { const id = byId(removal.data.where); return id === undefined ? undefined : { kind: 'remove', id }; }
  return undefined;
}

/** A record value with a field set at its path (`estimate.time` sets `time` inside `estimate`, keeping the rest). */
export function setPath(value: Record<string, Json>, field: string, to: Json): Record<string, Json> {
  const [head, ...rest] = field.split('.');
  if (head === undefined) { return value; }
  if (rest.length === 0) { return { ...value, [head]: to }; }
  const inner = value[head];
  const nested = typeof inner === 'object' && inner !== null && !Array.isArray(inner) ? inner : {};
  return { ...value, [head]: setPath(nested, rest.join('.'), to) };
}
