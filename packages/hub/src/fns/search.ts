/**
 * Fns and context search, in the hub's database. The filters are SQL over the hub's tables: kind, system, instance
 * and mode over `fnFacts` (and what fns change in the hub, build 6, on the rows it lets through), the types read or
 * written over `fnTypes`, systems and the context list's own filters (`FnSearchQuery.filters`, `query/columns.ts`) over
 * `context` (`HubStore.lists`). What they let through is
 * ranked by words and meaning inside the database (the index search's `within`, which FTS5 and sqlite-vec filter
 * themselves), best first; without text it is listed by name. Nothing is loaded whole and no vector is compared here.
 * What the asker may not see is never counted; `visibility` and `available` are checked on each hit as it comes, and a
 * hit that can't be used now (kept with `available: false`) carries what blocks it (`FnSearchHit.blocked`).
 * Context is searched by its own text and by each of its heading sections (`contextSection`, `index/context-sections.ts`):
 * an item found by several counts once, at its best, and says the section that found it. Every hit says which index
 * found it (`matched`: words, meaning or both).
 *
 * Developer, admin and reference material (`Niche`, `nicheOf`: the authoring guides, admin fns, API listings) ranks
 * below the rest: its rank is multiplied by `FNLOOM_FN_SEARCH_NICHE_WEIGHT` unless the query names its niche
 * (`niches`), so an ordinary request finds the fns and guides it needs first; it stays searchable. A model's search
 * (`Asker.forModel`) never finds a fn whose visibility leaves the model out, since it could never load it.
 */
import { contextHomeGroup, PLAN_SEARCH_ROLES, WELL_KNOWN_GROUPS, effectsLine, switchedOff, hitAnswer, modelSeesContext, searchStatuses, nicheOf, QualifiedName, slashedName, typeMatches, type SystemName, type ContextRecord, type Filter, type IndexedKind, type SearchSection, type RegistryEffect, type FnRecord, type FnSearchHit, type FnSearchPage, type FnSearchQuery, type RowOf, type SearchHit, type SearchItemKind } from '@fnloom/core';
import type { Catalog } from '../catalog/index.ts';
import type { AccessService } from '../access/index.ts';
import { seesContextAs } from '../access/scope.ts';
import { contextSections, sectionKeyOf } from '../index/context-sections.ts';
import { contextText } from '../index/indexer.ts';
import { CONTEXT_COLUMNS } from '../query/columns.ts';
import type { FnViewSource } from '../contextor/index.ts';
import { forModel, unavailableBlock } from '../contextor/views.ts';
import type { Search } from '../index/index.ts';
import type { HubStore, Where } from '../store/index.ts';
import type { StoreSql } from '../store/driver.ts';
import { contextVisible } from '../store/visibility.ts';
import { allRows, rows } from '../store/rows.ts';
import { subtreeGroups } from '../context-costs/scope.ts';
import type { FnsTuning } from './env.ts';
import type { Asker, FnSearch } from './index.ts';

/** What search reads. */
export interface FnSearchDeps {
  readonly store: () => HubStore;
  readonly catalog: () => Pick<Catalog, 'fn' | 'context'>;
  readonly search: () => Pick<Search, 'search'>;
  readonly views: () => Pick<FnViewSource, 'view'>;
  readonly access: () => Pick<AccessService, 'sharing'>;
  readonly tuning: Pick<FnsTuning, 'FNLOOM_FN_SEARCH_LIMIT' | 'FNLOOM_FN_SEARCH_CANDIDATES' | 'FNLOOM_FN_SEARCH_NICHE_WEIGHT'>;
}

/** An item the filters let through. */
/** The most context rows one read of a by-name listing takes. */
const BY_NAME_CHUNK = 500;

interface Candidate {
  readonly kind: SearchItemKind;
  readonly key: QualifiedName;
  /** The context item's row when it was read already (not read again by name). */
  readonly record?: ContextRecord;
}

