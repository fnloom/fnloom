/**
 * The SQL SQLite writes its own way (`StoreSql`, `driver.ts`): column types, JSON values and array elements, contains,
 * column introspection, null placement in an order, sorting text without regard to case, concatenation, upserts,
 * generated keys, and indexes on values inside JSON.
 *
 * A JSON path is written into the SQL as a constant (`json_extract("decl", '$.inject')`), not bound: SQLite uses an
 * index on an expression only for the same expression, and a bound path is a different one (`json_extract("decl", ?)`
 * never finds the index). A path is plain dotted names (`JSON_PATH`), checked before it is written; any other is bound.
 */
import { type FilterValue } from '@fnloom/core';
import { type ColumnDefinitionBuilder, type RawBuilder, type SqlBool, sql } from 'kysely';
import { z } from 'zod';
import type { StoreSql } from './driver.ts';
import { type ColumnKind, JSON_PATH } from './schema.ts';

/** How each column kind is declared in SQLite. */
export const SQLITE_COLUMN_TYPES = { text: 'text', integer: 'integer', real: 'real', bool: 'integer', json: 'text' } as const satisfies Record<ColumnKind, string>;

const ColumnInfo = z.object({ name: z.string() });

/** A JSON path as SQL: a constant when it is plain dotted names (so an expression index matches), else bound. */
const pathSql = (path: string): RawBuilder<unknown> => (JSON_PATH.test(path) ? sql.lit(path) : sql`${path}`);

/** The SQL SQLite writes its own way. */
export const SQLITE_SQL: StoreSql = {
  columnTypes: SQLITE_COLUMN_TYPES,
  // an extension's table keeps its rows by key: no rowid and no second copy of the key in its own index
  clusterByKey: sql`without rowid`,
  // JSON booleans and bool columns read back as 1 and 0
  cell: (value: FilterValue): string | number => (typeof value === 'boolean' ? (value ? 1 : 0) : value),
  jsonValue: (column, path) => sql`json_extract(${column}, ${pathSql(path)})`,
  // a JSON string reads back as its text already
  jsonText: (column, path) => sql`json_extract(${column}, ${pathSql(path)})`,
  anyElement: (column, path, match): RawBuilder<SqlBool> =>
    sql<SqlBool>`exists (select 1 from json_each(${column}, ${path}) as e where ${match(sql`${sql.ref('e.value')}`)})`,
  containsText: (value, needle) => sql<SqlBool>`instr(lower(cast(${value} as text)), ${needle.toLowerCase()}) > 0`,
  columns: async (db, table) => {
    const result = await sql`select name from pragma_table_info(${table})`.execute(db);
    return new Set(result.rows.map((row) => ColumnInfo.parse(row).name));
  },
  order: (value, direction) => (direction === 'asc' ? sql`${value} asc nulls first` : sql`${value} desc nulls last`),
  // NOCASE folds only text (ASCII letters to lower case, as `lower()`): numbers keep comparing as numbers
  caseless: (value) => sql`${value} collate nocase`,
  concat: (a, b) => sql`(${a} || ${b})`,
  upsert: async (db, { table, key, rows, conflict }) => {
    if (rows.length === 0) return 0n;
    const result = await db
      .insertInto(table)
      .values([...rows])
      .onConflict((oc) => (conflict === 'nothing'
        ? oc.column(key).doNothing()
        : oc.column(key).doUpdateSet((eb) => Object.fromEntries(conflict.update.map((column) => [column, eb.ref(`excluded.${column}`)])))))
      .executeTakeFirst();
    return result.numInsertedOrUpdatedRows ?? 0n;
  },
  // an `integer primary key` left out of an insert gets a fresh rowid
  generatedKey: (column: ColumnDefinitionBuilder) => column.primaryKey(),
  // the same SQL `jsonValue` writes for a plain path, so the planner matches the filters with the index
  jsonIndexValue: (column, path) => {
    if (!JSON_PATH.test(path)) throw new Error(`not a plain JSON path: ${path}`);
    return sql`json_extract(${sql.ref(column)}, ${sql.lit(path)})`;
  },
  // the hub data query's read of a record's field: `jsonIndexValue`'s SQL on the query's alias (the planner matches an
  // expression index whatever the table's alias), which reads numbers, bools and text natively, so both reads are it
  queryValueText: (column, path) => queryValue(column, path),
  queryValueJson: (column, path) => queryValue(column, path),
};

/** `json_extract(<column>, '$.a.b')`, `column` SQL text: the record index's expression on a query's alias. */
function queryValue(column: string, path: readonly string[]): string {
  const at = `$.${path.join('.')}`;
  if (!JSON_PATH.test(at)) throw new Error(`not a plain JSON path: ${at}`);
  return `json_extract(${column}, '${at}')`;
}
