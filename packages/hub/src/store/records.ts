/**
 * Queries on the data system's records (build 8, `core/data.ts`): filters and sorts on the top-level fields of a
 * record's value (filters on a list-of-text field test its elements: `has`, `hasAny`, `hasAll`, `hasNone`), pushed into SQL with the driver's JSON value (`StoreSql.jsonValue`, SQLite's `json_extract`), counted up to a cap and paged by offset. The value is JSON text in the
 * `records` table's `value` column; each field is read with a bound JSON path, so a field name never becomes SQL.
 * The data service checks field names against the stored type before it asks; this only reads.
 */
import { type DataRecord, type Filter, type QualifiedName, type ActorId, type RecordId, type Sort, type Timestamp } from '@fnloom/core';
import { type RawBuilder, type SqlBool, sql } from 'kysely';
import { z } from 'zod';
import { RowCodec } from './codec.ts';
import { CellSchema, type Scope, type StoredRow } from './db.ts';
import type { StoreSql } from './driver.ts';
import { StoreError } from './errors.ts';
import { type FilterAt, filterSql, listFilterSql, sortSql } from './lists.ts';
import { KEY_COLUMN, TABLE_DEFS, tableLayout } from './schema.ts';

/** One read of a stored type's records. */
export interface RecordFind {
  readonly type: QualifiedName;
  /** Only this person's (a person-owned type's records, for anyone but an admin). */
  readonly owner?: ActorId | undefined;
  /** Only these records (the ones a text or semantic search found). */
  readonly ids?: readonly RecordId[] | undefined;
  readonly filters: readonly Filter[];
  /**
   * The filtered fields that hold a list of values (a `text[]` field): a filter on one tests the list's elements
   * (`listFilterSql`), never the list as one value.
   */
  readonly lists?: readonly string[] | undefined;
  readonly sort: readonly Sort[];
  readonly offset: number;
  readonly limit: number;
  /**
   * The most matches the total counts: the database stops one past it (`RecordFound.capped`), never counting every
   * record of a big type. Absent: the end of this page (`offset + limit`), enough to tell whether more follow.
   */
  readonly countCap?: number | undefined;
}

/** A page of records and how many match, counted up to the cap. */
export interface RecordFound {
  readonly items: DataRecord[];
  /** How many match; when `capped`, the cap (more match). */
  readonly total: number;
  /** More than `total` match: the count stopped at its cap. */
  readonly capped?: true;
}

/** How many records each type has (that one person sees), and when one last changed. */
export interface RecordCount {
  readonly count: number;
  readonly updatedAt: Timestamp | undefined;
}

/** The queries on records. */
export interface RecordQueries {
  find(query: RecordFind): Promise<RecordFound>;
  counts(types: readonly QualifiedName[], owner?: ActorId): Promise<ReadonlyMap<QualifiedName, RecordCount>>;
}

/** A top-level field name the queries accept: letters, digits and `_`, so the JSON path stays plain. */
export const RECORD_FIELD = /^[A-Za-z_][A-Za-z0-9_]*$/;

const TRUE = sql<SqlBool>`1 = 1`;
const FALSE = sql<SqlBool>`1 = 0`;

/** A field of the value, read with a bound path. */
function field(dialect: StoreSql, name: string): FilterAt {
  if (!RECORD_FIELD.test(name)) throw new StoreError('bad-query', `records: "${name}" is not a field name`);
  return { value: dialect.jsonValue(sql`${sql.ref('value')}`, `$.${name}`), json: true };
}

/** One filter on a field of the value: on its elements when the field holds a list, else on the value itself. */
function fieldFilter(dialect: StoreSql, filter: Filter, lists: ReadonlySet<string>): RawBuilder<SqlBool> {
  if (!lists.has(filter.field)) return filterSql(dialect, field(dialect, filter.field), filter);
  if (!RECORD_FIELD.test(filter.field)) throw new StoreError('bad-query', `records: "${filter.field}" is not a field name`);
  // qualified: inside the elements' subquery a bare `value` is the element's own (`json_each`'s value column)
  return listFilterSql(dialect, sql`${sql.ref('records.value')}`, `$.${filter.field}`, filter);
}