/** What the index searches for some items: each, and a context item's heading sections too. */
function indexKinds(items: readonly SearchItemKind[]): IndexedKind[] {
  return items.flatMap((item): IndexedKind[] => (item === 'context' ? ['context', 'contextSection'] : [item]));
}

/** The context list filters of a query, with its systems as one more (the same SQL either way). */
function contextFilters(query: FnSearchQuery): Filter[] {
  return [...(query.filters ?? []), ...(query.systems === undefined ? [] : [{ field: 'system', op: 'in' as const, values: query.systems }])];
}

/** Whether a query filters on anything only fns have (so context can't match it). */
function fnOnly(query: FnSearchQuery): boolean {
  return query.kinds !== undefined || query.instance !== undefined || query.modes !== undefined || query.types !== undefined || query.visibility !== undefined || query.effects !== undefined;
}

/** Whether a query filters on anything only context has (so fns can't match it). */
function contextOnly(query: FnSearchQuery): boolean {
  return query.filters !== undefined || query.scopes !== undefined || query.plan !== undefined || query.groups !== undefined;
}

/**
 * What a query's plan and group filters let through, worked out once per search: the plan's items (`planLinks`, the
 * roles a search within a plan finds) and the groups (each with the groups under it; a well-known parent whose
 * children have no row, `people` and `systems`, by its id's prefix).
 */
interface SearchScope {
  readonly plan?: ReadonlySet<QualifiedName>;
  readonly groups?: { readonly ids: ReadonlySet<string>; readonly prefixes: readonly string[] };
}

/** The well-known parents whose children (`people/<person>`, `systems/<system>`) need no group row. */
const OPEN_PARENTS: readonly string[] = [WELL_KNOWN_GROUPS.people, WELL_KNOWN_GROUPS.systems];

/** Whether a context item is in the query's plan and groups, when it names them. */
function inScope(scope: SearchScope, record: ContextRecord): boolean {
  if (scope.plan !== undefined && !scope.plan.has(record.name)) return false;
  if (scope.groups !== undefined) {
    const home = contextHomeGroup(record);
    if (!scope.groups.ids.has(home) && !scope.groups.prefixes.some((prefix) => home.startsWith(prefix))) return false;
  }
  return true;
}

/** Whether a query's own list filters ask for staged items by status (the Context list's "Staged by a plan" filter). */
function asksStaged(query: FnSearchQuery): boolean {
  return (query.filters ?? []).some((filter) => filter.field === 'status' && ((filter.op === 'is' && filter.value === 'staged') || (filter.op === 'in' && filter.values.includes('staged'))));
}

/**
 * Whether a query finds a context item by its status: with `off` (the context page's list)
 * every item but an open plan question and a staged item; otherwise not one switched off with its system, and only the query's statuses
 * (`searchStatuses`: active and pending removal unless it says, plus not applicable when asked). A `pending_plan`
 * question is never found here (only `hub/ctx_plan`'s own matching, `questions/plan-match.ts`, sees them). A `staged`
 * item (context a plan's research found, not approved yet) is found only by a person's search within its plan (`plan`)
 * or the Context list asking for staged items by status (`off` with a `status` filter naming `staged`); the uniqueness
 * check (`questions/uniqueness.ts`) has its own search. For a model (`forModel`), never what a model may not see
 * (`modelSeesContext`: hidden, pending approval, staged, a not-applicable item with no answer).
 */
function contextWanted(query: FnSearchQuery, record: ContextRecord, forModel: boolean): boolean {
  if (record.status === 'pending_plan') return false;
  if (forModel && !modelSeesContext(record)) return false;
  if (record.status === 'staged') return query.plan !== undefined || (query.off === true && asksStaged(query));
  if (query.off === true) return true;
  return !switchedOff(record) && searchStatuses(query).has(record.status);
}

