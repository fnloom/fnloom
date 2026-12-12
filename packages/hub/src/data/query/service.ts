/**
 * The hub data query ("Hub data query"): queries of any shape over the hub's records, as the database system queries a
 * database, through the same pipeline (`@fnloom/sdk/query`). This service is the hub's side of that pipeline:
 *
 * - **The engine per asker** (`engineFor`): only the stored types the asker sees (`AccessScope.seesType`), each
 *   counted as the asker sees it, person-owned ones kept to the asker's own records unless they read them all as on
 *   the Data page (an admin; a type's own system outside a run). See `engine.ts`.
 * - **Types** (`types`): the hub's stored types grouped by system and every database the asker may use (its table
 *   types, as the hub keeps them), within the `types` budget (the admin setting caps it).
 * - **Checks** (`compile`): `@aeye/query` checks a query against the asker's engine; only reads, joins at most two
 *   deep (four per select); a join with no declared ref is allowed and noted as unindexed; a saved query whose types
 *   changed since it was written is stale (`staleTypes`).
 * - **Reads** (`read`): refused when the cost estimate passes the admin's cost limit; text and meaning search go to
 *   the hub's own indexes first and become the ids they found; the SQL runs read-only through the store's
 *   `DataQueryPort`, as the asker (`actingAs`: Postgres row-level security applies), stopped at the admin's time limit;
 *   rows come back as a `ResultTable` (page 50, at most 500), whose rows open on the Data page when they are one type's
 *   records.
 */
import {
  compileQuery, planCall, renderTypes, resultTable, typeEntriesOf, TYPES_BUDGET_DEFAULT,
  type CallPlan, type CompiledQuery, type PageLimits, type QueryPayload, type Refusal, type SortArg, type TypeEntry, type TypesAnswer, type TypesArgs, type TypesPlace,
} from '@fnloom/sdk/query';
import { createRegistry, parseQueryRequest, QueryEngine, type QueryDef } from '@aeye/query';
import { z } from 'zod';
import { reject } from '@ayepi/core';
import { Json, SystemName, type QualifiedName, type RecordStorage, type RecordsQueryEffective, type ResultTable, type TypeRecord } from '@fnloom/core';
import type { Catalog } from '../../catalog/index.ts';
import type { Search } from '../../index/index.ts';
import { actingAs } from '../../store/acting.ts';
import { StoreError } from '../../store/errors.ts';
import type { HubStore } from '../../store/index.ts';
import type { DataEnv } from '../env.ts';
import type { DataAsker } from '../index.ts';
import { readsOwnOnly, searchRecords } from '../service.ts';
import { recordsEngine, type EngineType, type RecordsEngine, type RelationsOf } from './engine.ts';

/** The hub data query's fixed limits (the time and cost limits and the types budget are admin settings). */
export const DATA_QUERY_LIMITS = {
  /** Rows per page when a call gives no limit. */
  page: 50,
  /** The most rows one call reads. */
  max: 500,
  /** How deep joins may chain from a query's first type. */
  joinDepth: 2,
  /** The most joins one select may have. */
  joins: 4,
} as const;

/** What the hub data query uses. */
export interface DataQueryDeps {
  readonly store: HubStore;
  readonly catalog: Pick<Catalog, 'type' | 'entries'>;
  readonly search: () => Pick<Search, 'search'>;
  readonly settings: DataEnv;
  /** The admin's limits now (`settings.ts`). */
  readonly limits: () => Promise<RecordsQueryEffective>;
  readonly clock: () => number;
  /** Declared refs between stored types (the seam): none until refs land. */
  readonly relationsOf?: RelationsOf;
}

/** A stored type with its records' settings. */
type StoredType = TypeRecord & { readonly records: RecordStorage };

/** A search node of a query's JSON, as the walk reads it. */
const SearchShape = z.object({ kind: z.enum(['text-search', 'text-score', 'semantic']), source: z.string(), query: z.unknown() });

/** A search a query asks for, found by walking its JSON: what it is, and the node itself. */
interface SearchNode extends z.infer<typeof SearchShape> {
  readonly node: object;
}

/** The ids each search of a query found, keyed by the search node, with their similarity when meaning was compared. */
type Found = Map<unknown, ReadonlyArray<{ id: string; similarity?: number }>>;

/** The hub data query. */
export class DataQueryService {
  readonly #deps: DataQueryDeps;

