/** One hub table on a store driver: rows encoded by the table's codec, queries built from its layout in the driver's SQL. */
import type { Page } from '@fnloom/core';
import type { NumberPatch, ScalarPatch, Table, TableQuery, Totals, TotalsQuery, Where } from './index.ts';
import { sql } from 'kysely';
import { decodeCell, encodeCell } from './codec.ts';
import type { RowCodec } from './codec.ts';
import { CellSchema, type Scope, type StoredRow } from './db.ts';
import type { StoreSql } from './driver.ts';
import { StoreError } from './errors.ts';
import { afterCursor, all, makeCursor, orderBy, orderColumns, whereCondition } from './query.ts';
import { KEY_COLUMN } from './schema.ts';

/** The most cells one `putAll` statement binds (well inside SQLite's and SQL Server's bound-parameter limits). */
const PUT_CELLS = 900;

/** A table in a scope (the store, or a transaction). */
export class DriverTable<Row, Key> implements Table<Row, Key> {
  readonly #scope: Scope;
  readonly #codec: RowCodec<Row, Key>;
  readonly #sql: StoreSql;

  constructor(scope: Scope, codec: RowCodec<Row, Key>, dialect: StoreSql) {
    this.#scope = scope;
    this.#codec = codec;
    this.#sql = dialect;
  }

  private get name(): string {
    return this.#codec.table;
  }

  async get(key: Key): Promise<Row | undefined> {
    const cells = await this.#read(this.#scope, this.#codec.storedKey(key));
    return cells === undefined ? undefined : this.#codec.decode(cells);
  }

