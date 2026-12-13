/**
 * The store's own bookkeeping tables: what the migrations made (`_tables`), the data's generation, versions and data
 * steps (`_hub`), each embedder's vector table and size
 * (`_vectors`), and the text index (`_text_docs` mapping items to rowids, `_text_fts` and the tables of `TEXT_FTS_OWN`
 * holding their text). Each has
 * one zod schema, the single source of truth: Kysely sees these tables through `AuxDb`, derived from the schemas, so
 * their column names and cell types are checked; their `create table` columns come from the same schemas. Renaming a
 * field breaks every query on it at compile time.
 */
import { IndexedKind } from '@fnloom/core';
import type { CreateTableBuilder } from 'kysely';
import { z } from 'zod';
import type { Db } from './db.ts';
import type { StoreSql } from './driver.ts';
import { layoutOf } from './schema.ts';

/** A row of `_tables`: one per hub table the store made, with the columns and indexes it made last time (JSON text). */
export const TableMeta = z.object({ name: z.string(), columns: z.string(), indexes: z.string() });
export type TableMeta = z.infer<typeof TableMeta>;
/** A row of `_hub`: the hub's bookkeeping about its data (`hub-meta.ts`), JSON text by key. */
export const HubMetaRow = z.object({ key: z.string(), value: z.string() });
export type HubMetaRow = z.infer<typeof HubMetaRow>;
/** A row of `_vectors`: one per embedder, naming its `vec0` table and the size its vectors were made at. */
export const VectorMeta = z.object({ embedder: z.string(), table: z.string(), dimensions: z.number().int() });
export type VectorMeta = z.infer<typeof VectorMeta>;
/** A row of `_text_docs`: an indexed item and the rowid its text has in `_text_fts`. */
export const TextDoc = z.object({ id: z.number().int(), kind: IndexedKind, key: z.string() });
/** A row of the FTS5 table `_text_fts`: an item's text, under the rowid of its doc. */
export const TextFts = z.object({ rowid: z.number().int(), text: z.string() });

/**
 * The bookkeeping tables made with `create table`: the row schema, its primary key, the key the database assigns when it is
 * left out (an `integer primary key`), and unique column sets.
 */
export const AUX_TABLES = {
  _tables: { row: TableMeta, key: 'name' } satisfies AuxTableDef<typeof TableMeta>,
  _hub: { row: HubMetaRow, key: 'key' } satisfies AuxTableDef<typeof HubMetaRow>,
  _vectors: { row: VectorMeta, key: 'embedder' } satisfies AuxTableDef<typeof VectorMeta>,
  _text_docs: { row: TextDoc, key: 'id', generated: true, unique: [['kind', 'key']] } satisfies AuxTableDef<typeof TextDoc>,
} as const;

/** The FTS5 table: a virtual table the SQLite driver makes (`createTextFts`, `store/text.ts`). */
export const TEXT_FTS = '_text_fts';
/**
 * The kinds whose text has an FTS5 table of its own (made like `TEXT_FTS`). BM25 reads its term statistics (how many
 * texts hold a word) and the average text length from the whole table it ranks in, so the many events, and the event
 * types' templated texts, would shift how fns and every other kind rank by words if they shared one: an event saying
 * "hub/fns_search done" made "fn" a common word, and `hub/make_llm` fell behind `hub/llm_try` for "llm fn". Each kind
 * here ranks among its own kind only; the rest share `TEXT_FTS`, as they always have.
 */
export const TEXT_FTS_OWN = { event: '_text_fts_events', eventType: '_text_fts_event_types' } as const satisfies Partial<Record<IndexedKind, string>>;
/** An FTS5 table of the text index. */
export type TextFtsTable = typeof TEXT_FTS | (typeof TEXT_FTS_OWN)[keyof typeof TEXT_FTS_OWN];
/** Every FTS5 table of the text index. */
export const TEXT_FTS_TABLES: readonly TextFtsTable[] = [TEXT_FTS, ...Object.values(TEXT_FTS_OWN)];

const OWN_TABLE: ReadonlyMap<string, TextFtsTable> = new Map(Object.entries(TEXT_FTS_OWN));

/** The FTS5 table a kind's text is in. */
export function textFtsTable(kind: IndexedKind): TextFtsTable {
  return OWN_TABLE.get(kind) ?? TEXT_FTS;
}

/** A field of a row schema. */
type FieldOf<R extends z.ZodObject> = keyof z.output<R> & string;

/** How one bookkeeping table is declared: its key and unique column sets are fields of its row. */
interface AuxTableDef<R extends z.ZodObject> {
  readonly row: R;
  readonly key: FieldOf<R>;
  /** Whether the database assigns the key when an insert leaves it out (`StoreSql.generatedKey`). */
  readonly generated?: boolean;
  readonly unique?: ReadonlyArray<readonly [FieldOf<R>, ...Array<FieldOf<R>>]>;
}

/** Any bookkeeping table's declaration, as the code that makes them reads it. */
interface AnyAuxTableDef {
  readonly row: z.ZodObject;
  readonly key: string;
  readonly generated?: boolean;
  readonly unique?: ReadonlyArray<readonly string[]>;
}

/** The name of a bookkeeping table made with `create table`. */
export type AuxTableName = keyof typeof AUX_TABLES;

/** A table's row as Kysely sees it: its schema's output, with a generated key optional (the database assigns it). */
type AuxRow<D> = D extends { readonly row: infer R extends z.ZodObject; readonly key: infer K extends string }
  ? D extends { readonly generated: true }
    ? { [F in keyof z.output<R> as F extends K ? never : F]: z.output<R>[F] } & { [F in keyof z.output<R> as F extends K ? F : never]?: z.output<R>[F] }
    : z.output<R>
  : never;

/** The bookkeeping tables as Kysely sees them, derived from their schemas. */
export type AuxDb = { [N in AuxTableName]: AuxRow<(typeof AUX_TABLES)[N]> } & { [T in TextFtsTable]: z.output<typeof TextFts> };

/**
 * Make a bookkeeping table if it doesn't exist, its columns derived from its row schema (every one required), each
 * declared as the driver declares its kind; a generated key is the driver's (`StoreSql.generatedKey`).
 */
export async function createAuxTable(db: Db, name: AuxTableName, dialect: Pick<StoreSql, 'columnTypes' | 'generatedKey'>): Promise<void> {
  const types = dialect.columnTypes;
  const def: AnyAuxTableDef = AUX_TABLES[name];
  let create: CreateTableBuilder<string, string> = db.schema.createTable(name).ifNotExists();
  for (const [column, kind] of layoutOf(name, def.row)) {
    if (column !== def.key) {
      create = create.addColumn(column, types[kind], (c) => c.notNull());
    } else {
      // a generated key may be left out of an insert: the driver's generated key column fills it
      create = create.addColumn(column, types[kind], (c) => (def.generated === true ? dialect.generatedKey(c) : c.primaryKey().notNull()));
    }
  }
  for (const columns of def.unique ?? []) { create = create.addUniqueConstraint(`${name}_${columns.join('_')}`, [...columns]); }
  await create.execute();
}

