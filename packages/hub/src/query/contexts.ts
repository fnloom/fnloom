/**
 * The context list (`/context`), run by the database. Without text, the list's filters, sort and page are SQL over
 * the `context` table (`SqlSource`, fields mapped in `columns.ts`). With text, it is the one fns and context search
 * (`FnSearch`, `items: ['context']`): words and meaning together when an embedder is up, words alone otherwise, over
 * each item's text and its heading sections, with the list's filters in the same query as SQL. Rows come best first
 * (rank is the default sort with text, never a forced one): with a sort of its own, the best `SORTED_MATCHES` matches
 * are sorted and paged by the database instead. Each says how it was found (`ContextListItem.found`: rank, fit, which
 * index, each index's own scores, how the admin's search decision judged it, the section), and the page says what that
 * decision left out (`ContextListPage.filtered`). How the text is searched beyond the list's query (`ContextListSearch`:
 * words, meaning or both, what meaning compares, memory scopes, niches) goes to the search as it is; `names` narrow
 * the list without text too. The admin's context search decision judges the search only when the person turned it on
 * (`decide`); otherwise the hits come as ranked and no model is called. Every page says whether a context decision is
 * set (`decision`), so the page can offer it. Either way a row the viewer may not see (another person's memory, a context item shared away
 * from them) is never listed.
 */
import { contextHomeGroup, sortOf, type ContextListItem, type ContextListSearch, type FieldValueOption, type FnSearchHit, type ListField, type ListQuery, type Page, type SearchFiltered } from '@fnloom/core';
import type { AccessService } from '../access/index.ts';
import { seesContextAs } from '../access/scope.ts';
import { contextVisible } from '../store/visibility.ts';
import type { FnSearch } from '../fns/index.ts';
import type { SearchDecisions } from '../fns/decided.ts';
import type { HubStore } from '../store/index.ts';
import { metadataHash } from '../questions/metadata.ts';
import { CONTEXT_COLUMNS } from './columns.ts';
import type { FieldAccessors, ListPageOptions, ListSource, QueryViewer } from './index.ts';
import { offsetOf, SqlSource } from './sql-source.ts';

/** The most matches a searched list with a sort of its own sorts (the search's largest page): the best of them, by rank. */
export const SORTED_MATCHES = 100;

/** What the context list reads. */
export interface ContextSourceOptions {
  readonly store: HubStore;
  readonly access: Pick<AccessService, 'scope'>;
  readonly search: Pick<FnSearch, 'search'>;
  /** The admin's search decisions, to say whether a context one is set (`ContextListPage.decision`); none said when absent. */
  readonly decisions?: Pick<SearchDecisions, 'setting'> | undefined;
  /** Rows per page when the query doesn't say. */
  readonly page: number;
  /** The most rows the values menu counts over. */
  readonly scan: number;
}

/** The context list's source. */
export class ContextSource implements ListSource<'contexts', ContextListItem> {
  readonly list = 'contexts';
  readonly fields: FieldAccessors<'contexts', ContextListItem>;
  readonly #options: ContextSourceOptions;
  readonly #listed: SqlSource<'contexts', 'context'>;