/** Whether a context item is a memory of one of the query's scopes, when the query names any. */
function inScopes(query: FnSearchQuery, record: ContextRecord): boolean {
  return query.scopes === undefined || (record.origin?.type === 'memory' && query.scopes.includes(record.origin.scope.to));
}

/** Whether a fn's registry effects meet a query's `effects` filter (one of them, with its action and kind when given). */
function changesAsAsked(query: FnSearchQuery, registry: readonly RegistryEffect[] | undefined): boolean {
  if (query.effects === undefined) return true;
  return query.effects.some((wanted) => (registry ?? []).some((effect) => effect.thing === wanted.thing
    && (wanted.action === undefined || effect.action === wanted.action) && (wanted.kind === undefined || effect.kind === wanted.kind)));
}

/** Search over the hub's database. */
export class StoreFnSearch implements FnSearch {
  readonly #deps: FnSearchDeps;

  constructor(deps: FnSearchDeps) {
    this.#deps = deps;
  }

  async search(query: FnSearchQuery, asker: Asker): Promise<FnSearchPage> {
    const limit = query.limit ?? this.#deps.tuning.FNLOOM_FN_SEARCH_LIMIT;
    const offset = query.offset ?? 0;
    // the context list's filters and memory scopes match context only, and the fn-only filters fns only
    const items: SearchItemKind[] = (query.items ?? ['fn', 'context']).filter((item) => (item === 'fn' ? !contextOnly(query) : !fnOnly(query)));
    if (items.length === 0) return { items: [] };
    const scope = await this.#scope(query);
    if (scope.plan?.size === 0) return { items: [] };
    const candidates = await this.#candidates(query, items, scope);
    const text = query.text?.trim() ?? '';
    // one more than the page, so the page knows whether another follows
    const wanted = offset + limit + 1;
    const found = text === '' || query.order === 'name'
      ? await this.#byName(query, items, candidates, wanted, asker, scope)
      : await this.#byScore(query, items, candidates, text, wanted, asker, scope);
    const page = found.slice(offset, offset + limit);
    return { items: page, ...(found.length > offset + limit ? { next: offset + limit } : {}) };
  }