  async find(query: TableQuery<Row>): Promise<Page<Row>> {
    if (!Number.isInteger(query.limit) || query.limit < 1) throw new StoreError('bad-query', `table ${this.name}: the limit must be a whole number of at least 1, not ${query.limit}`);
    const { limit } = query;
    const columns = orderColumns(this.name, this.#codec.layout, query.order);
    const condition = all([whereCondition(this.name, this.#codec.layout, query.where, this.#sql), afterCursor(this.name, columns, query.cursor)]);
    const unread = query.unread === undefined ? undefined : Object.keys(query.unread);
    const select = this.#scope.db.selectFrom(this.name);
    const read = unread === undefined ? select.selectAll() : select.select([KEY_COLUMN, ...[...this.#codec.layout.keys()].filter((column) => !unread.includes(column))]);
    const rows = await read.where(condition).orderBy(orderBy(columns, this.#sql)).limit(limit + 1).execute();
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const items = page.map((cells) => (query.unread === undefined ? this.#codec.decode(cells) : this.#codec.decode(cells, query.unread)));
    return rows.length > limit && last !== undefined ? { items, cursor: makeCursor(this.name, columns, last) } : { items };
  }

  async count(where?: Where<Row>): Promise<number> {
    const row = await this.#scope.db
      .selectFrom(this.name)
      .select((eb) => eb.fn.countAll().as('n'))
      .where(whereCondition(this.name, this.#codec.layout, where, this.#sql))
      .executeTakeFirstOrThrow();
    return Number(row['n']);
  }

  async totals(query: TotalsQuery<Row>): Promise<Totals[]> {
    const layout = this.#codec.layout;
    for (const column of [...query.sum, ...(query.by === undefined ? [] : [query.by])]) {
      const kind = layout.get(column);
      if (kind === undefined || kind === 'json') throw new StoreError('bad-query', `table ${this.name}: ${column} is not a scalar column`);
    }
    const sums = query.sum.map((column, i) => sql`coalesce(sum(${sql.ref(column)}), 0) as ${sql.ref(`s${i}`)}`);
    const by = query.by;
    const condition = whereCondition(this.name, layout, query.where, this.#sql);
    const result = await sql<Record<string, unknown>>`select count(*) as ${sql.ref('n')}${sums.length === 0 ? sql`` : sql`, ${sql.join(sums)}`}${by === undefined ? sql`` : sql`, ${sql.ref(by)} as ${sql.ref('g')}`} from ${sql.table(this.name)} where ${condition}${by === undefined ? sql`` : sql` group by ${sql.ref(by)}`}`.execute(this.#scope.db);
    const kind = by === undefined ? undefined : layout.get(by);
    return result.rows.map((row) => {
      const sums: Record<string, number> = {};
      query.sum.forEach((column, i) => { sums[column] = Number(row[`s${i}`] ?? 0); });
      const count = Number(row['n']);
      if (by === undefined || kind === undefined) return { count, sums };
      const group = decodeCell(kind, CellSchema.parse(row['g'] ?? null));
      return { group: typeof group === 'string' || typeof group === 'number' || typeof group === 'boolean' ? group : undefined, count, sums };
    });
  }

  async insert(row: Row): Promise<Row> {
    const encoded = this.#codec.encode(row);
    const written = await this.#sql.upsert(this.#scope.db, { table: this.name, key: KEY_COLUMN, rows: [encoded.cells], conflict: 'nothing' });
    if (written === 0n) throw new StoreError('exists', `table ${this.name} already has ${encoded.key}`);
    return encoded.row;
  }

  async put(row: Row): Promise<Row> {
    const encoded = this.#codec.encode(row);
    const update = Object.keys(encoded.cells).filter((column) => column !== KEY_COLUMN);
    await this.#sql.upsert(this.#scope.db, { table: this.name, key: KEY_COLUMN, rows: [encoded.cells], conflict: { update } });
    return encoded.row;
  }

  async putAll(rows: readonly Row[]): Promise<void> {
    if (rows.length === 0) return;
    const encoded = rows.map((row) => this.#codec.encode(row).cells);
    const columns = [...this.#codec.layout.keys()];
    // a few hundred cells a statement keeps well inside SQLite's bound-parameter limit
    const size = Math.max(1, Math.floor(PUT_CELLS / (columns.length + 1)));
    await this.#scope.atomic(async (scope) => {
      for (let at = 0; at < encoded.length; at += size) {
        await this.#sql.upsert(scope.db, { table: this.name, key: KEY_COLUMN, rows: encoded.slice(at, at + size), conflict: { update: columns } });
      }
    });
  }

  async update(input: Key, patch: Partial<Row>): Promise<Row> {
    const key = this.#codec.storedKey(input);
    return this.#scope.atomic(async (scope) => {
      const cells = await this.#read(scope, key);
      if (cells === undefined) throw new StoreError('missing', `table ${this.name} has no ${key}`);
      const encoded = this.#codec.encode(Object.assign({}, this.#codec.decode(cells), patch));
      if (encoded.key !== key) throw new StoreError('key-change', `table ${this.name}: the patch changes the key ${key} to ${encoded.key}`);
      const { [KEY_COLUMN]: _key, ...fields } = encoded.cells;
      await scope.db.updateTable(this.name).set(fields).where(KEY_COLUMN, '=', key).execute();
      return encoded.row;
    });
  }

  async remove(key: Key): Promise<boolean> {
    const result = await this.#scope.db.deleteFrom(this.name).where(KEY_COLUMN, '=', this.#codec.storedKey(key)).executeTakeFirst();
    return result.numDeletedRows > 0n;
  }

  async removeWhere(where: Where<Row>, options: { readonly limit?: number } = {}): Promise<number> {
    const condition = whereCondition(this.name, this.#codec.layout, where, this.#sql, true);
    const { limit } = options;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new StoreError('bad-query', `table ${this.name}: the limit must be a whole number of at least 1, not ${limit}`);
    const key = sql.ref(KEY_COLUMN);
    const table = sql.table(this.name);
    // a bounded step takes the first rows by key: a sub-select, since not every database takes `delete … limit`
    const statement = limit === undefined
      ? sql`delete from ${table} where ${condition}`
      : sql`delete from ${table} where ${key} in (select ${key} from ${table} where ${condition} order by ${key} limit ${limit})`;
    const result = await statement.execute(this.#scope.db);
    return Number(result.numAffectedRows ?? 0n);
  }

  async updateWhere(where: Where<Row>, set: ScalarPatch<Row>): Promise<number> {
    const layout = this.#codec.layout;
    const entries = Object.entries(set);
    if (entries.length === 0) return 0;
    const assignments = entries.map(([column, value]) => {
      const kind = layout.get(column);
      if (kind === undefined || kind === 'json' || column === KEY_COLUMN) throw new StoreError('bad-query', `table ${this.name}: ${column} is not a scalar column`);
      // clearing is for optional fields only (the type says which): a required one would no longer read
      if (value === undefined) return sql`${sql.ref(column)} = null`;
      return sql`${sql.ref(column)} = ${encodeCell(kind, value, `${this.name}.${column}`, 'bad-query')}`;
    });
    const result = await sql`update ${sql.table(this.name)} set ${sql.join(assignments)} where ${whereCondition(this.name, layout, where, this.#sql, true)}`.execute(this.#scope.db);
    return Number(result.numAffectedRows ?? 0n);
  }

  async incrementWhere(where: Where<Row>, by: NumberPatch<Row>): Promise<number> {
    const layout = this.#codec.layout;
    const entries = Object.entries(by).filter((entry): entry is [string, number] => entry[1] !== undefined);
    if (entries.length === 0) return 0;
    const assignments = entries.map(([column, amount]) => {
      const kind = layout.get(column);
      if ((kind !== 'integer' && kind !== 'real') || column === KEY_COLUMN) throw new StoreError('bad-query', `table ${this.name}: ${column} is not a number column`);
      if (!Number.isFinite(amount) || (kind === 'integer' && !Number.isInteger(amount))) throw new StoreError('bad-query', `table ${this.name}: ${String(amount)} can't be added to ${column}`);
      // in the database, so two writers adding at once both count (an absent value is 0)
      return sql`${sql.ref(column)} = coalesce(${sql.ref(column)}, 0) + ${amount}`;
    });
    const result = await sql`update ${sql.table(this.name)} set ${sql.join(assignments)} where ${whereCondition(this.name, layout, where, this.#sql, true)}`.execute(this.#scope.db);
    return Number(result.numAffectedRows ?? 0n);
  }

  async #read(scope: Scope, key: string): Promise<StoredRow | undefined> {
    return scope.db.selectFrom(this.name).selectAll().where(KEY_COLUMN, '=', key).executeTakeFirst();
  }
}
