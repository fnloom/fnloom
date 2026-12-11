/**
 * Vectors on sqlite-vec: one `vec0` table per embedder, with its dimensions fixed when it is made and cosine
 * distance. Each row is keyed by kind + key and keeps the kind and the key as metadata columns, so a nearest search
 * filters by kind, and by a key prefix, inside the KNN. Tables made when the key was an auxiliary column are relaid
 * once, their vectors copied. A meta table remembers each embedder's table and
 * dimensions; when an embedder's dimensions change its vectors can't be compared any more, so its table is rebuilt
 * empty (the indexer re-embeds). Tables made before are remembered when the store opens again. An embedder with no
 * table yet has no vectors: searching it finds nothing and removing from it removes nothing; only storing needs a size.
 */
import { sha256Hex } from '../link/keys.ts';
import { IndexedKind, type QualifiedName, compositeKey } from '@fnloom/core';
import type { Logger } from '@ayepi/log';
import { type RawBuilder, sql } from 'kysely';
import { z } from 'zod';
import { VectorMeta, createAuxTable } from './auxTables.ts';
import type { Scope } from './db.ts';
import { SQLITE_SQL } from './sqlite-sql.ts';
import { StoreError } from './errors.ts';
import { WITHIN_CHUNK, type IndexWhere, type VectorIndex } from './index.ts';
import { during } from '../metrics/loop.ts';
import { pacedAtomic } from './paced.ts';
import type { VectorReader } from './vector-thread.ts';

/**
 * sqlite-vec's ceiling on a KNN's k (`SQLITE_VEC_VEC0_K_MAX`): a larger k is an error ("k value in knn query too large"),
 * so the extra rows asked for excluded keys never pass it (past it, a page can come up short).
 */
export const KNN_K_MAX = 4096;

const Nearest = z.object({ kind: IndexedKind, key: z.string(), distance: z.number() });
const Listed = z.object({ id: z.string() });

/** The `vec0` table of an embedder: readable, and unique even when two names slug the same. */
export function vectorTable(embedder: string): string {
  const slug = embedder.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 40);
  const hash = sha256Hex(embedder).slice(0, 8);
  return `_vec_${slug}_${hash}`;
}

/** The table's columns: the key is metadata, so a nearest search can keep to keys that start with a prefix. */
function vectorColumns(size: number): RawBuilder<unknown> {
  return sql`id text primary key, embedding float[${sql.raw(String(size))}] distance_metric=cosine, kind text, key text`;
}

/** The SQL a table was made with, from the schema. */
const Made = z.object({ sql: z.string() });

/**
 * The bounds of the keys that start with a prefix, for a range filter (sqlite-vec has no LIKE in a KNN): from the
 * prefix up to, not including, the prefix with its last character raised by one. A prefix of only top characters has
 * no upper bound.
 */
export function prefixRange(prefix: string): { readonly from: string; readonly below?: string } {
  const stem = prefix.replace(/￿+$/u, '');
  return stem === '' ? { from: prefix } : { from: prefix, below: stem.slice(0, -1) + String.fromCharCode(stem.charCodeAt(stem.length - 1) + 1) };
}

/** A vector as sqlite-vec reads it: little-endian float32s. */
function vectorBlob(vector: readonly number[]): Uint8Array {
  return new Uint8Array(Float32Array.from(vector).buffer);
}