  /**
   * The items the filters let through, from the database, or undefined when nothing filters (every item can match). A
   * filter that lets through more than the candidate cap counts as none: the whole index is ranked and each hit
   * checked instead.
   */
  async #candidates(query: FnSearchQuery, items: readonly SearchItemKind[], scope: SearchScope): Promise<Candidate[] | undefined> {
    if (query.systems === undefined && query.names === undefined && query.filters === undefined && scope.plan === undefined && !fnOnly(query)) return undefined;
    const cap = this.#deps.tuning.FNLOOM_FN_SEARCH_CANDIDATES;
    const store = this.#deps.store();
    const out: Candidate[] = [];
    if (items.includes('fn')) {
      const typed = await this.#typed(query);
      const where: Where<RowOf<'fnFacts'>> = {
        ...(query.systems === undefined ? {} : { system: { in: query.systems } }),
        ...(query.kinds === undefined ? {} : { kind: { in: query.kinds } }),
        ...(query.modes === undefined ? {} : { mode: { in: query.modes } }),
        ...(query.instance === undefined ? {} : { instance: query.instance }),
        ...(query.names === undefined ? {} : { fn: { in: query.names } }),
      };
      for await (const row of rows(store.table('fnFacts'), { where, order: [['fn', 'asc']] })) {
        if (typed !== undefined && !typed.has(row.fn)) continue;
        if (!changesAsAsked(query, row.registry)) continue;
        out.push({ kind: 'fn', key: row.fn });
        if (out.length > cap) return undefined;
      }
    }
    if (items.includes('context')) {
      const found = await this.#contextNames(query, cap + 1 - out.length, scope);
      if (found === undefined) return undefined;
      out.push(...found.map((key) => ({ kind: 'context' as const, key })));
    }
    return out;
  }

  /**
   * The context items the query's context filters let through, by name, from the database (`HubStore.lists`), fewer
   * than `most`; undefined when there are more (the filters then count as none, and each hit is checked on its own).
   */
  async #contextNames(query: FnSearchQuery, most: number, scope: SearchScope): Promise<QualifiedName[] | undefined> {
    const out: QualifiedName[] = [];
    const store = this.#deps.store();
    const filters = contextFilters(query);
    // a plan's items are the keys (with the query's own names, those of them in the plan)
    const keys = scope.plan === undefined ? query.names : [...scope.plan].filter((name) => query.names === undefined || query.names.includes(name));
    if (keys !== undefined && keys.length === 0) return out;
    for (let offset = 0; out.length < most; offset += CONTEXT_PAGE) {
      const page = await store.lists.find({ table: 'context', fields: CONTEXT_COLUMNS, filters, keys, sort: [{ field: 'name', dir: 'asc' }], offset, limit: CONTEXT_PAGE, count: false });
      for (const row of page.items) if (contextWanted(query, row, false) && inScope(scope, row)) out.push(row.name);
      if (page.items.length < CONTEXT_PAGE) return out.length < most ? out : undefined;
    }
    return undefined;
  }

  /** Whether one context item passes the query's context filters, asked of the database (used past the candidate cap). */
  async #contextPasses(query: FnSearchQuery, name: QualifiedName): Promise<boolean> {
    const filters = contextFilters(query);
    if (filters.length === 0) return true;
    const found = await this.#deps.store().lists.find({ table: 'context', fields: CONTEXT_COLUMNS, filters, keys: [name], sort: [], offset: 0, limit: 1, count: false });
    return found.items.length > 0;
  }

  /** The candidates and, for each context item among them, its heading sections (by their parent, in the database). */
  async #within(candidates: readonly Candidate[]): Promise<Array<{ kind: IndexedKind; key: string }>> {
    const contexts = candidates.filter((c) => c.kind === 'context').map((c) => c.key);
    if (contexts.length === 0) return [...candidates];
    const parts = await allRows(this.#deps.store().table('index'), { where: { kind: 'contextSection', parent: { in: contexts } } });
    // while a new space is built a section has a row in each space: it counts once
    const keys = new Set(parts.map((row) => row.key));
    return [...candidates, ...[...keys].map((key) => ({ kind: 'contextSection' as const, key }))];
  }

  /** The fns that read or write the asked types (from `fnTypes`), or undefined when the query names none. */
  async #typed(query: FnSearchQuery): Promise<ReadonlySet<QualifiedName> | undefined> {
    const asked = { reads: query.types?.reads ?? [], writes: query.types?.writes ?? [] };
    if (asked.reads.length === 0 && asked.writes.length === 0) return undefined;
    const reads = await this.#typeNames(asked.reads, query.systems);
    const writes = await this.#typeNames(asked.writes, query.systems);
    const table = this.#deps.store().table('fnTypes');
    const fns = new Set<QualifiedName>();
    if (reads.length > 0) for await (const row of rows(table, { where: { type: { in: reads }, use: 'read' } })) fns.add(row.fn);
    if (writes.length > 0) for await (const row of rows(table, { where: { type: { in: writes }, use: 'write' } })) fns.add(row.fn);
    return fns;
  }

  /**
   * The types a filter's names mean (`TypeNameRef`): a type's name as it is, one in the tools' spelling read back
   * (`database__main__expenses`), and a bare name (`expenses`) as every type ending in it, of the asked systems, read
   * from the `types` table a page at a time.
   */
  async #typeNames(refs: readonly string[], systems: readonly SystemName[] | undefined): Promise<QualifiedName[]> {
    const names = new Set<QualifiedName>();
    const bare: string[] = [];
    for (const ref of refs) {
      const name = QualifiedName.safeParse(slashedName(ref));
      if (name.success) names.add(name.data); else bare.push(slashedName(ref));
    }
    if (bare.length > 0) {
      const table = this.#deps.store().table('types');
      for await (const row of systems === undefined ? rows(table) : rows(table, { where: { system: { in: [...systems] } } })) {
        if (bare.some((ref) => typeMatches(row.name, ref))) names.add(row.name);
      }
    }
    return [...names];
  }

  /** Ranked by words and meaning in the database, best first, keeping only hits the asker may have. */
  async #byScore(query: FnSearchQuery, items: readonly SearchItemKind[], candidates: Candidate[] | undefined, text: string, wanted: number, asker: Asker, scope: SearchScope): Promise<FnSearchHit[]> {
    if (candidates?.length === 0) return [];
    const out: FnSearchHit[] = [];
    // a context item found by its text and by its sections counts once, at its best
    const seen = new Set<string>();
    const weight = this.#deps.tuning.FNLOOM_FN_SEARCH_NICHE_WEIGHT;
    // niche hits move down the order, so more are ranked than the page needs and the best kept after
    const pool = weight < 1 ? wanted * NICHE_POOL : wanted;
    await this.#deps.search().search({
      text, kinds: indexKinds(items), limit: pool,
      ...(candidates === undefined ? {} : { within: await this.#within(candidates) }),
      ...(query.match === undefined ? {} : { match: query.match }),
      ...(query.semanticOver === undefined ? {} : { semanticOver: query.semanticOver }),
      ...(query.systems === undefined ? {} : { systems: query.systems }),
      keep: async (hit) => {
        const kind = hit.kind === 'contextSection' ? 'context' : hit.kind;
        const name = QualifiedName.safeParse(hit.kind === 'contextSection' ? hit.parent : hit.key);
        if (!name.success || (kind !== 'fn' && kind !== 'context') || seen.has(`${kind}:${name.data}`)) return false;
        // past the candidate cap the filters counted as none: each context hit is asked of the database instead
        if (kind === 'context' && candidates === undefined && !(await this.#contextPasses(query, name.data))) return false;
        const section = hit.kind === 'contextSection' ? sectionKeyOf(hit.key, name.data) : undefined;
        const shown = await this.#hit(query, { kind, key: name.data }, asker, { ...hit, ...(section === undefined ? {} : { section }) }, scope);
        if (shown === undefined) return false;
        seen.add(`${kind}:${name.data}`);
        out.push(shown);
        return true;
      },
    });
    return pool === wanted ? out : nichesDown(out, query, weight).slice(0, wanted);
  }

  /** Listed by name: the candidates, or every fn (then context) in name order when nothing filters. */
  async #byName(query: FnSearchQuery, items: readonly SearchItemKind[], candidates: Candidate[] | undefined, wanted: number, asker: Asker, scope: SearchScope): Promise<FnSearchHit[]> {
    const out: FnSearchHit[] = [];
    const take = async (candidate: Candidate): Promise<boolean> => {
      const shown = await this.#hit(query, candidate, asker, undefined, scope);
      if (shown !== undefined) out.push(shown);
      return out.length >= wanted;
    };
    if (candidates !== undefined) {
      for (const candidate of [...candidates].sort((a, b) => a.key.localeCompare(b.key))) if (await take(candidate)) break;
      return out;
    }
    const store = this.#deps.store();
    if (items.includes('fn')) {
      for await (const row of rows(store.table('fnFacts'), { order: [['fn', 'asc']] })) if (await take({ kind: 'fn', key: row.fn })) return out;
    }
    if (items.includes('context')) {
      // in name order, only the items the asker may see (SQL, `contextVisible`), each row used as read
      const viewer = asker.access.viewer === undefined ? undefined : { ...asker.access.viewer, session: asker.session };
      const conditions = viewer === undefined ? [] : [{ sql: (dialect: StoreSql) => contextVisible(dialect, viewer) }];
      for (let offset = 0, chunk = Math.min(BY_NAME_CHUNK, wanted + 1); ; offset += chunk, chunk = Math.min(BY_NAME_CHUNK, chunk * 2)) {
        const page = await store.lists.find({ table: 'context', fields: CONTEXT_COLUMNS, filters: [], conditions, sort: [{ field: 'name', dir: 'asc' }], offset, limit: chunk, count: false });
        for (const row of page.items) if (contextWanted(query, row, false) && await take({ kind: 'context', key: row.name, record: row })) return out;
        if (page.items.length < chunk) break;
      }
    }
    return out;
  }

  /** A candidate as a hit, or undefined when the asker may not have it (or a per-hit filter leaves it out). */
  async #hit(query: FnSearchQuery, candidate: Candidate, asker: Asker, found: Scored | undefined, scope: SearchScope): Promise<FnSearchHit | undefined> {
    if (asker.keep !== undefined && !asker.keep(candidate.kind, candidate.key)) return undefined;
    const catalog = this.#deps.catalog();
    if (candidate.kind === 'context') {
      const record = candidate.record ?? await catalog.context(candidate.key);
      if (record === undefined || !contextWanted(query, record, asker.forModel === true) || !inScopes(query, record) || !inScope(scope, record) || !seesContextAs(asker.access, record, asker.session)) return undefined;
      return contextHit(record, found);
    }
    const record = await catalog.fn(candidate.key);
    if (record === undefined || record.disabled || !asker.access.seesFn(record)) return undefined;
    if (asker.forModel === true && !forModel(record.decl.visibility)) return undefined;
    if (query.visibility !== undefined && !(await this.#visible(record, query.visibility, asker))) return undefined;
    // an unavailable fn is a hit too when the query keeps them (`available: false`), marked with what blocks it
    const blocked = unavailableBlock(record, asker.access);
    if (query.available !== false && blocked !== undefined) return undefined;
    const facts = await this.#deps.store().table('fnFacts').get(record.name);
    // checked on each hit too: over the candidate cap the filters count as none
    if (!changesAsAsked(query, facts?.registry)) return undefined;
    const effects = effectsLine(facts?.registry ?? []);
    const view = await this.#deps.views().view(record.name);
    const niche = nicheOf(record.decl);
    return {
      item: 'fn', name: record.name, system: record.system, description: record.decl.description, kind: record.decl.kind,
      ...(facts === undefined ? {} : { mode: facts.mode }),
      ...(view === undefined ? {} : { signature: `${record.name}(${view.args}) → ${view.returns}` }),
      ...(effects === undefined ? {} : { effects }),
      ...(facts?.instance === undefined ? {} : { instance: facts.instance }),
      ...scoresOf(found),
      ...(niche === undefined ? {} : { niche }),
      available: blocked === undefined,
      ...(blocked === undefined ? {} : { blocked }),
    };
  }

  /** The query's plan items and groups (`SearchScope`), read once. */
  async #scope(query: FnSearchQuery): Promise<SearchScope> {
    const store = this.#deps.store();
    let plan: Set<QualifiedName> | undefined;
    if (query.plan !== undefined) {
      const links = await allRows(store.table('planLinks'), { where: { plan: query.plan, role: { in: [...PLAN_SEARCH_ROLES] } } });
      plan = new Set(links.map((link) => link.item));
    }
    let groups: SearchScope['groups'];
    if (query.groups !== undefined) {
      const ids = new Set<string>();
      for (const group of query.groups) for (const id of (await subtreeGroups(store, group)).ids) ids.add(id);
      groups = { ids, prefixes: OPEN_PARENTS.filter((parent) => ids.has(parent)).map((parent) => `${parent}/`) };
    }
    return { ...(plan === undefined ? {} : { plan }), ...(groups === undefined ? {} : { groups }) };
  }

  /** Whether a fn has the asked visibility for the asker: theirs, given to them by someone else, or everyone's. */
  async #visible(record: FnRecord, visibility: NonNullable<FnSearchQuery['visibility']>, asker: Asker): Promise<boolean> {
    const sharing = await this.#deps.access().sharing({ kind: 'fn', fn: record.name });
    switch (visibility) {
      case 'mine': return sharing.owner === asker.actor;
      case 'shared': return sharing.owner !== asker.actor && sharing.visibility !== 'public';
      case 'public': return sharing.visibility === 'public';
    }
  }
}

