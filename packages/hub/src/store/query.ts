/**
 * Filters, orders and cursors as SQL. Filters and orders are checked against the table's layout at runtime too (the
 * types already refuse non-scalar fields), and every value is encoded the way its column stores it.
 *
 * Paging is by keyset: a cursor holds the order values and key of the last row of a page, and the next page starts
 * strictly after it, so rows inserted while paging never shift a page. Absent values sort first ascending and last
 * descending (`NULLS FIRST` / `NULLS LAST`, the same on SQLite and Postgres).
 */
import { type RawBuilder, type SqlBool, sql } from 'kysely';
import { z } from 'zod';
import { encodeCell } from './codec.ts';
import type { StoredRow } from './db.ts';
import type { StoreSql } from './driver.ts';
import { StoreError } from './errors.ts';
import { type ColumnKind, KEY_COLUMN, type Layout, isScalarKind, isTableName, tableLayout } from './schema.ts';

/** The dialect SQL table queries use. */
type QuerySql = Pick<StoreSql, 'concat' | 'order'>;

/** A condition. */
export type Condition = RawBuilder<SqlBool>;

const TRUE: Condition = sql<SqlBool>`1 = 1`;
const FALSE: Condition = sql<SqlBool>`1 = 0`;

/** The operator forms of a column filter; anything that isn't an object is an equality. */
const Operator = z.union([
  z.strictObject({ in: z.array(z.unknown()) }),
  z.strictObject({ gt: z.unknown() }),
  z.strictObject({ gte: z.unknown() }),
  z.strictObject({ lt: z.unknown() }),
  z.strictObject({ lte: z.unknown() }),
  z.strictObject({ exists: z.boolean() }),
  z.strictObject({ differsFrom: z.string(), prefix: z.string().optional() }),
  z.strictObject({ inSelect: z.strictObject({ from: z.string(), select: z.string(), where: z.record(z.string(), z.unknown()).optional() }) }),
  z.strictObject({ notInSelect: z.strictObject({ from: z.string(), select: z.string(), where: z.record(z.string(), z.unknown()).optional() }) }),
]);

/** The key of a where's or (`Where.$or`); no column is named so. */
const OR = '$or';

/** Both ends of a range at once. */
const Range = z.strictObject({ gt: z.unknown().optional(), gte: z.unknown().optional(), lt: z.unknown().optional(), lte: z.unknown().optional() });

/** A filter object seen as plain fields. */
const FilterFields = z.record(z.string(), z.unknown());

/** One column of an order. */
export interface OrderColumn {
  readonly column: string;
  readonly direction: 'asc' | 'desc';
}

const ref = (column: string) => sql.ref(column);

/** Joins conditions with `and` (true when there are none). */
export function all(conditions: readonly Condition[]): Condition {
  return conditions.length === 0 ? TRUE : sql<SqlBool>`(${sql.join(conditions, sql` and `)})`;
}

function any(conditions: readonly Condition[]): Condition {
  return conditions.length === 0 ? FALSE : sql<SqlBool>`(${sql.join(conditions, sql` or `)})`;
}

function scalarKind(table: string, layout: Layout, column: string): ColumnKind {
  const kind = column === KEY_COLUMN ? 'text' : layout.get(column);
  if (kind === undefined) throw new StoreError('bad-query', `table ${table} has no column ${column}`);
  if (!isScalarKind(kind)) throw new StoreError('bad-query', `table ${table}: ${column} is stored as JSON and can't be filtered or ordered`);
  return kind;
}

/**
 * A column that differs from another column of the row (`ColumnCompare`), null-safe (`is distinct from`, on SQLite and
 * Postgres alike); with a prefix, a constant text is put before the other column's value (the driver's `concat`), so
 * both must be text.
 */
function differs(dialect: QuerySql, table: string, layout: Layout, column: string, kind: ColumnKind, other: string, prefix: string | undefined): Condition {
  const otherKind = scalarKind(table, layout, other);
  if (prefix === undefined) {
    if (otherKind !== kind) throw new StoreError('bad-query', `table ${table}: ${column} and ${other} are stored differently and can't be compared`);
    return sql<SqlBool>`${ref(column)} is distinct from ${ref(other)}`;
  }
  if (kind !== 'text' || otherKind !== 'text') throw new StoreError('bad-query', `table ${table}: a prefix compares text columns only, not ${column} with ${other}`);
  return sql<SqlBool>`${ref(column)} is distinct from ${dialect.concat(sql`${prefix}`, sql`${ref(other)}`)}`;
}