/** The `where` of a read. */
function whereOf(dialect: StoreSql, query: Pick<RecordFind, 'type' | 'owner' | 'ids' | 'filters' | 'lists'>): RawBuilder<SqlBool> {
  const lists = new Set(query.lists ?? []);
  if (query.ids?.length === 0) return FALSE;
  const parts = [
    sql<SqlBool>`${sql.ref('type')} = ${query.type}`,
    ...(query.owner === undefined ? [] : [sql<SqlBool>`${sql.ref('owner')} = ${query.owner}`]),
    // by key: a record's key is its id, and the primary key finds it
    ...(query.ids === undefined ? [] : [sql<SqlBool>`${sql.ref(KEY_COLUMN)} in (${sql.join([...query.ids])})`]),
    // each filter: the shared translation (`lists.ts`) on the field's value, or on its elements for a list
    ...query.filters.map((filter) => fieldFilter(dialect, filter, lists)),
  ];
  return parts.length === 0 ? TRUE : sql<SqlBool>`${sql.join(parts, sql` and `)}`;
}

const Count = z.object({ n: z.union([z.number(), z.bigint()]) });
const TypeCount = z.object({ type: z.string(), n: z.union([z.number(), z.bigint()]), at: z.union([z.number(), z.null()]) });

/** The record queries over Kysely, in a store driver's dialect (`StoreSql`). */
export class SqlRecordQueries implements RecordQueries {
  readonly #scope: Scope;
  readonly #sql: StoreSql;
  readonly #codec = new RowCodec('records', TABLE_DEFS.records, tableLayout('records'));

  constructor(scope: Scope, dialect: StoreSql) {
    this.#scope = scope;
    this.#sql = dialect;
  }

  async find(query: RecordFind): Promise<RecordFound> {
    const dialect = this.#sql;
    const where = whereOf(dialect, query);
    // each sort key (text without regard to case), then the newest change, then the id, so every row has one place
    const order = [
      ...query.sort.flatMap((s) => sortSql(dialect, field(dialect, s.field), true, s.dir)),
      sql`${sql.ref('updatedAt')} desc`, sql`${sql.ref('id')} asc`,
    ];
    const { db } = this.#scope;
    const rows = await sql<StoredRow>`select * from ${sql.table('records')} where ${where} order by ${sql.join(order)} limit ${query.limit} offset ${query.offset}`.execute(db);
    const items = rows.rows.map((row) => this.#codec.decode(z.record(z.string(), CellSchema).parse(row)));
    // a capped count (as the lists count): the database stops one past the cap
    const cap = query.countCap ?? query.offset + query.limit;
    if (!Number.isInteger(cap) || cap < 1) throw new StoreError('bad-query', `records: a count's cap must be a whole number of at least 1, not ${cap}`);
    const total = await sql`select count(*) as n from (select 1 as one from ${sql.table('records')} where ${where} limit ${cap + 1}) as capped`.execute(db);
    const n = Number(Count.parse(total.rows[0] ?? { n: 0 }).n);
    return n > cap ? { items, total: cap, capped: true } : { items, total: n };
  }

  async counts(types: readonly QualifiedName[], owner?: ActorId): Promise<ReadonlyMap<QualifiedName, RecordCount>> {
    const out = new Map<QualifiedName, RecordCount>();
    if (types.length === 0) return out;
    const byOwner = owner === undefined ? sql`` : sql`and ${sql.ref('owner')} = ${owner}`;
    const result = await sql`
      select type, count(*) as n, max(${sql.ref('updatedAt')}) as at from ${sql.table('records')}
      where type in (${sql.join([...types])}) ${byOwner} group by type`.execute(this.#scope.db);
    const names = new Map<string, QualifiedName>(types.map((type) => [type, type]));
    for (const row of result.rows) {
      const parsed = TypeCount.parse(row);
      const type = names.get(parsed.type);
      if (type !== undefined) out.set(type, { count: Number(parsed.n), updatedAt: parsed.at ?? undefined });
    }
    return out;
  }
}