/** A context item as a hit, with the heading section that found it when one did. */
function contextHit(record: ContextRecord, found: Scored | undefined): FnSearchHit {
  const section = found?.section === undefined ? undefined : sectionOf(record, found.section);
  const niche = nicheOf(record.decl);
  const answer = hitAnswer(record);
  return {
    item: 'context', name: record.name, system: record.system, description: record.decl.description, ...scoresOf(found),
    ...(section === undefined ? {} : { section }), ...(niche === undefined ? {} : { niche }), available: true,
    ...(record.decl.question === undefined ? {} : { question: record.decl.question }), ...(answer === undefined ? {} : { answer }),
    ...(record.status === 'active' ? {} : { status: record.status, ...(record.statusReason === undefined ? {} : { statusReason: record.statusReason }) }),
  };
}

/**
 * Hits in rank order with niche material moved down: the rank of a hit whose niche the query doesn't name is
 * multiplied by `weight`, and the hits are ordered by the ranks they end with (ties keep their order). A hit's
 * `rank` stays its place in the order; a weighted hit's `scores` say the weight (`nicheWeight`), beside the fused rank
 * it had before (`combined`).
 */
export function nichesDown(hits: readonly FnSearchHit[], query: Pick<FnSearchQuery, 'niches'>, weight: number): FnSearchHit[] {
  const asked = new Set(query.niches ?? []);
  const weighted = (hit: FnSearchHit, rank: number): FnSearchHit => ({ ...hit, rank: rank * weight, ...(hit.scores === undefined ? {} : { scores: { ...hit.scores, nicheWeight: weight } }) });
  return hits
    .map((hit, at) => ({ hit: hit.niche === undefined || asked.has(hit.niche) || hit.rank === undefined ? hit : weighted(hit, hit.rank), at }))
    .sort((a, b) => (b.hit.rank ?? 0) - (a.hit.rank ?? 0) || a.at - b.at)
    .map(({ hit }) => hit);
}

