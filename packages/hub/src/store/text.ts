/**
 * Full-text search on SQLite FTS5. A docs table maps each indexed item (kind + key) to a rowid; the FTS table holds
 * its text under that rowid, tokenized with Porter stemming over Unicode words (diacritics folded). Searches match
 * any of the query's words and rank by BM25.
 */
import { IndexedKind } from '@fnloom/core';
import { sql } from 'kysely';
import { z } from 'zod';
import { type AuxDb, TEXT_FTS, TextDoc, TextFts, createAuxTable } from './auxTables.ts';
import type { Db, Scope } from './db.ts';
import { SQLITE_SQL } from './sqlite-sql.ts';
import { WITHIN_CHUNK, type IndexedItem, type TextIndex, type TextQuery } from './index.ts';
import { chunks } from './vectors.ts';
import { pacedAtomic } from './paced.ts';

/** The id of a doc, as read back. */
const DocId = TextDoc.pick({ id: true });
const Hit = z.object({ kind: IndexedKind, key: z.string(), rank: z.number() });

/** The FTS5 table's text columns: every field of its schema but the implicit rowid. */
const FTS_COLUMNS = Object.keys(TextFts.shape).filter((column) => column !== 'rowid');

/** Make the FTS5 table if it doesn't exist: Porter stemming over Unicode words, diacritics folded. */
export async function createTextFts(db: Db): Promise<void> {
  const columns = sql.join(FTS_COLUMNS.map((column) => sql.ref(column)));
  await sql`create virtual table if not exists ${sql.table(TEXT_FTS)} using fts5(${columns}, tokenize = 'porter unicode61 remove_diacritics 2')`.execute(db);
}

/** Create the text tables. */
export async function createTextTables(scope: Scope): Promise<void> {
  await createAuxTable(scope.db, '_text_docs', SQLITE_SQL);
  await createTextFts(scope.db);
}

/** The words of a query, each quoted so FTS5 reads it as a plain term, joined with `OR`. Empty when there are none. */
export function matchExpression(text: string): string {
  return queryWords(text).map((word) => `"${word}"`).join(' OR ');
}

/** The words a text search looks for: runs of letters, digits and `_`, lower-cased, each once (every text index's). */
export function queryWords(text: string): string[] {
  const words = text.match(/[\p{L}\p{N}_]+/gu) ?? [];
  return [...new Set(words.map((word) => word.toLowerCase()))];
}

/** The FTS5 text index, in a scope. */
export class SqliteTextIndex implements TextIndex {
  readonly #scope: Scope;

  constructor(scope: Scope) {
    this.#scope = scope;
  }

  /** Index texts; many are written in a few short transactions (`pacedAtomic`), so the hub's loop isn't held. */
  async upsert(entries: ReadonlyArray<{ kind: IndexedKind; key: string; text: string }>): Promise<void> {
    await pacedAtomic(this.#scope, entries, async ({ db }, { kind, key, text }) => {
      const found = await db.selectFrom('_text_docs').select('id').where('kind', '=', kind).where('key', '=', key).executeTakeFirst();
      const id = found === undefined
        ? DocId.parse(await db.insertInto('_text_docs').values({ kind, key }).returning('id').executeTakeFirstOrThrow()).id
        : DocId.parse(found).id;
      await db.deleteFrom(TEXT_FTS).where('rowid', '=', id).execute();
      await db.insertInto(TEXT_FTS).values({ rowid: id, text }).execute();
    });
  }

  async remove(kind: IndexedKind, keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    await this.#scope.atomic(async ({ db }) => {
      const rows = await db.selectFrom('_text_docs').select('id').where('kind', '=', kind).where('key', 'in', [...keys]).execute();
      const ids = rows.map((row) => DocId.parse(row).id);
      if (ids.length === 0) return;
      await db.deleteFrom(TEXT_FTS).where('rowid', 'in', ids).execute();
      await db.deleteFrom('_text_docs').where('id', 'in', ids).execute();
    });
  }

  async search(query: TextQuery): Promise<Array<{ kind: IndexedKind; key: string; score: number }>> {
    const match = matchExpression(query.text);
    if (match === '' || query.kinds.length === 0 || query.limit < 1 || query.within?.length === 0) return [];
    if (query.within === undefined) return this.#search(match, query, undefined);
    // a long `within` list is searched in pieces, the best of every piece's matches kept
    const pieces = await Promise.all(chunks(query.within, WITHIN_CHUNK).map((piece) => this.#search(match, query, piece)));
    return pieces.flat().sort((a, b) => b.score - a.score).slice(0, Math.floor(query.limit));
  }

  /**
   * One statement's matches, best first, kept to `within` when given (two parameters per item, so pieces stay small),
   * to keys starting with `prefix` (compared as text, so no character of it is a pattern), and to keys not in `excludeKeys`.
   */
  async #search(match: string, query: TextQuery, within: ReadonlyArray<IndexedItem> | undefined): Promise<Array<{ kind: IndexedKind; key: string; score: number }>> {
    const { kinds, limit, prefix, excludeKeys } = query;
    const byItem = within === undefined ? sql`` : sql`and (${sql.join(within.map((item) => sql`(d.kind = ${item.kind} and d.key = ${item.key})`), sql` or `)})`;
    const byPrefix = prefix === undefined || prefix === '' ? sql`` : sql`and substr(d.key, 1, ${prefix.length}) = ${prefix}`;
    const byExclude = excludeKeys === undefined || excludeKeys.length === 0 ? sql`` : sql`and d.key not in (${sql.join([...excludeKeys])})`;
    const result = await sql`
      select d.kind as kind, d.key as key, bm25(${sql.table(TEXT_FTS)}) as rank
      from ${sql.table(TEXT_FTS)} join ${sql.table('_text_docs' satisfies keyof AuxDb)} d on d.id = ${sql.table(TEXT_FTS)}.rowid
      where ${sql.table(TEXT_FTS)} match ${match} and d.kind in (${sql.join([...kinds])}) ${byItem} ${byPrefix} ${byExclude}
      order by rank limit ${Math.floor(limit)}`.execute(this.#scope.db);
    // BM25 is lower for better matches; flip it so higher is better
    return result.rows.map((row) => {
      const hit = Hit.parse(row);
      return { kind: hit.kind, key: hit.key, score: -hit.rank };
    });
  }
}