  constructor(options: ContextSourceOptions) {
    this.#options = options;
    this.#listed = new SqlSource({
      list: 'contexts', table: 'context', store: options.store, access: options.access, columns: CONTEXT_COLUMNS, page: options.page, scan: options.scan,
      // free text never reaches here: the search answers it
      text: [],
      // who sees an item is SQL (groups, owner, memory scope, roots: `contextVisible`), and checked again on each row
      visible: (viewer) => ({ sql: (dialect) => contextVisible(dialect, viewer) }),
      sees: (scope, record) => seesContextAs(scope, record),
      fields: {
        name: (c) => c.name, system: (c) => c.system, origin: (c) => c.origin?.type ?? 'system', tags: (c) => c.decl.tags, status: (c) => c.status,
        askedBy: (c) => c.askedBy, stale: (c) => c.stale, tokens: (c) => c.tokens?.full, lastModified: (c) => c.lastModified, updatedAt: (c) => c.updatedAt,
        group: (c) => contextHomeGroup(c), owner: (c) => c.owner,
      },
    });
    this.fields = this.#listed.fields;
  }

  async page(query: ListQuery, viewer: QueryViewer, options: ListPageOptions = {}): Promise<ListedPage> {
    const search = options.search ?? {};
    const text = query.text?.trim() ?? '';
    const [page, decision] = await Promise.all([
      text === '' ? this.#listed.page(withoutStaged(withNames(query, search.names)), viewer) : this.#searched(query, text, viewer, search),
      this.#decision(),
    ]);
    return { ...page, items: page.items.map(withStale), ...(decision === undefined ? {} : { decision }) };
  }

  /** Who the admin's context search decision is, when one is set. */
  async #decision(): Promise<'decision' | 'llm' | undefined> {
    const setting = await this.#options.decisions?.setting('context');
    return setting === undefined || setting.value.by === 'none' ? undefined : setting.value.by;
  }

  values(field: ListField<'contexts'>, prefix: string | undefined, limit: number, viewer: QueryViewer): Promise<FieldValueOption[]> {
    return this.#listed.values(field, prefix, limit, viewer);
  }

  /**
   * Searched: the one search, the list's filters in it. Without a sort of its own, best first, the cursor the search's
   * offset; with one, the best `SORTED_MATCHES` matches sorted and paged by the database, the cursor its offset.
   */
  async #searched(query: ListQuery, text: string, viewer: QueryViewer, search: ContextListSearch): Promise<ListedPage> {
    const { store, access } = this.#options;
    const sorted = query.sort !== undefined && query.sort.length > 0;
    const limit = query.limit ?? this.#options.page;
    const offset = offsetOf(query.cursor);
    const found = await this.#options.search.search({
      ...searchOptions(search), text, items: ['context'], off: true, ...(sorted ? { limit: SORTED_MATCHES } : { offset, limit }),
      ...(query.filters === undefined || query.filters.length === 0 ? {} : { filters: query.filters }),
    }, { actor: viewer.id, access: await access.scope(viewer.id), decide: search.decide === true });
    const hits = new Map(found.items.map((hit) => [hit.name, hit]));
    const names = [...hits.keys()];
    if (names.length === 0) return { items: [] };
    // the hits' records in one read: in the search's order, or sorted and paged as asked by the database
    const read = await store.lists.find({
      table: 'context', fields: CONTEXT_COLUMNS, filters: [], keys: names, count: false, ...(sorted ? { sort: sortOf('contexts', query), offset, limit: limit + 1 } : { sort: [], offset: 0, limit: names.length }),
    });
    const byName = new Map(read.items.map((record) => [record.name, record]));
    const records = sorted ? read.items.slice(0, limit) : names.flatMap((name) => byName.get(name) ?? []);
    const items = records.flatMap((record): ContextListItem[] => {
      const hit = hits.get(record.name);
      return hit === undefined ? [] : [{ ...record, found: foundOf(hit) }];
    });
    const next = sorted ? (read.items.length > limit ? offset + limit : undefined) : found.next;
    // what the admin's search decision left out of this page, and why, when it judged the hits
    const filtered = found.filtered?.filter((f) => f.item === 'context');
    return { items, ...(next === undefined ? {} : { cursor: String(next) }), ...(filtered === undefined || filtered.length === 0 ? {} : { filtered }) };
  }
}

/** A page of the list, with what the search decision left out of it (`ContextListPage`). */
type ListedPage = Page<ContextListItem> & { filtered?: SearchFiltered[]; decision?: 'decision' | 'llm' };

/** The list's search options as the one search's query takes them (judging is the asker's, not the query's), blanks left out. */
function searchOptions(search: ContextListSearch): Omit<ContextListSearch, 'decide'> {
  const { decide: _decide, ...rest } = search;
  return Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined && !(Array.isArray(value) && value.length === 0)));
}

/** A query narrowed to some items by name (a `name in …` filter), as the list without text takes `names`. */
function withNames(query: ListQuery, names: ContextListSearch['names']): ListQuery {
  return names === undefined || names.length === 0 ? query : { ...query, filters: [...(query.filters ?? []), { field: 'name', op: 'in', values: [...names] }] };
}

/**
 * A query that leaves out context a plan staged (not approved yet) unless its status filter asks for staged items by
 * name, as the one search does with `off` (`fns/search.ts`).
 */
function withoutStaged(query: ListQuery): ListQuery {
  const asks = (query.filters ?? []).some((filter) => filter.field === 'status' && ((filter.op === 'is' && filter.value === 'staged') || (filter.op === 'in' && filter.values.includes('staged'))));
  return asks ? query : { ...query, filters: [...(query.filters ?? []), { field: 'status', op: 'notIn', values: ['staged'] }] };
}

/** A row with whether its text changed since its metadata was filled (`metadataStale`; left out without metadata). */
function withStale(record: ContextListItem): ContextListItem {
  return record.metadata === undefined ? record : { ...record, metadataStale: record.metadata.contentHash !== metadataHash(record) };
}

/** How the search found a row: its rank, fit, which index, each index's scores, the search decision's verdict, and the section. */
function foundOf(hit: FnSearchHit): NonNullable<ContextListItem['found']> {
  return {
    ...(hit.rank === undefined ? {} : { rank: hit.rank }), ...(hit.similarity === undefined ? {} : { similarity: hit.similarity }),
    ...(hit.matched === undefined ? {} : { matched: hit.matched }), ...(hit.scores === undefined ? {} : { scores: hit.scores }),
    ...(hit.decision === undefined ? {} : { decision: hit.decision }),
    ...(hit.section === undefined ? {} : { section: hit.section }),
  };
}