/** A list in pieces of at most `size`. */
export function chunks<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** Similarity in [0, 1] from cosine distance in [0, 2]: 1 − distance, floored at 0 (opposite vectors aren't similar). */
export const similarity = (distance: number): number => Math.min(1, Math.max(0, 1 - distance));

/** Make the table that records each embedder's vector table and size. */
async function createVectorMeta(scope: Scope): Promise<void> {
  await createAuxTable(scope.db, '_vectors', SQLITE_SQL);
}

/** Make one embedder's table at a size, remaking it when it was made at another. Returns whether it was remade. */
async function ensureVectorTable(scope: Scope, embedder: string, size: number, log: Logger): Promise<boolean> {
  const { db } = scope;
  if (!Number.isInteger(size) || size < 1) throw new StoreError('bad-vector', `embedder ${embedder}: dimensions must be a positive whole number, not ${size}`);
  const table = vectorTable(embedder);
  const found = await db.selectFrom('_vectors').selectAll().where('embedder', '=', embedder).executeTakeFirst();
  const meta = found === undefined ? undefined : VectorMeta.parse(found);
  const rebuilt = meta !== undefined && meta.dimensions !== size;
  if (rebuilt) {
    await sql`drop table if exists ${sql.table(meta.table)}`.execute(db);
    log.warn('store.vectors.rebuilt', { embedder, from: meta.dimensions, to: size });
  }
  await sql`create virtual table if not exists ${sql.table(table)} using vec0(${vectorColumns(size)})`.execute(db);
  const row: VectorMeta = { embedder, table, dimensions: size };
  await db.insertInto('_vectors').values(row).onConflict((oc) => oc.column('embedder').doUpdateSet({ table: row.table, dimensions: row.dimensions })).execute();
  return rebuilt;
}

/** Relay a table made with the key as an auxiliary column (`+key`) so the key is metadata, copying its vectors. */
async function relayOld(scope: Scope, table: string, size: number, log: Logger): Promise<void> {
  const { db } = scope;
  const made = await sql`select sql from sqlite_master where name = ${table}`.execute(db);
  const row = made.rows[0] === undefined ? undefined : Made.parse(made.rows[0]);
  if (row === undefined || !row.sql.includes('+key')) return;
  const moving = `${table}_relay`;
  await sql`drop table if exists ${sql.table(moving)}`.execute(db);
  await sql`create virtual table ${sql.table(moving)} using vec0(${vectorColumns(size)})`.execute(db);
  await sql`insert into ${sql.table(moving)} (id, embedding, kind, key) select id, embedding, kind, key from ${sql.table(table)}`.execute(db);
  await sql`drop table ${sql.table(table)}`.execute(db);
  await sql`create virtual table ${sql.table(table)} using vec0(${vectorColumns(size)})`.execute(db);
  await sql`insert into ${sql.table(table)} (id, embedding, kind, key) select id, embedding, kind, key from ${sql.table(moving)}`.execute(db);
  await sql`drop table ${sql.table(moving)}`.execute(db);
  log.info('store.vectors.relaid', { table });
}

/**
 * Create or check the tables of the embedders given at open, then learn the size of every table made before (so a
 * store opened again searches the vectors it already has). Run inside a transaction. Returns the tables rebuilt.
 */
export async function createVectorTables(scope: Scope, dimensions: Map<string, number>, log: Logger): Promise<string[]> {
  await createVectorMeta(scope);
  const rebuilt: string[] = [];
  for (const [embedder, size] of dimensions) {
    if (await ensureVectorTable(scope, embedder, size, log)) rebuilt.push(embedder);
  }
  for (const row of await scope.db.selectFrom('_vectors').selectAll().execute()) {
    const meta = VectorMeta.parse(row);
    if (!dimensions.has(meta.embedder)) dimensions.set(meta.embedder, meta.dimensions);
    await relayOld(scope, meta.table, meta.dimensions, log);
  }
  return rebuilt;
}

/** The vector index, in a scope. */
export class SqliteVectorIndex implements VectorIndex {
  readonly #scope: Scope;
  readonly #dimensions: Map<string, number>;
  readonly #log: Logger;
  /** Where searches run off the hub's loop (a file database); absent: on the hub's connection. */
  readonly #reader: VectorReader | undefined;

  constructor(scope: Scope, dimensions: Map<string, number>, log: Logger, reader?: VectorReader) {
    this.#scope = scope;
    this.#dimensions = dimensions;
    this.#log = log;
    this.#reader = reader;
  }

  /**
   * A search query's rows: on the reader's thread when there is one and this isn't a transaction (the thread sees only
   * what is committed), else on the hub's connection. A thread that couldn't start sends the query back here.
   */
  async #rows(query: RawBuilder<unknown>): Promise<unknown[]> {
    const reader = this.#reader;
    if (reader?.working() === true && !this.#scope.inTransaction) {
      try {
        return await reader.all(query.compile(this.#scope.db));
      } catch (error) {
        if (reader.working()) throw error;
      }
    }
    return during('vector search', async () => (await query.execute(this.#scope.db)).rows);
  }

  async ensure(embedder: QualifiedName, dimensions: number): Promise<boolean> {
    if (this.#dimensions.get(embedder) === dimensions) return false;
    const rebuilt = await this.#scope.atomic(async (scope) => {
      await createVectorMeta(scope);
      return ensureVectorTable(scope, embedder, dimensions, this.#log);
    });
    this.#dimensions.set(embedder, dimensions);
    return rebuilt;
  }

  async upsert(embedder: QualifiedName, entries: ReadonlyArray<{ kind: IndexedKind; key: string; vector: readonly number[] }>): Promise<void> {
    const table = this.#table(embedder);
    if (table === undefined) throw new StoreError('unknown-embedder', `the store has no vectors for embedder ${embedder}: ensure its size first`);
    for (const entry of entries) this.#check(embedder, entry.vector);
    // in a few short transactions, so many vectors don't hold the hub's loop (`pacedAtomic`)
    await pacedAtomic(this.#scope, entries, async ({ db }, { kind, key, vector }) => {
      const id = compositeKey(kind, key);
      // vec0 has no upsert: replace by deleting first
      await sql`delete from ${sql.table(table)} where id = ${id}`.execute(db);
      await sql`insert into ${sql.table(table)} (id, embedding, kind, key) values (${id}, ${vectorBlob(vector)}, ${kind}, ${key})`.execute(db);
    });
  }

  async remove(embedder: QualifiedName, kind: IndexedKind, keys: readonly string[]): Promise<void> {
    const table = this.#table(embedder);
    if (table === undefined || keys.length === 0) return;
    const ids = keys.map((key) => compositeKey(kind, key));
    await sql`delete from ${sql.table(table)} where id in (${sql.join(ids)})`.execute(this.#scope.db);
  }

  async nearest(
    embedder: QualifiedName,
    vector: readonly number[],
    limit: number,
    where: IndexWhere = {},
  ): Promise<Array<{ kind: IndexedKind; key: string; score: number }>> {
    const { kinds, within, prefix, excludeKeys = [] } = where;
    const table = this.#table(embedder);
    if (table === undefined) return [];
    this.#check(embedder, vector);
    const k = Math.floor(limit);
    if (k < 1 || kinds?.length === 0 || within?.length === 0) return [];
    const byKind = kinds === undefined ? sql`` : sql`and kind in (${sql.join([...kinds])})`;
    const range = prefix === undefined || prefix === '' ? undefined : prefixRange(prefix);
    const byPrefix = range === undefined ? sql`` : range.below === undefined ? sql`and key >= ${range.from}` : sql`and key >= ${range.from} and key < ${range.below}`;
    const byExclude = (column: string) => (excludeKeys.length === 0 ? sql`` : sql`and ${sql.ref(column)} not in (${sql.join([...excludeKeys])})`);
    const search = async (ids: readonly string[] | undefined) => {
      // sqlite-vec (0.1.9) applies an `id in` list after the KNN's k, so a short list beyond the k nearest found none,
      // and a vec0 `id in` outside a KNN scans the whole table. So the listed items are measured directly, each looked
      // up by id (`cross join` keeps the list first, so every row is a point lookup); an id with no vector finds none.
      // Excluded keys are the same: applied after the KNN's k, so it asks for that many more and the outer query drops them.
      const rowsFound = ids === undefined
        ? await this.#rows(sql`
          select kind, key, distance from (
            select kind, key, distance from ${sql.table(table)}
            where embedding match ${vectorBlob(vector)} and k = ${Math.min(k + excludeKeys.length, KNN_K_MAX)} ${byKind} ${byPrefix}
          ) where true ${byExclude('key')}
          order by distance limit ${k}`)
        : await this.#rows(sql`
          with listed(id) as (values ${sql.join(ids.map((id) => sql`(${id})`))})
          select v.kind, v.key, vec_distance_cosine(v.embedding, ${vectorBlob(vector)}) as distance
          from listed cross join ${sql.table(table)} as v on v.id = listed.id
          where true ${byKind} ${byExclude('v.key')}
          order by distance limit ${k}`);
      const rows = rowsFound.map((row) => Nearest.parse(row));
      // the range is checked here for listed ids (a range on the vec0 table fails, see below)
      return ids === undefined || range === undefined ? rows : rows.filter((row) => row.key >= range.from && (range.below === undefined || row.key < range.below));
    };
    // A key range inside the KNN fails once the table holds long keys (sqlite-vec 0.1.9: "Could not filter metadata
    // fields" for any `<`/`>` on a text metadata column, while `=` works), so a prefix without `within` lists its ids with
    // a plain query (which can) and measures those directly, like `within`.
    const listed = within !== undefined ? within.map((item) => compositeKey(item.kind, item.key))
      : range === undefined ? undefined
      : (await this.#rows(sql`select id from ${sql.table(table)} where key >= ${range.from} ${range.below === undefined ? sql`` : sql`and key < ${range.below}`} ${byKind}`)).map((row) => Listed.parse(row).id);
    if (listed?.length === 0) return [];
    // a long list is searched in pieces; each piece's nearest are the database's, the best of them are kept
    const found = listed === undefined
      ? await search(undefined)
      : (await Promise.all(chunks(listed, WITHIN_CHUNK).map(search))).flat().sort((a, b) => a.distance - b.distance).slice(0, k);
    return found.map((hit) => ({ kind: hit.kind, key: hit.key, score: similarity(hit.distance) }));
  }

  /** The embedder's table, or undefined while it has none (no size ensured yet). */
  #table(embedder: QualifiedName): string | undefined {
    return this.#dimensions.has(embedder) ? vectorTable(embedder) : undefined;
  }

  #check(embedder: QualifiedName, vector: readonly number[]): void {
    const size = this.#dimensions.get(embedder);
    if (vector.length !== size) throw new StoreError('bad-vector', `embedder ${embedder} has ${size ?? 0} dimensions; the vector has ${vector.length}`);
    if (!vector.every(Number.isFinite)) throw new StoreError('bad-vector', `embedder ${embedder}: the vector holds a value that isn't finite`);
  }
}
