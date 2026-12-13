/**
 * List queries in SQL: a list's filters (`Filter`, the one filter model of `ListQuery`), its sort (text without regard
 * to case, `sortSql`) and its page, run by the database over one hub table, with each list field read where it lives in the row: a scalar column, a value
 * inside a JSON column (the driver's `StoreSql.jsonValue` with a bound path, so a field never becomes SQL), or an array inside one (a
 * filter matches when any element does, through `json_each`). What an absent value reads as is said per field (an
 * absent origin is `system`, an absent switch is off), so the database compares what the list shows. Free text (`words`)
 * is matched there too: every word appears, any case, in one of the list's text columns. Nothing is loaded to be
 * filtered, matched, sorted or counted.
 */
import { type Filter, type FilterValue, type RowOf, type Sort, type TableName } from '@fnloom/core';
import { type RawBuilder, type SqlBool, sql } from 'kysely';
import { z } from 'zod';
import { RowCodec } from './codec.ts';
import { derivedOf } from './derived.ts';
import { CellSchema, type Scope, type StoredRow } from './db.ts';
import type { StoreSql } from './driver.ts';
import { StoreError } from './errors.ts';
import { KEY_COLUMN, TABLE_DEFS, tableLayout } from './schema.ts';

/** Where one list field is read in a table's row. */
export interface ListColumn {
  /** The column: a scalar one, or a JSON one read at `path`. */
  readonly column: string;
  /** A JSON path inside the column (`$.type`, `$.tags`); the column's own value when absent. */
  readonly path?: string;
  /** The value is an array: a filter matches when any element does. */
  readonly each?: true;
  /** What an absent value reads as. */
  readonly absent?: FilterValue;
  /**
   * A value worked out from the row in SQL instead of read (a run's duration, a model call's tokens): `column` then only
   * names the column it is mostly made from. Compared and sorted as a plain value.
   */
  readonly compute?: (dialect: StoreSql) => RawBuilder<unknown>;
}

/**
 * A condition beside a list's filters, all of which must hold: `any`, an or of groups of filters (each group's filters
 * all hold); `sql`, the database's own condition for what the filter model can't say (who may see a row,
 * `visibility.ts`), written in the store's dialect.
 */
export type ListCondition =
  | { readonly any: ReadonlyArray<readonly Filter[]> }
  | { readonly sql: (dialect: StoreSql) => RawBuilder<SqlBool> };

/** One read of a table as a list: filters, sort and page in SQL. */
export interface ListFind<K extends TableName> {
  readonly table: K;
  /** Each list field the filters and sort may name, by field name. */
  readonly fields: Readonly<Record<string, ListColumn>>;
  readonly filters: readonly Filter[];
  readonly sort: readonly Sort[];
  /** Only the rows with these stored keys. */
  readonly keys?: readonly string[] | undefined;
  /** Free text: each of its words must appear, any case, in one of these columns (a list's text fields). */
  readonly words?: { readonly text: string; readonly columns: readonly ListColumn[] } | undefined;
  readonly offset: number;
  readonly limit: number;
  /** More conditions, all of which must hold (`ListCondition`). */
  readonly conditions?: readonly ListCondition[] | undefined;
  /**
   * Fields not read: their columns are left out of the read (a model call's whole request), each row getting the value
   * given here instead, as `TableQuery.unread`.
   */
  readonly unread?: Readonly<Record<string, unknown>> | undefined;
  /**
   * `false`: don't count every row that matches (`total` is then absent). A read that pages through a list a chunk at a
   * time never shows the total, and counting the whole match again for every chunk is a second scan each time.
   * `{ cap }`: count at most `cap` (the database stops there; `capped` says the match is larger), for a total shown as
   * "10,000+".
   */
  readonly count?: false | { readonly cap: number } | undefined;
}

/**
 * A page of rows and how many match in all (absent when the read said `count: false`; at most the cap, with `capped`,
 * when it gave one and more match).
 */
export interface ListFound<Row> {
  readonly items: Row[];
  readonly total?: number;
  readonly capped?: true;
}

