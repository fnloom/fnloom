/**
 * The indexes stored types ask for on their records (`RecordStorage.refs` and `indexes`): every declared ref and every
 * field a type lists gets an expression index on the `records` table, so a ref's check on save, a removal's search for
 * the records that name it, and the lists that filter on such a field find their rows without reading the type's
 * every record. They follow the catalog (made when a type asks, dropped when none asks any more), not the hub's schema,
 * so they are kept apart from `migrate`'s: a meta row of their own (`RECORD_INDEX_META` in `_tables`) remembers which
 * this store made.
 *
 * - **A field holding one value** (a single ref, a listed field): `(type, <value at $.field>) where <value> is not null`,
 *   on exactly the SQL the record queries read the field with (`StoreSql.jsonIndexValue`, its null placement from
 *   `indexColumn`), so the planner matches a filter `type = ? and <value> = ?` with it. The type leads, so one index
 *   serves every type with a field of that name, each read by its own type; it is not partial to one type, since a
 *   query binds the type and a partial index on a bound value is not one a planner always takes. Where the hub data
 *   query reads the field with other SQL (`StoreSql.queryIndexValue`: Postgres' text read), a second index is made the
 *   same way on that, so the data query's filters and joins find their rows too.
 * - **A list of ids** (a `many` ref): only where the driver has an index for a list's values (`StoreSql.listIndex`:
 *   Postgres' GIN over `listHas`'s operand); SQLite has none, and reads the type's rows.
 *
 * A driver without `jsonIndexValue` makes none. Each index is named with a hash of its definition, so a driver that
 * writes it differently gets it remade.
 */
import { createHash } from 'node:crypto';
import { isTextList, type GinTypeDef, type RecordStorage } from '@fnloom/core';
import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import type { Db } from './db.ts';
import type { StoreSql } from './driver.ts';
import { META_TABLE, fitName } from './migrate.ts';
import { RECORD_FIELD } from './records.ts';

/** The meta row (in `_tables`) that lists the record indexes this store made. */
export const RECORD_INDEX_META = 'records#declared';

/** One index stored types want on their records: a top-level field, holding one value or a list of ids. */
export interface RecordIndex {
  readonly field: string;
  readonly list: boolean;
}

/** What syncing the record indexes did. */
export interface RecordIndexChange {
  readonly created: readonly string[];
  readonly dropped: readonly string[];
}

/** A stored type as the wanted indexes are read from it. */
export interface IndexedType {
  readonly def: GinTypeDef;
  readonly records?: Pick<RecordStorage, 'refs' | 'indexes'> | undefined;
}

/** Whether a stored type's field is a list (of ids): a `many` ref, or a list of texts in its definition. */
function listField(type: IndexedType, field: string): boolean {
  if (type.records?.refs?.[field]?.many === true) return true;
  const props = type.def.name === 'obj' && typeof type.def.props === 'object' ? type.def.props : {};
  const prop = Object.hasOwn(props, field) ? props[field]?.type : undefined;
  return prop !== undefined && isTextList(prop);
}

/** The indexes stored types want: each declared ref and listed field once, by field and whether it holds a list, in name order. */
export function recordIndexesOf(types: Iterable<IndexedType>): RecordIndex[] {
  const wanted = new Map<string, RecordIndex>();
  for (const type of types) {
    for (const field of [...Object.keys(type.records?.refs ?? {}), ...(type.records?.indexes ?? [])]) {
      if (!RECORD_FIELD.test(field)) continue;
      const list = listField(type, field);
      wanted.set(`${field}:${String(list)}`, { field, list });
    }
  }
  return [...wanted.values()].sort((a, b) => a.field.localeCompare(b.field) || Number(a.list) - Number(b.list));
}

/** The statements of the indexes wanted, by name (the ones the driver can make). */
function statementsOf(db: Db, dialect: Pick<StoreSql, 'jsonIndexValue' | 'indexColumn' | 'listIndex' | 'queryIndexValue'>, wanted: readonly RecordIndex[]): Map<string, RawBuilder<unknown>> {
  const statements = new Map<string, RawBuilder<unknown>>();
  const jsonValue = dialect.jsonIndexValue;
  if (jsonValue === undefined) return statements;
  const part = (value: RawBuilder<unknown>): RawBuilder<unknown> => dialect.indexColumn?.(value) ?? value;
  const add = (kind: 'list' | 'type' | 'query', field: string, body: string): void => {
    const hash = createHash('sha256').update(body).digest('hex').slice(0, 8);
    const name = fitName(`ixr_records__${kind}__value.${field}_${hash}`);
    statements.set(name, sql`create index if not exists ${sql.id(name)} ${sql.raw(body)}`);
  };
  const oneValue = (value: RawBuilder<unknown>): string => sql`on ${sql.table('records')} (${part(sql.ref('type'))}, ${part(value)}) where ${value} is not null`.compile(db).sql;
  for (const index of wanted) {
    const path = `$.${index.field}`;
    if (index.list) {
      const listIndex = dialect.listIndex?.('value', path);
      if (listIndex === undefined) continue;
      const value = sql`(${listIndex.value})`;
      add('list', index.field, sql`on ${sql.table('records')} using ${sql.raw(listIndex.method)} (${value}) where ${value} is not null`.compile(db).sql);
      continue;
    }
    add('type', index.field, oneValue(sql`(${jsonValue('value', path)})`));
    // the hub data query's own read of the field, where the driver writes it otherwise
    const queryValue = dialect.queryIndexValue?.('value', [index.field]);
    if (queryValue !== undefined) add('query', index.field, oneValue(sql`(${queryValue})`));
  }
  return statements;
}

const MetaIndexes = z.object({ indexes: z.string() });

/**
 * Make the record indexes wanted that this store doesn't have, and drop the ones it made that no type wants any more.
 * Run in a transaction (`HubStore.tx`) or on its own; the statements are idempotent.
 */
export async function syncRecordIndexes(db: Db, dialect: Pick<StoreSql, 'jsonIndexValue' | 'indexColumn' | 'listIndex' | 'queryIndexValue' | 'upsert'>, wanted: readonly RecordIndex[]): Promise<RecordIndexChange> {
  const statements = statementsOf(db, dialect, wanted);
  const row = await db.selectFrom(META_TABLE).select('indexes').where('name', '=', RECORD_INDEX_META).executeTakeFirst();
  const had = new Set(row === undefined ? [] : z.array(z.string()).parse(JSON.parse(MetaIndexes.parse(row).indexes)));
  const dropped = [...had].filter((name) => !statements.has(name));
  for (const name of dropped) await db.schema.dropIndex(name).ifExists().execute();
  const created: string[] = [];
  for (const [name, statement] of statements) {
    if (had.has(name)) continue;
    await statement.execute(db);
    created.push(name);
  }
  if (created.length > 0 || dropped.length > 0 || row === undefined) {
    await dialect.upsert(db, { table: META_TABLE, key: 'name', rows: [{ name: RECORD_INDEX_META, columns: '{}', indexes: JSON.stringify([...statements.keys()]) }], conflict: { update: ['indexes'] } });
  }
  return { created, dropped };
}