/**
 * `column in (select …)`: a semi-join on another table's column, its where checked against that table's layout. Inside
 * the sub-select a bare column names the inner table's (SQL resolves the innermost table first).
 */
function subSelect(dialect: QuerySql, table: string, column: string, kind: ColumnKind, sub: { from: string; select: string; where?: Record<string, unknown> | undefined }, strict: boolean, not = false): Condition {
  if (!isTableName(sub.from)) throw new StoreError('bad-query', `table ${table}: ${column} selects from ${sub.from}, which is not a table`);
  const inner = tableLayout(sub.from);
  const selected = scalarKind(sub.from, inner, sub.select);
  if (selected !== kind) throw new StoreError('bad-query', `table ${table}: ${column} and ${sub.from}.${sub.select} are stored differently and can't be compared`);
  const rows = sql`select ${ref(sub.select)} from ${sql.table(sub.from)} where ${whereCondition(sub.from, inner, sub.where, dialect, strict)}`;
  // an anti-join keeps to rows that have a value (`not in` is never true of an absent one, in any database)
  return not ? sql<SqlBool>`(${ref(column)} is not null and ${ref(column)} not in (${rows}))` : sql<SqlBool>`${ref(column)} in (${rows})`;
}

/**
 * The condition of a `Where`: every given column must match. A column given as `undefined` is left out, as if not
 * given; with `strict` (a bulk removal or update, where a left-out filter would reach every row) it is refused.
 */
export function whereCondition(table: string, layout: Layout, where: unknown, dialect: QuerySql, strict = false): Condition {
  if (where === undefined) return TRUE;
  const conditions: Condition[] = [];
  for (const [column, filter] of Object.entries(FilterFields.parse(where))) {
    if (filter === undefined) {
      if (strict) throw new StoreError('bad-query', `table ${table}: ${column} is undefined in a where that changes rows; leave it out or give it a value`);
      continue;
    }
    if (column === OR) {
      const options = z.array(FilterFields).safeParse(filter);
      if (!options.success) throw new StoreError('bad-query', `table ${table}: ${OR} takes a list of filters`);
      conditions.push(any(options.data.map((option) => whereCondition(table, layout, option, dialect, strict))));
      continue;
    }
    const kind = scalarKind(table, layout, column);
    const value = (v: unknown) => encodeCell(kind, v, `${table}.${column}`, 'bad-query');
    if (typeof filter !== 'object' || filter === null) {
      conditions.push(sql<SqlBool>`${ref(column)} = ${value(filter)}`);
      continue;
    }
    const range = Range.safeParse(filter);
    if (range.success && Object.keys(range.data).length > 1) {
      const r = range.data;
      if (r.gt !== undefined) conditions.push(sql<SqlBool>`${ref(column)} > ${value(r.gt)}`);
      if (r.gte !== undefined) conditions.push(sql<SqlBool>`${ref(column)} >= ${value(r.gte)}`);
      if (r.lt !== undefined) conditions.push(sql<SqlBool>`${ref(column)} < ${value(r.lt)}`);
      if (r.lte !== undefined) conditions.push(sql<SqlBool>`${ref(column)} <= ${value(r.lte)}`);
      continue;
    }
    const op = Operator.safeParse(filter);
    if (!op.success) throw new StoreError('bad-query', `table ${table}: ${JSON.stringify(filter)} is not a filter on ${column}`);
    const f = op.data;
    if ('in' in f) conditions.push(f.in.length === 0 ? FALSE : sql<SqlBool>`${ref(column)} in (${sql.join(f.in.map(value))})`);
    else if ('gt' in f) conditions.push(sql<SqlBool>`${ref(column)} > ${value(f.gt)}`);
    else if ('gte' in f) conditions.push(sql<SqlBool>`${ref(column)} >= ${value(f.gte)}`);
    else if ('lt' in f) conditions.push(sql<SqlBool>`${ref(column)} < ${value(f.lt)}`);
    else if ('lte' in f) conditions.push(sql<SqlBool>`${ref(column)} <= ${value(f.lte)}`);
    else if ('differsFrom' in f) conditions.push(differs(dialect, table, layout, column, kind, f.differsFrom, f.prefix));
    else if ('inSelect' in f) conditions.push(subSelect(dialect, table, column, kind, f.inSelect, strict));
    else if ('notInSelect' in f) conditions.push(subSelect(dialect, table, column, kind, f.notInSelect, strict, true));
    else conditions.push(f.exists ? sql<SqlBool>`${ref(column)} is not null` : sql<SqlBool>`${ref(column)} is null`);
  }
  return all(conditions);
}