/** The values one field takes over a list's matching rows, with how many rows have each, most first. */
export interface ListValues<K extends TableName> {
  readonly table: K;
  readonly fields: Readonly<Record<string, ListColumn>>;
  /** The field whose values are counted (not an array field: `each`). */
  readonly field: string;
  readonly filters: readonly Filter[];
  readonly conditions?: readonly ListCondition[] | undefined;
  /** Only values that hold this text, any case (a menu's typed prefix; the caller narrows it to word starts). */
  readonly holding?: string | undefined;
  readonly limit: number;
}

/** One value and how many rows have it. */
export interface ListValue {
  readonly value: unknown;
  readonly count: number;
}

/** List queries over the hub's tables. */
export interface ListQueries {
  find<K extends TableName>(query: ListFind<K>): Promise<ListFound<RowOf<K>>>;
  /** A field's values with their counts, grouped and counted by the database (`ListValues`). */
  values<K extends TableName>(query: ListValues<K>): Promise<ListValue[]>;
}

/** A JSON path the queries accept: `$` then dotted plain names (none: the column's own value), so a path stays a path. */
export const LIST_PATH = /^\$(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;

const TRUE = sql<SqlBool>`1 = 1`;
const FALSE = sql<SqlBool>`1 = 0`;

/**
 * A value a filter compares: a plain column (`json` false), or a value read from inside a JSON column (`jsonValue`,
 * or an element of a JSON array), which a database may compare as JSON (`StoreSql.cell`).
 */
export interface FilterAt {
  readonly value: RawBuilder<unknown>;
  readonly json: boolean;
}

/** One filter on a value as SQL: the one translation of the filter model, shared by every SQL list read. */
export function filterSql(dialect: StoreSql, where: FilterAt, filter: Filter): RawBuilder<SqlBool> {
  const at = where.value;
  const sqlCell = (value: FilterValue) => dialect.cell(value, where.json);
  const blank = where.json ? at : sql`cast(${at} as text)`;
  switch (filter.op) {
    case 'is': return sql<SqlBool>`${at} = ${sqlCell(filter.value)}`;
    case 'isNot': return sql<SqlBool>`(${at} is null or ${at} <> ${sqlCell(filter.value)})`;
    case 'gt': return sql<SqlBool>`${at} > ${sqlCell(filter.value)}`;
    case 'gte': return sql<SqlBool>`${at} >= ${sqlCell(filter.value)}`;
    case 'lt': return sql<SqlBool>`${at} < ${sqlCell(filter.value)}`;
    case 'lte': return sql<SqlBool>`${at} <= ${sqlCell(filter.value)}`;
    case 'contains': return dialect.containsText(at, String(filter.value), where.json);
    case 'in': return sql<SqlBool>`${at} in (${sql.join(filter.values.map(sqlCell))})`;
    case 'notIn': return sql<SqlBool>`(${at} is null or ${at} not in (${sql.join(filter.values.map(sqlCell))}))`;
    case 'between': return sql<SqlBool>`${at} between ${sqlCell(filter.from)} and ${sqlCell(filter.to)}`;
    // a single value is a list of one: it has a value when it is that value
    case 'has': return sql<SqlBool>`${at} = ${sqlCell(filter.value)}`;
    case 'hasAny': return sql<SqlBool>`${at} in (${sql.join(filter.values.map(sqlCell))})`;
    case 'hasAll': return sql<SqlBool>`(${sql.join(filter.values.map((value) => sql<SqlBool>`${at} = ${sqlCell(value)}`), sql` and `)})`;
    case 'hasNone': return sql<SqlBool>`(${at} is null or ${at} not in (${sql.join(filter.values.map(sqlCell))}))`;
    // as text, so a number column compares with '' on every database (Postgres refuses '' as a number)
    case 'empty': return sql<SqlBool>`(${at} is null or ${blank} = ${sqlCell('')})`;
    case 'notEmpty': return sql<SqlBool>`(${at} is not null and ${blank} <> ${sqlCell('')})`;
  }
}

/**
 * The `order by` items of one sort key of a list (lists and records). Text sorts without regard to case: by the value
 * folded (`StoreSql.caseless`; without it, `lower()` on a plain text column), then by the value as stored, so values that
 * differ only in case keep one order (upper case first ascending, on SQLite and Postgres' code-point text). `text`:
 * the value may be text (a text column, or a value inside JSON); a number, a flag or a worked-out value orders as it is.
 * Lists page by offset into this order, so the order is all a page needs to stay put.
 */
export function sortSql(dialect: StoreSql, at: FilterAt, text: boolean, direction: 'asc' | 'desc'): Array<RawBuilder<unknown>> {
  if (!text) return [dialect.order(at.value, direction)];
  const folded = dialect.caseless?.(at.value, at.json) ?? (at.json ? undefined : sql`lower(${at.value})`);
  return folded === undefined ? [dialect.order(at.value, direction)] : [dialect.order(folded, direction), dialect.order(at.value, direction)];
}

/** Whether a list field's value may be text: a text column, or a value inside a JSON column (not one worked out). */
function mayBeText(table: TableName, field: ListColumn): boolean {
  if (field.compute !== undefined) return false;
  return field.path !== undefined || tableLayout(table).get(field.column) === 'text';
}

/** A field checked against the table's layout: its column exists, and a path is read only from a JSON column. */
function checked(table: TableName, name: string, field: ListColumn): ListColumn {
  const kind = tableLayout(table).get(field.column);
  if (kind === undefined) throw new StoreError('bad-query', `table ${table} has no column ${field.column} (field ${name})`);
  if (field.path !== undefined && (kind !== 'json' || !LIST_PATH.test(field.path))) throw new StoreError('bad-query', `table ${table}: ${name} can't be read at ${field.path}`);
  if (field.compute === undefined && field.path === undefined && (kind === 'json' || field.each === true)) throw new StoreError('bad-query', `table ${table}: ${name} needs a path into ${field.column}`);
  return field;
}

/** A field's value as SQL: its column, or the value at its path, read as `absent` when it isn't there. */
function valueOf(dialect: StoreSql, field: ListColumn): FilterAt {
  if (field.compute !== undefined) {
    const value = field.compute(dialect);
    return { value: field.absent === undefined ? value : sql`coalesce(${value}, ${dialect.cell(field.absent, false)})`, json: false };
  }
  const json = field.path !== undefined;
  const raw = field.path === undefined ? sql`${sql.ref(field.column)}` : dialect.jsonValue(sql`${sql.ref(field.column)}`, field.path);
  return { value: field.absent === undefined ? raw : sql`coalesce(${raw}, ${dialect.cell(field.absent, json)})`, json };
}

/** One filter on an array field: any element matches, and the negative ops (and `empty`) hold when none does. */
function eachSql(dialect: StoreSql, field: ListColumn, filter: Filter): RawBuilder<SqlBool> {
  return listFilterSql(dialect, sql`${sql.ref(field.column)}`, field.path ?? '$', filter);
}

/**
 * One filter on the JSON array at `path` in `column`, the one translation of a filter on a list's values (a list
 * field of a hub table, a record's list-of-text field): the type's ops hold when any element passes (the negative ones,
 * and `empty`, when none does); the list ops compare whole values, `hasAll` holding when each value is an element. A
 * driver that answers "has any / all of these texts" itself (`StoreSql.listHas`, Postgres' `?|` and `?&`) is asked for
 * text values; any other is written with `anyElement`.
 */
export function listFilterSql(dialect: StoreSql, column: RawBuilder<unknown>, path: string, filter: Filter): RawBuilder<SqlBool> {
  // an element is a value inside the JSON column
  const sqlCell = (value: FilterValue) => dialect.cell(value, true);
  const any = (condition: (value: RawBuilder<unknown>) => RawBuilder<SqlBool>) => dialect.anyElement(column, path, condition);
  const has = (value: FilterValue) => any((element) => sql<SqlBool>`${element} = ${sqlCell(value)}`);
  const texts = (values: readonly FilterValue[]): readonly string[] | undefined => (dialect.listHas !== undefined && values.every((v) => typeof v === 'string') ? values.filter((v) => typeof v === 'string') : undefined);
  switch (filter.op) {
    case 'isNot': return sql<SqlBool>`not ${has(filter.value)}`;
    case 'notIn': return sql<SqlBool>`not ${any((value) => sql<SqlBool>`${value} in (${sql.join(filter.values.map(sqlCell))})`)}`;
    case 'empty': return sql<SqlBool>`not ${any(() => TRUE)}`;
    case 'notEmpty': return any(() => TRUE);
    case 'has': {
      const own = texts([filter.value]);
      return own !== undefined && dialect.listHas !== undefined ? dialect.listHas(column, path, own, 'all') : has(filter.value);
    }
    case 'hasAny': {
      const own = texts(filter.values);
      return own !== undefined && dialect.listHas !== undefined ? dialect.listHas(column, path, own, 'any') : any((value) => sql<SqlBool>`${value} in (${sql.join(filter.values.map(sqlCell))})`);
    }
    case 'hasAll': {
      const own = texts(filter.values);
      return own !== undefined && dialect.listHas !== undefined ? dialect.listHas(column, path, own, 'all') : sql<SqlBool>`(${sql.join(filter.values.map(has), sql` and `)})`;
    }
    case 'hasNone': {
      const own = texts(filter.values);
      return own !== undefined && dialect.listHas !== undefined
        ? sql<SqlBool>`not coalesce(${dialect.listHas(column, path, own, 'any')}, ${FALSE})`
        : sql<SqlBool>`not ${any((value) => sql<SqlBool>`${value} in (${sql.join(filter.values.map(sqlCell))})`)}`;
    }
    case 'is': case 'gt': case 'gte': case 'lt': case 'lte': case 'contains': case 'in': case 'between': return any((value) => filterSql(dialect, { value, json: true }, filter));
  }
}

/** The words of free text, lower-cased, each once. */
export function wordsOf(text: string): string[] {
  return [...new Set(text.toLowerCase().split(/\s+/).filter((word) => word !== ''))];
}

/** Free text as SQL: each word appears in one of the columns (an array column: in one of its elements). */
function wordsSql(dialect: StoreSql, table: TableName, text: string, columns: readonly ListColumn[]): Array<RawBuilder<SqlBool>> {
  const checkedColumns = columns.map((column, i) => checked(table, `words[${i}]`, column));
  return wordsOf(text).map((word) => {
    const contains = { field: '', op: 'contains', value: word } as const;
    const anywhere = checkedColumns.map((column) => (column.each === true ? eachSql(dialect, column, contains) : filterSql(dialect, valueOf(dialect, column), contains)));
    return anywhere.length === 0 ? sql<SqlBool>`1 = 0` : sql<SqlBool>`(${sql.join(anywhere, sql` or `)})`;
  });
}

const Count = z.object({ n: z.union([z.number(), z.bigint()]) });

/** The list queries over Kysely, in a store driver's dialect (`StoreSql`). */
export class SqlListQueries implements ListQueries {
  readonly #scope: Scope;
  readonly #sql: StoreSql;

  constructor(scope: Scope, dialect: StoreSql) {
    this.#scope = scope;
    this.#sql = dialect;
  }

  async find<K extends TableName>(query: ListFind<K>): Promise<ListFound<RowOf<K>>> {
    if (!Number.isInteger(query.limit) || query.limit < 1) throw new StoreError('bad-query', `table ${query.table}: the limit must be a whole number of at least 1, not ${query.limit}`);
    if (query.keys?.length === 0) return { items: [], total: 0 };
    const dialect = this.#sql;
    const field = (name: string): ListColumn => {
      const found = query.fields[name];
      if (found === undefined) throw new StoreError('bad-query', `table ${query.table} has no list field ${name}`);
      return checked(query.table, name, found);
    };
    const where = [
      ...(query.keys === undefined ? [] : [sql<SqlBool>`${sql.ref(KEY_COLUMN)} in (${sql.join([...query.keys])})`]),
      ...filtersSql(dialect, field, query.filters, query.conditions),
      ...(query.words === undefined ? [] : wordsSql(dialect, query.table, query.words.text, query.words.columns)),
    ];
    const condition = where.length === 0 ? TRUE : sql<SqlBool>`${sql.join(where, sql` and `)}`;
    // each sort key (text without regard to case), then the key, so every row has one place
    const order = [
      ...query.sort.flatMap((s) => {
        const sorted = field(s.field);
        return sortSql(dialect, valueOf(dialect, sorted), mayBeText(query.table, sorted), s.dir);
      }),
      sql`${sql.ref(KEY_COLUMN)} asc`,
    ];
    const table = sql.table(query.table);
    const { db } = this.#scope;
    const layout = tableLayout(query.table);
    const unread = query.unread === undefined ? undefined : Object.keys(query.unread);
    // the columns read: all, or all but the unread ones (the key always)
    const columns = unread === undefined ? sql`*` : sql.join([sql.ref(KEY_COLUMN), ...[...layout.keys()].filter((column) => !unread.includes(column)).map((column) => sql.ref(column))]);
    const rows = await sql<StoredRow>`select ${columns} from ${table} where ${condition} order by ${sql.join(order)} limit ${query.limit} offset ${query.offset}`.execute(db);
    const codec = new RowCodec(query.table, TABLE_DEFS[query.table], layout, derivedOf(query.table));
    const items = rows.rows.map((row) => {
      const cells = z.record(z.string(), CellSchema).parse(row);
      return query.unread === undefined ? codec.decode(cells) : codec.decode(cells, query.unread);
    });
    if (query.count === false) return { items };
    if (query.count === undefined) {
      const total = await sql`select count(*) as n from ${table} where ${condition}`.execute(db);
      return { items, total: Number(Count.parse(total.rows[0] ?? { n: 0 }).n) };
    }
    // a capped count: the database stops counting one past the cap
    const cap = query.count.cap;
    if (!Number.isInteger(cap) || cap < 1) throw new StoreError('bad-query', `table ${query.table}: a count's cap must be a whole number of at least 1, not ${cap}`);
    const total = await sql`select count(*) as n from (select 1 as one from ${table} where ${condition} limit ${cap + 1}) as capped`.execute(db);
    const n = Number(Count.parse(total.rows[0] ?? { n: 0 }).n);
    return n > cap ? { items, total: cap, capped: true } : { items, total: n };
  }

  async values<K extends TableName>(query: ListValues<K>): Promise<ListValue[]> {
    if (!Number.isInteger(query.limit) || query.limit < 1) throw new StoreError('bad-query', `table ${query.table}: the limit must be a whole number of at least 1, not ${query.limit}`);
    const dialect = this.#sql;
    const field = (name: string): ListColumn => {
      const found = query.fields[name];
      if (found === undefined) throw new StoreError('bad-query', `table ${query.table} has no list field ${name}`);
      return checked(query.table, name, found);
    };
    const counted = field(query.field);
    if (counted.each === true) throw new StoreError('bad-query', `table ${query.table}: ${query.field} is a list of values; count them another way`);
    const at = valueOf(dialect, counted);
    const where = [
      ...filtersSql(dialect, field, query.filters, query.conditions),
      ...(query.holding === undefined || query.holding === '' ? [] : [dialect.containsText(at.value, query.holding, at.json)]),
    ];
    const condition = where.length === 0 ? TRUE : sql<SqlBool>`${sql.join(where, sql` and `)}`;
    const value = sql.ref('v');
    const result = await sql<{ v: unknown; n: unknown }>`select ${value}, count(*) as n from (select ${at.value} as v from ${sql.table(query.table)} where ${condition}) as matched
      where ${value} is not null group by ${value} order by count(*) desc limit ${query.limit}`.execute(this.#scope.db);
    return result.rows.map((row) => ({ value: row.v, count: Number(Count.parse({ n: row.n }).n) }));
  }
}

/** A list's filters and extra conditions as SQL, each to hold. */
function filtersSql(dialect: StoreSql, field: (name: string) => ListColumn, filters: readonly Filter[], conditions: readonly ListCondition[] | undefined): Array<RawBuilder<SqlBool>> {
  const one = (filter: Filter): RawBuilder<SqlBool> => {
    const at = field(filter.field);
    return at.each === true ? eachSql(dialect, at, filter) : filterSql(dialect, valueOf(dialect, at), filter);
  };
  const extra = (conditions ?? []).map((condition): RawBuilder<SqlBool> => {
    if ('sql' in condition) return sql<SqlBool>`(${condition.sql(dialect)})`;
    const groups = condition.any.map((group) => (group.length === 0 ? TRUE : sql<SqlBool>`(${sql.join(group.map(one), sql` and `)})`));
    return groups.length === 0 ? sql<SqlBool>`1 = 0` : sql<SqlBool>`(${sql.join(groups, sql` or `)})`;
  });
  return [...filters.map(one), ...extra];
}