  constructor(deps: DataQueryDeps) {
    this.#deps = deps;
  }

  /** Whether this hub's store can run hub data queries (its driver serves `dataQuery`). */
  get available(): boolean {
    return this.#deps.store.dataQuery !== undefined;
  }

  /** The stored types the asker sees, in name order. */
  async #visible(asker: DataAsker): Promise<StoredType[]> {
    const entries = (await this.#deps.catalog.entries('types', {})).filter((entry) => entry.decl.records !== undefined).sort((a, b) => a.name.localeCompare(b.name));
    const seen: StoredType[] = [];
    for (const entry of entries) {
      const type = await this.#deps.catalog.type(entry.name);
      if (type?.records !== undefined && asker.access.seesType(type)) { seen.push({ ...type, records: type.records }); }
    }
    return seen;
  }

  /** The engine over the stored types the asker sees, each counted as they see it. */
  async engineFor(asker: DataAsker): Promise<RecordsEngine> {
    const visible = await this.#visible(asker);
    const own = visible.filter((type) => readsOwnOnly(type, asker));
    const shared = visible.filter((type) => !readsOwnOnly(type, asker));
    const counts = this.#deps.store.recordQueries;
    const sharedCounts = await counts.counts(shared.map((type) => type.name));
    const ownCounts = await counts.counts(own.map((type) => type.name), asker.actor);
    const stored: EngineType[] = visible.map((type) => {
      const ownOnly = readsOwnOnly(type, asker);
      return { type, ownOnly, count: (ownOnly ? ownCounts : sharedCounts).get(type.name)?.count ?? 0 };
    });
    return recordsEngine(stored, { dialect: this.#dialect(), actor: asker.actor, ...(this.#deps.relationsOf === undefined ? {} : { relationsOf: this.#deps.relationsOf }) });
  }

  /** The dialect of this store's queries (SQLite's when the store serves none, so checks still work). */
  #dialect(): 'sqlite' | 'postgres' {
    return this.#deps.store.dataQuery?.dialect ?? 'sqlite';
  }

  /**
   * `types`: the hub's data (`source` `hub`) and the databases the asker may use (their table types, as the hub keeps
   * them), within the budget: the call's, capped by the admin's setting. A database's own `types` shows its tables with
   * their relations too; the hub lists them from the types it keeps.
   */
  async types(args: TypesArgs, asker: DataAsker): Promise<TypesAnswer> {
    const limits = await this.#deps.limits();
    const budget = Math.min(args.budget ?? limits.typesBudget, limits.typesBudget);
    const source = args.source?.replace(/^database\//, '');
    const entries: TypeEntry[] = [];
    const places: TypesPlace[] = [];
    if (source === undefined || source === 'hub') {
      const engine = await this.engineFor(asker);
      const types = [...engine.types.values()];
      // grouped by the system that keeps them
      for (const type of types) {
        entries.push(...typeEntriesOf(engine.engine, [engine.engine.registry.type(type.name) ?? never(type.name)], {
          source: 'hub', group: `Hub data: ${type.stored.type.system}`, about: () => type.stored.type.description,
          aliases: () => [type.stored.type.name],
        }));
      }
      places.push({ source: 'hub', label: 'Hub data', kind: 'hub', types: types.length, writes: false });
    }
    if (source !== 'hub') {
      const databases = await this.#databases(asker, source);
      entries.push(...databases.entries);
      places.push(...databases.places);
    }
    const request = { budget, places, args: { ...(source === undefined ? {} : { source }), ...(args.types === undefined ? {} : { types: args.types }), ...(args.fields === undefined ? {} : { fields: args.fields }) } };
    return renderTypes(entries, request, source === 'hub' ? 'record' : 'row');
  }

  /**
   * The databases' table types the asker sees (the database system declares each table as a type of its instance),
   * as `types` entries: one engine per database over the gin row types the hub keeps.
   */
  async #databases(asker: DataAsker, only: string | undefined): Promise<{ entries: TypeEntry[]; places: TypesPlace[] }> {
    const listed = (await this.#deps.catalog.entries('types', { system: SystemName.parse('database') })).filter((entry) => entry.decl.records === undefined && entry.decl.instance !== undefined);
    const byInstance = new Map<string, TypeRecord[]>();
    for (const entry of listed) {
      const type = await this.#deps.catalog.type(entry.name);
      if (type === undefined || type.instance === undefined || !asker.access.seesType(type) || (only !== undefined && type.instance !== only)) { continue; }
      byInstance.set(type.instance, [...(byInstance.get(type.instance) ?? []), type]);
    }
    const entries: TypeEntry[] = [];
    const places: TypesPlace[] = [];
    for (const [instance, types] of [...byInstance.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      // each table's row type as a query type, named as the database names it (`main.orders` → `orders`)
      const stored: EngineType[] = types.map((type) => ({ type: { ...type, records: { shape: 'table', owner: 'shared', search: { text: [], embed: false } } }, count: 0, ownOnly: false }));
      const built = recordsEngine(stored, { dialect: 'sqlite', actor: asker.actor });
      const registry = createRegistry();
      const named = [...built.types.values()].map((type) => ({ type, local: type.stored.type.name.slice(type.stored.type.name.lastIndexOf('.') + 1) }));
      for (const { type, local } of named) {
        // the table's own columns only (no record columns: a table row isn't a record)
        const { identity: _identity, indexes: _indexes, ...plain } = type.def;
        registry.registerType(registry.parseType({ ...plain, name: local, fields: type.def.fields.filter((field) => !['title', 'createdAt', 'updatedAt'].includes(field.name) || type.stored.type.def.props?.[field.name] !== undefined) }));
      }
      const engine = new QueryEngine(registry);
      entries.push(...typeEntriesOf(engine, engine.registry.typeList(), {
        source: instance, group: `Database ${instance}`,
        about: (type) => named.find((one) => one.local === type.name)?.type.stored.type.description,
        aliases: (type) => { const one = named.find((each) => each.local === type.name); return one === undefined ? [] : [one.type.stored.type.name, `${instance}.${type.name}`]; },
      }));
      places.push({ source: instance, label: `Database ${instance}`, kind: 'database', types: types.length });
    }
    return { entries, places };
  }

  /** Check a saved query against the asker's engine: only reads, joins at most two deep. */
  compile(engine: RecordsEngine, payload: Pick<QueryPayload, 'query'>): CompiledQuery | Refusal {
    return compileQuery(engine.engine, payload.query, { what: 'type', where: 'in the hub\'s data that you may see', readOnly: true, joinDepth: DATA_QUERY_LIMITS.joinDepth, joins: DATA_QUERY_LIMITS.joins });
  }

  /** The schema hash of each type a compiled query reads, as a saved payload keeps them (`QueryPayload.types`). */
  hashes(engine: RecordsEngine, compiled: CompiledQuery): Record<string, string> {
    return Object.fromEntries(compiled.tables.flatMap((name) => { const type = engine.types.get(name); return type === undefined ? [] : [[name, type.hash]]; }));
  }

  /** The types a saved query reads whose shape changed since it was saved (none for a query that kept no hashes). */
  staleTypes(engine: RecordsEngine, payload: QueryPayload): string[] {
    return Object.entries(payload.types ?? {}).filter(([name, hash]) => engine.types.get(name)?.hash !== hash).map(([name]) => name);
  }

  /** The page sizes the hub data query reads with. */
  get pages(): PageLimits {
    return { page: DATA_QUERY_LIMITS.page, max: DATA_QUERY_LIMITS.max };
  }

  /** The SQL for a call, the query's searches swapped for what the hub's indexes found (`found`). */
  plan(engine: RecordsEngine, compiled: CompiledQuery, args: Readonly<Record<string, Json>>, sort: SortArg, found: Found = new Map()): CallPlan {
    return planCall(compiled, engine.dialect, args, sort, this.pages, (def) => withSearches(def, found, engine));
  }

  /**
   * Read a call's rows as a result table: refused when its estimated cost passes the admin's limit, its searches run on
   * the hub's indexes first, its SQL read only, as the asker, stopped at the time limit.
   */
  async read(engine: RecordsEngine, compiled: CompiledQuery, args: Readonly<Record<string, Json>>, sort: SortArg, asker: DataAsker): Promise<{ table: ResultTable; plan: CallPlan }> {
    const port = this.#deps.store.dataQuery;
    if (port === undefined) { throw reject(501, 'DATA_QUERY_UNAVAILABLE', 'this hub\'s store can\'t run hub data queries yet'); }
    const limits = await this.#deps.limits();
    const cost = engine.engine.cost(compiled.query, undefined, { params: paramsOf(compiled, args) });
    if (cost.rows > limits.costLimit) {
      throw reject(400, 'DATA_QUERY_TOO_COSTLY', `this query would read about ${String(Math.round(cost.rows))} records, over the ${String(limits.costLimit)} an admin allows: narrow it with filters on the types it reads, or join fewer types`);
    }
    const found = await this.#searches(engine, compiled, args, asker);
    const plan = this.plan(engine, compiled, args, sort, found);
    const now = this.#deps.clock;
    const deadline = now() + limits.timeLimit * 1000;
    let read: { columns: string[]; rows: Json[][] };
    try {
      read = await actingAs({ actor: asker.actor, admin: asker.access.admin }, () => port.read({ sql: plan.sql, params: plan.params }, { deadline, now, maxRows: plan.cap + 1 }));
    } catch (error) {
      if (error instanceof StoreError && error.code === 'timeout') {
        throw reject(400, 'DATA_QUERY_TIMEOUT', `the query ran past the ${String(limits.timeLimit)} s an admin allows and was stopped: narrow it with filters, or read fewer types at once`);
      }
      if (error instanceof StoreError && error.code === 'not-a-read') { throw reject(400, 'DATA_QUERY_NOT_A_READ', error.message); }
      throw error;
    }
    return { table: recordsTable(engine, compiled, resultTable({ columns: read.columns, rows: read.rows.map((row) => row.map((cell) => Json.parse(cell))) }, compiled.columns, plan)), plan };
  }

  /** What each search of a query found in the hub's indexes (words, or meaning for an embedded type). */
  async #searches(engine: RecordsEngine, compiled: CompiledQuery, args: Readonly<Record<string, Json>>, asker: DataAsker): Promise<Found> {
    const found: Found = new Map();
    const aliases = sourceTypes(compiled.def, engine);
    for (const node of searchNodes(compiled.def)) {
      const typeName = aliases.get(node.source) ?? node.source;
      const type = engine.types.get(typeName);
      const text = searchText(node.query, args);
      if (type === undefined || text === undefined || text.trim() === '') { found.set(node.node, []); continue; }
      const target = { type: type.stored.type.name, embed: type.stored.type.records.search.embed, owner: type.stored.ownOnly ? asker.actor : undefined };
      const hits = await searchRecords({ store: this.#deps.store, search: this.#deps.search, settings: this.#deps.settings }, target, text, node.kind === 'semantic' ? 'meaning' : 'words');
      found.set(node.node, hits.map((hit) => ({ id: hit.id, ...(hit.similarity === undefined ? {} : { similarity: hit.similarity }) })));
    }
    return found;
  }
}

/** A type that must be in the engine it was listed from. */
function never(name: string): never {
  throw new Error(`the engine has no type ${name}`);
}

/** A call's param values as the cost estimate reads them (scalars only). */
function paramsOf(compiled: CompiledQuery, args: Readonly<Record<string, Json>>): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const param of compiled.params) {
    const value = args[param.name];
    out[param.name] = typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? value : null;
  }
  return out;
}

/** Every search node of a query (`text-search`, `text-score`, `semantic`), at any depth. */
function searchNodes(node: unknown, found: SearchNode[] = []): SearchNode[] {
  if (Array.isArray(node)) {
    for (const item of node) { searchNodes(item, found); }
  } else if (typeof node === 'object' && node !== null) {
    const search = SearchShape.safeParse(node);
    if (search.success) { found.push({ ...search.data, node }); }
    for (const value of Object.values(node)) { searchNodes(value, found); }
  }
  return found;
}

/** The text a search looks for: its literal, or this call's value of its param. */
function searchText(query: unknown, args: Readonly<Record<string, Json>>): string | undefined {
  if (typeof query === 'string') { return query; }
  if (typeof query === 'object' && query !== null && 'kind' in query && query.kind === 'param' && 'name' in query && typeof query.name === 'string') {
    const value = args[query.name];
    return typeof value === 'string' ? value : undefined;
  }
  if (typeof query === 'object' && query !== null && 'kind' in query && query.kind === 'literal' && 'value' in query && typeof query.value === 'string') { return query.value; }
  return undefined;
}

const AliasedShape = z.object({ kind: z.literal('aliased'), type: z.string(), as: z.string() });
const RelationShape = z.object({ kind: z.literal('relation'), source: z.string(), field: z.string(), as: z.string() });

/** The type each source name of a query reads (its own name, an alias, or a relation join's target). */
function sourceTypes(def: unknown, engine: RecordsEngine, found = new Map<string, string>()): Map<string, string> {
  if (Array.isArray(def)) {
    for (const item of def) { sourceTypes(item, engine, found); }
  } else if (typeof def === 'object' && def !== null) {
    const aliased = AliasedShape.safeParse(def);
    if (aliased.success) { found.set(aliased.data.as, aliased.data.type); }
    const relation = RelationShape.safeParse(def);
    if (relation.success) {
      const from = engine.types.get(found.get(relation.data.source) ?? relation.data.source);
      const field = from?.def.fields.find((one) => one.name === relation.data.field);
      if (field?.type.kind === 'relation') { found.set(relation.data.as, field.type.to); }
    }
    for (const value of Object.values(def)) { sourceTypes(value, engine, found); }
  }
  return found;
}

/** A query with each search swapped for the ids the hub's indexes found (a match, or a score by them). */
function withSearches(def: QueryDef, found: Found, engine: RecordsEngine): QueryDef {
  if (found.size === 0) { return def; }
  const aliases = sourceTypes(def, engine);
  const swap = (node: unknown): unknown => {
    if (Array.isArray(node)) { return node.map(swap); }
    if (typeof node !== 'object' || node === null) { return node; }
    const hits = [...found.entries()].find(([key]) => sameNode(key, node))?.[1];
    if (hits !== undefined && 'kind' in node && 'source' in node && typeof node.source === 'string') {
      const type = engine.types.get(aliases.get(node.source) ?? node.source);
      const idField = type?.fields.find((field) => field.source.from === 'column' && field.source.column === 'id')?.name ?? 'id';
      const id = { kind: 'field-ref', source: node.source, field: idField };
      if (node.kind === 'text-search') {
        // no hit matches no record ('' is never a record id)
        return { kind: 'in', value: id, in: (hits.length === 0 ? [''] : hits.map((hit) => hit.id)).map((value) => ({ kind: 'literal', value })) };
      }
      // a score: the similarity of meaning where it was measured, else by rank (the first hit scores highest)
      const branches = hits.map((hit, at) => ({
        when: { kind: 'comparison', op: '=', left: id, right: { kind: 'literal', value: hit.id } },
        then: { kind: 'literal', value: hit.similarity ?? (hits.length - at) / hits.length },
      }));
      return branches.length === 0 ? { kind: 'literal', value: 0 } : { kind: 'case', branches, else: { kind: 'literal', value: 0 } };
    }
    return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, swap(value)]));
  };
  // read back through the engine, so the swapped query is the engine's own shape (and checked again)
  return parseQueryRequest(engine.engine, { query: swap(def) }).query?.toJSON() ?? def;
}