/** A context item's heading section by key, as its text is cut now (`contextSections`). */
function sectionOf(record: ContextRecord, key: string): SearchSection | undefined {
  const section = contextSections(contextText(record.name, record.decl)).find((s) => s.key === key);
  return section === undefined ? undefined : { key: section.key, path: [...section.path], title: section.title };
}

/** How a text search scored a hit, when it was one, and the section key that found a context item. */
type Scored = Pick<SearchHit, 'rank' | 'similarity' | 'matched' | 'scores'> & { readonly section?: string };

/**
 * A hit's `rank` (its place in the order), `similarity` (its measured fit, when there is one), `matched` (which
 * index found it) and `scores` (each index's own score and place), each its own field.
 */
function scoresOf(found: Scored | undefined): Pick<FnSearchHit, 'rank' | 'similarity' | 'matched' | 'scores'> {
  if (found === undefined) return {};
  return {
    rank: found.rank, ...(found.similarity === undefined ? {} : { similarity: found.similarity }), ...(found.matched === undefined ? {} : { matched: found.matched }),
    ...(found.scores === undefined ? {} : { scores: found.scores }),
  };
}

/** Context rows read per page while gathering the filters' candidates. */
const CONTEXT_PAGE = 200;

/** How many times the page's hits are ranked while niche hits move down, so ordinary hits ranked after them still make the page. */
const NICHE_POOL = 2;
