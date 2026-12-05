/**
 * Derived columns: fields of a row the store works out from the rest of it on every write (`fill`), so a query can
 * filter on them in the database, and drops on every read (`columns`), so nobody reads a stale or hand-set value.
 *
 * - **context**: whether the background job has metadata to fill or a duplicate check to run, and whether the item is
 *   in Review (`questions/pending.ts`). The job and the Review queue select with them instead of reading every item.
 *   A row written without a home group also gets one (`contextHomeGroup`): that field is kept, not derived. And where
 *   it came from and a memory's scope as columns (`contextScope`), so who sees it is worked out without reading JSON.
 */
import { contextHomeGroup, type RowOf, type TableName } from '@fnloom/core';
import { contextWork } from '../questions/pending.ts';
import type { HubStore } from './index.ts';
import type { FnNameMigrationStep } from './migrate-fn-names.ts';
import { yieldToLoop } from './rows.ts';

/** Rows the upgrade fills per write: each is parsed and hashed, so a page holds the event loop a few tens of ms. */
const FILL_PAGE = 100;

/** One table's derived columns. */
export interface Derived<Row> {
  /** The fields that are derived (dropped when a row is read). */
  readonly columns: ReadonlySet<string>;
  /** The row with its derived fields worked out. */
  readonly fill: (row: Row) => Row;
}

/** The tables with derived columns. */
export const TABLE_DERIVED: { readonly [K in TableName]?: Derived<RowOf<K>> } = {
  // a row with no home group gets the one an item like it starts in (`contextHomeGroup`), kept as stored (not derived)
  context: {
    columns: new Set(['wantsMetadata', 'wantsCheck', 'inReview', 'originType', 'memoryAuthor', 'memoryTo', 'memoryFor']),
    fill: (row) => ({ ...withoutScope(row), ...contextWork(row), ...contextScope(row), group: contextHomeGroup(row) }),
  },
};

type ScopeColumns = Pick<RowOf<'context'>, 'originType' | 'memoryAuthor' | 'memoryTo' | 'memoryFor'>;

/** A row without its scope columns (a row read back never has them; one built by hand might). */
function withoutScope(row: RowOf<'context'>): RowOf<'context'> {
  const { originType: _type, memoryAuthor: _author, memoryTo: _to, memoryFor: _for, ...rest } = row;
  return rest;
}

/** Where an item came from and a memory's scope, as columns (`ContextRecord.originType` and the memory ones). */
export function contextScope(row: Pick<RowOf<'context'>, 'origin'>): ScopeColumns {
  const origin = row.origin;
  if (origin?.type !== 'memory') return { originType: origin?.type ?? 'system' };
  const scope = origin.scope;
  const target = scope.to === 'user' ? scope.user : scope.to === 'session' ? scope.session : undefined;
  return { originType: 'memory', memoryAuthor: origin.author, memoryTo: scope.to, ...(target === undefined ? {} : { memoryFor: target }) };
}

/** A table's derived columns, if it has any. */
export function derivedOf<K extends TableName>(name: K): Derived<RowOf<K>> | undefined {
  return TABLE_DERIVED[name];
}

/**
 * Write the derived columns of context rows stored before they existed (or before a derivation changed), a page at
 * a time with a turn of the event loop between pages. Idempotent. Returns how many rows it wrote.
 */
export async function fillContextWork(store: HubStore): Promise<number> {
  const table = store.table('context');
  let written = 0;
  for (;;) {
    // each page written fills its rows, so the next read starts past them
    const page = await table.find({ where: { inReview: { exists: false } }, limit: FILL_PAGE });
    if (page.items.length === 0) return written;
    await table.putAll(page.items);
    written += page.items.length;
    await yieldToLoop();
  }
}

/**
 * Write the scope columns of context rows stored before them (`contextScope`), a page at a time. Idempotent: a row
 * written once has `originType`, so the next page starts past it. Returns how many rows it wrote.
 */
export async function fillContextScope(store: HubStore): Promise<number> {
  const table = store.table('context');
  let written = 0;
  for (;;) {
    const page = await table.find({ where: { originType: { exists: false } }, limit: FILL_PAGE });
    if (page.items.length === 0) return written;
    await table.putAll(page.items);
    written += page.items.length;
    await yieldToLoop();
  }
}

/** The step in the one store migration's list (`FN_NAME_MIGRATION_STEPS`) that fills them on rows stored before. */
export const CONTEXT_WORK_STEP: FnNameMigrationStep = { name: 'context-work', run: ({ store }) => fillContextWork(store) };