/** Whether a node is the search node found earlier (the same JSON: the def is walked again after planning copies it). */
function sameNode(key: unknown, node: object): boolean {
  return key === node || JSON.stringify(key) === JSON.stringify(node);
}

/**
 * Rows as the hub data query gives them: a plain select of one type's records (its identity among the columns, no
 * grouping) says so (`records`), so each row opens and edits on the Data page and widgets draw them as records; its id
 * column refers to the type (`ref`).
 */
function recordsTable(engine: RecordsEngine, compiled: CompiledQuery, table: ResultTable): ResultTable {
  if (compiled.def.kind !== 'select' || (compiled.def.joins ?? []).length > 0 || compiled.def.from?.kind !== 'type') { return table; }
  const type = engine.types.get(compiled.def.from.type);
  if (type === undefined || compiled.columns.some((column) => column.role === 'group' || column.role === 'measure')) { return table; }
  const idColumn = compiled.columns.find((column) => column.key === true)?.name;
  if (idColumn === undefined) { return table; }
  const name: QualifiedName = type.stored.type.name;
  return {
    ...table,
    columns: table.columns.map((column) => (column.name === idColumn ? { ...column, ref: name, key: true } : column)),
    records: { type: name, id: idColumn },
  };
}

/** The budget a `types` call gets when the admin set none (the setting's default). */
export const DEFAULT_TYPES_BUDGET = TYPES_BUDGET_DEFAULT;