/** The full order of a query: the given columns, then the key, so every row has one place. */
export function orderColumns(table: string, layout: Layout, order: ReadonlyArray<readonly [string, 'asc' | 'desc']> | undefined): OrderColumn[] {
  const columns = (order ?? []).map(([column, direction]) => {
    scalarKind(table, layout, column);
    return { column, direction };
  });
  return [...columns, { column: KEY_COLUMN, direction: 'asc' }];
}

/** The `order by` items, with the driver's null placement (absent first ascending, last descending). */
export function orderBy(columns: readonly OrderColumn[], dialect: QuerySql): RawBuilder<unknown> {
  return sql.join(columns.map(({ column, direction }) => dialect.order(sql`${ref(column)}`, direction)));
}

/** A cursor: the order it was made for, and the last row's values in that order. */
const CursorValue = z.union([z.string(), z.number(), z.null()]);
const CursorBody = z.object({ order: z.string(), values: z.array(CursorValue) });
type CursorBody = z.infer<typeof CursorBody>;

const orderSignature = (table: string, columns: readonly OrderColumn[]): string =>
  [table, ...columns.map((c) => `${c.column}:${c.direction}`)].join(',');

/** The cursor that continues after `row`. */
export function makeCursor(table: string, columns: readonly OrderColumn[], row: StoredRow): string {
  const values = columns.map(({ column }) => CursorValue.parse(row[column] ?? null));
  const body: CursorBody = { order: orderSignature(table, columns), values };
  return Buffer.from(JSON.stringify(body)).toString('base64url');
}

/** The condition "strictly after the cursor's row", in the query's order. */
export function afterCursor(table: string, columns: readonly OrderColumn[], cursor: string | undefined): Condition {
  if (cursor === undefined) return TRUE;
  const body = readCursor(cursor);
  if (body.order !== orderSignature(table, columns) || body.values.length !== columns.length) {
    throw new StoreError('bad-cursor', `the cursor was made for another query (${body.order})`);
  }
  // after = gt₁ or (eq₁ and (gt₂ or (eq₂ and … gtₙ)))
  let condition = FALSE;
  for (let i = columns.length - 1; i >= 0; i--) {
    const column = columns[i];
    const value = body.values[i];
    if (column === undefined || value === undefined) continue;
    const { greater, equal } = compare(column, value);
    condition = i === columns.length - 1 ? greater : any([greater, all([equal, condition])]);
  }
  return condition;
}

function readCursor(cursor: string): CursorBody {
  try {
    return CursorBody.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
  } catch (error) {
    throw new StoreError('bad-cursor', 'the cursor is not one this store issued', { cause: error });
  }
}

/** "Comes after `value`" and "equals `value`" for one order column, with nulls first ascending and last descending. */
function compare({ column, direction }: OrderColumn, value: string | number | null): { greater: Condition; equal: Condition } {
  const c = ref(column);
  if (value === null) {
    return { greater: direction === 'asc' ? sql<SqlBool>`${c} is not null` : FALSE, equal: sql<SqlBool>`${c} is null` };
  }
  return {
    greater: direction === 'asc' ? sql<SqlBool>`${c} > ${value}` : sql<SqlBool>`(${c} < ${value} or ${c} is null)`,
    equal: sql<SqlBool>`${c} = ${value}`,
  };
}
