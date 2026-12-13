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
  compileQuery, HUB_SOURCE, planCall, planQuery, renderTypes, resultTable, typeEntriesOf, TYPES_BUDGET_DEFAULT,
  type CallPlan, type CompiledQuery, type PageLimits, type QueryPayload, type Refusal, type SortArg, type TypeEntry, type TypesAnswer, type TypesArgs, type TypesPlace,
} from '@fnloom/sdk/query';
import { createHash } from 'node:crypto';
import { createRegistry, parseQueryRequest, PostgresDialect, QueryEngine, type QueryDef, type TypeDef } from '@aeye/query';
import { z } from 'zod';
import { reject } from '@ayepi/core';
import { InstanceName, isRecordTarget, Json, MAIN_INSTANCE, QUERY_FEATURE, type SystemName, type QualifiedName, type QueryAs, type UserInfo, type RecordStorage, type RecordsQueryEffective, type ResultTable, type TypeRecord } from '@fnloom/core';
import type { Catalog } from '../../catalog/index.ts';
import type { Search } from '../../index/index.ts';
import type { LinkService, SystemConnection } from '../../link/index.ts';
import { actingAs } from '../../store/acting.ts';
import { StoreError } from '../../store/errors.ts';
import type { HubStore } from '../../store/index.ts';
import type { DataEnv } from '../env.ts';
import type { DataAsker } from '../index.ts';
import { readsOwnOnly, searchRecords } from '../service.ts';
import { recordsEngine, type EngineType, type RecordsEngine, type RelationsOf } from './engine.ts';
import type { GeneratingType } from './generated.ts';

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
  /** The relations to join over (`engine.ts`); the stored types' declared refs when absent. */
  readonly relationsOf?: RelationsOf;
  /** The connected systems, for query sources (`queryValidate`, `queryRun`); absent: the hub's own data only. */
  readonly link?: () => Pick<LinkService, 'connection'>;
}

/** A stored type with its records' settings. */
type StoredType = TypeRecord & { readonly records: RecordStorage };

/** One type of a query source: its name in queries, the hub type it is, and its shape's digest. */
export interface SourceType {
  readonly name: string;
  readonly qualified: QualifiedName;
  readonly system: SystemName;
  readonly description: string;
  readonly hash: string;
  /** Fields only people see (`QueryTypeDecl.visibility` `user`): left out of what models read. */
  readonly peopleOnly: readonly string[];
  /** The type as its generated fns are made from it (`generated.ts`). */
  readonly generating: GeneratingType;
}

/** What every query source has: its name, label, engine and types as the asker sees them. */
interface SourceBase {
  /** What `source` args and saved payloads name it by: `hub`, or `<system>/<instance>` (`database/main`). */
  readonly key: string;
  readonly label: string;
  readonly engine: QueryEngine;
  readonly types: ReadonlyMap<string, SourceType>;
}

/** The hub's own data: its records, read through the store. */
export interface HubQuerySource extends SourceBase {
  readonly kind: 'hub';
  readonly records: RecordsEngine;
}

/** A system instance's queryable types: checked and run by the system (`queryValidate`, `queryRun`). */
export interface SystemSource extends SourceBase {
  readonly kind: 'system';
  readonly system: SystemName;
  readonly instance: InstanceName;
}

/** A place one query reads. */
export type QuerySource = HubQuerySource | SystemSource;

/** The hub's own data as a source. */
export function hubSource(records: RecordsEngine): HubQuerySource {
  const types = new Map([...records.types.values()].map((type): [string, SourceType] => [type.name, {
    name: type.name, qualified: type.stored.type.name, system: type.stored.type.system, description: type.stored.type.description, hash: type.hash, peopleOnly: [],
    // the record's own columns (id, title, times, owner) are the hub's to fill; each ref joins by the relation beside it
    generating: { name: type.name, def: type.def, filled: new Set(type.fields.flatMap((field) => (field.source.from === 'column' ? [field.name] : []))), joins: type.refs },
  }]));
  return { kind: 'hub', key: HUB_SOURCE, label: 'the hub\'s data', engine: records.engine, types, records };
}

/** A source from what a caller holds: a source, or the hub's records engine. */
function asSource(on: QuerySource | RecordsEngine): QuerySource {
  return 'kind' in on ? on : hubSource(on);
}

/** A system instance's queryable types as a source: an `@aeye/query` engine over their declared types (no backings: the system has those). */
function systemSource(key: string, system: SystemName, instance: InstanceName, records: readonly TypeRecord[]): SystemSource {
  const registry = createRegistry();
  const types = new Map<string, SourceType>();
  for (const record of records) {
    const query = record.query;
    if (query === undefined) { continue; }
    try {
      const declared = DeclaredTypeDef.parse(query.def);
      const parsed = registry.parseType(declared);
      registry.registerType(parsed);
      const peopleOnly = Object.entries(query.visibility ?? {}).filter(([, seen]) => seen === 'user').map(([field]) => field);
      // a relation that holds one id is its own key column (a database's foreign key)
      const joins = new Map(declared.fields.flatMap((field) => (field.type.kind === 'relation' && field.type.count === 1 ? [[field.name, field.name] as const] : [])));
      types.set(parsed.name, {
        name: parsed.name, qualified: record.name, system, description: record.description, hash: createHash('sha256').update(JSON.stringify(query.def)).digest('hex').slice(0, 24), peopleOnly,
        generating: { name: parsed.name, def: declared, filled: new Set(), joins },
      });
    } catch {
      // a type its system declared wrong is left out (its system's page shows it); the rest stay queryable
    }
  }
  return { kind: 'system', key, label: `${system} ${instance}`, engine: new QueryEngine(registry), types, system, instance };
}

/** A source's types as `types` entries, grouped by where they live (the hub's data by the system that keeps it). */
function typeEntriesOfSource(source: QuerySource): TypeEntry[] {
  return [...source.types.values()].flatMap((type) => {
    const known = source.engine.registry.type(type.name);
    if (known === undefined) { return []; }
    const group = source.kind === 'hub' ? `Hub data: ${type.system}` : `${source.label} (source ${source.key})`;
    const entries = typeEntriesOf(source.engine, [known], { source: source.key, group, about: () => type.description, aliases: () => [type.qualified] });
    return entries.map((entry) => ({ ...entry, fields: entry.fields.filter((field) => !type.peopleOnly.includes(field.name)) }));
  });
}

/**
 * Whether the store reads a hub data query as the hub rather than as the asker: a system outside a run, which is no
 * person (row-level security would see it own nothing). Its engine keeps it to what it may read, as `readsOwnOnly`
 * lets the data service read a system's own types as the hub.
 */
export function readsAsHub(asker: Pick<DataAsker, 'system' | 'run'>): boolean {
  return asker.system !== undefined && asker.run === undefined;
}

/** Who a system source runs a query for. */
function asOf(asker: DataAsker): QueryAs {
  const user: UserInfo = asker.user ?? { id: asker.actor, name: '', email: '', role: asker.access.admin ? 'admin' : 'member', groups: [], timeZone: 'UTC', locale: 'en' };
  return { user, ...(asker.run === undefined ? {} : { run: asker.run }) };
}

/** A declared query type as `@aeye/query` reads it (its own parse checks it in full). */
const DeclaredTypeDef = z.custom<TypeDef>((value) => typeof value === 'object' && value !== null && 'name' in value && 'fields' in value && Array.isArray(value.fields));

/** How long a source may take to check a query (ms). */
const VALIDATE_TIMEOUT = 15_000;
/** How much longer than its time limit the hub waits for a source's rows before it gives up (ms). */
const SOURCE_GRACE = 5_000;
/** The dialect a system source's query is shown in, for reading (the source compiles its own). */
const READABLE_DIALECT = new PostgresDialect();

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
    // the store driver's reads of a field, which the record indexes are made on
    const reads = this.#deps.store.sql;
    return recordsEngine(stored, {
      dialect: this.#dialect(), actor: asker.actor,
      ...(this.#deps.relationsOf === undefined ? {} : { relationsOf: this.#deps.relationsOf }), ...(reads === undefined ? {} : { reads }),
    });
  }

  /** The dialect of this store's queries (SQLite's when the store serves none, so checks still work). */
  #dialect(): 'sqlite' | 'postgres' {
    return this.#deps.store.dataQuery?.dialect ?? 'sqlite';
  }

  /**
   * The query sources the asker may use: the hub's own data, then each system instance that serves queries (its hello
   * says `query`) over types it declared queryable (`TypeDecl.query`) that the asker sees. One query reads one source
   * (a query across sources is a later step: the hub would split it and join in temp tables).
   */
  async sources(asker: DataAsker): Promise<QuerySource[]> {
    return [hubSource(await this.engineFor(asker)), ...await this.#systemSources(asker)];
  }

  /** One source by name (`hub`, `database/main`, or an instance name alone when only one source has it). */
  async sourceFor(asker: DataAsker, key: string): Promise<QuerySource | undefined> {
    const wanted = key.trim();
    if (wanted === HUB_SOURCE) { return hubSource(await this.engineFor(asker)); }
    const systems = await this.#systemSources(asker);
    const exact = systems.find((source) => source.key === wanted);
    if (exact !== undefined) { return exact; }
    const byInstance = systems.filter((source) => source.instance === wanted);
    return byInstance.length === 1 ? byInstance[0] : undefined;
  }

  /** The system sources the asker may use, each over the queryable types they see of one system instance. */
  async #systemSources(asker: DataAsker, only?: string): Promise<SystemSource[]> {
    const link = this.#deps.link?.();
    if (link === undefined) { return []; }
    const entries = (await this.#deps.catalog.entries('types', {})).filter((entry) => entry.decl.query !== undefined).sort((a, b) => a.name.localeCompare(b.name));
    const groups = new Map<string, TypeRecord[]>();
    for (const entry of entries) {
      const type = await this.#deps.catalog.type(entry.name);
      if (type?.query === undefined || !asker.access.seesType(type)) { continue; }
      const key = `${type.system}/${type.instance ?? MAIN_INSTANCE}`;
      if (only !== undefined && key !== only) { continue; }
      groups.set(key, [...(groups.get(key) ?? []), type]);
    }
    const sources: SystemSource[] = [];
    for (const [key, types] of groups) {
      const [first] = types;
      if (first === undefined) { continue; }
      const system = first.system;
      const instance = first.instance ?? InstanceName.parse(MAIN_INSTANCE);
      // only an instance connected now, that says it serves queries, is a source
      const connection = link.connection(system, instance);
      if (connection?.features?.includes(QUERY_FEATURE) !== true) { continue; }
      sources.push(systemSource(key, system, instance, types));
    }
    return sources;
  }

  /**
   * `types`: where data lives (no `source`: the hub's data by system, and every source the asker may use) and what it
   * looks like, within the budget: the call's, capped by the admin's setting.
   */
  async types(args: TypesArgs, asker: DataAsker): Promise<TypesAnswer> {
    const limits = await this.#deps.limits();
    const budget = Math.min(args.budget ?? limits.typesBudget, limits.typesBudget);
    const asked = args.source?.trim();
    const sources = asked === undefined ? await this.sources(asker) : await this.sourceFor(asker, asked).then((one) => (one === undefined ? [] : [one]));
    if (asked !== undefined && sources.length === 0) { throw reject(400, 'NO_QUERY_SOURCE', `there is no source ${asked} you may query: call this with no args to see where data lives`); }
    const entries = sources.flatMap((source) => typeEntriesOfSource(source));
    const places: TypesPlace[] = sources.map((source) => ({
      source: source.key, label: source.label, kind: source.kind === 'hub' ? 'hub' : 'database', types: source.types.size, writes: false,
    }));
    const [one] = sources;
    const request = { budget, places, args: { ...(one === undefined || asked === undefined ? {} : { source: one.key }), ...(args.types === undefined ? {} : { types: args.types }), ...(args.fields === undefined ? {} : { fields: args.fields }) } };
    return renderTypes(entries, request, one?.kind === 'hub' && sources.length === 1 ? 'record' : 'row');
  }

  /** Check a query against a source's types as the asker sees them (the hub's check): only reads, joins at most two deep. */
  compile(on: QuerySource | RecordsEngine, payload: Pick<QueryPayload, 'query'>, options: { readonly writes?: boolean } = {}): CompiledQuery | Refusal {
    const source = asSource(on);
    // only a generated write of a source system's rows writes (the hub's own records change through their checks)
    const readOnly = options.writes !== true || source.kind === 'hub';
    return compileQuery(source.engine, payload.query, { what: 'type', where: `in ${source.label} that you may see`, readOnly, joinDepth: DATA_QUERY_LIMITS.joinDepth, joins: DATA_QUERY_LIMITS.joins });
  }

  /** The source's own check of a query the hub checked (a system source's `queryValidate`; the hub's own data: none). */
  async validate(on: QuerySource | RecordsEngine, compiled: CompiledQuery, asker: DataAsker, writes = false): Promise<string[]> {
    const source = asSource(on);
    if (source.kind === 'hub') { return []; }
    const connection = this.#connection(source);
    const answer = await connection.peer.call('queryValidate', { query: Json.parse(compiled.def), as: asOf(asker), ...(writes ? { writes: true } : {}) }, { signal: AbortSignal.any([connection.signal, AbortSignal.timeout(VALIDATE_TIMEOUT)]) });
    return answer.problems;
  }

  /**
   * Run a generated write on a source system's rows (a create, update or remove the person approved): its own check,
   * then its run as a write, as the asker, within the time limit. The hub's own records never change through a query.
   */
  async write(source: SystemSource, compiled: CompiledQuery, args: Readonly<Record<string, Json>>, asker: DataAsker): Promise<{ affected: number; columns: string[]; rows: Json[][] }> {
    const limits = await this.#deps.limits();
    const problems = await this.validate(source, compiled, asker, true);
    if (problems.length > 0) { throw reject(400, 'QUERY_SOURCE_REFUSED', `${source.label} can't run this change: ${problems.join(' ')}`); }
    const planned = planQuery(compiled, args, [], this.pages);
    const connection = this.#connection(source);
    const timeout = limits.timeLimit * 1000;
    const written = await connection.peer.call('queryRun', {
      query: Json.parse(planned.def), params: Object.fromEntries(Object.entries(planned.bound).map(([name, value]) => [name, Json.parse(value)])), includeTotal: false, maxRows: DATA_QUERY_LIMITS.max, timeout, as: asOf(asker), writes: true,
    }, { signal: AbortSignal.any([connection.signal, AbortSignal.timeout(timeout + SOURCE_GRACE)]) });
    return { affected: written.affected ?? written.rows.length, columns: written.columns, rows: written.rows };
  }

  /** The schema hash of each type a compiled query reads, as a saved payload keeps them (`QueryPayload.types`). */
  hashes(on: QuerySource | RecordsEngine, compiled: CompiledQuery): Record<string, string> {
    const source = asSource(on);
    return Object.fromEntries(compiled.tables.flatMap((name) => { const type = source.types.get(name); return type === undefined ? [] : [[name, type.hash]]; }));
  }

  /** The types a saved query reads whose shape changed since it was saved (none for a query that kept no hashes). */
  staleTypes(on: QuerySource | RecordsEngine, payload: QueryPayload): string[] {
    const source = asSource(on);
    return Object.entries(payload.types ?? {}).filter(([name, hash]) => source.types.get(name)?.hash !== hash).map(([name]) => name);
  }

  /** A system source's connection now, or refused when it went away. */
  #connection(source: SystemSource): SystemConnection {
    const connection = this.#deps.link?.().connection(source.system, source.instance);
    if (connection?.features?.includes(QUERY_FEATURE) !== true) { throw reject(503, 'QUERY_SOURCE_GONE', `${source.label} isn't connected now: try again once it is`); }
    return connection;
  }

  /** The page sizes the hub data query reads with. */
  get pages(): PageLimits {
    return { page: DATA_QUERY_LIMITS.page, max: DATA_QUERY_LIMITS.max };
  }

  /** Some of a source's types as the `types` fn shows them with every detail (what the authoring agent loads). */
  typesText(source: QuerySource, names: readonly string[], fields?: readonly string[]): string {
    return renderTypes(typeEntriesOfSource(source), { budget: TYPES_BUDGET_DEFAULT, places: [], args: { types: [...names], ...(fields === undefined ? {} : { fields: [...fields] }) } }, source.kind === 'hub' ? 'record' : 'row').text;
  }

  /**
   * The SQL for a call (in the source's dialect for the hub's own data, the query's searches swapped for what the hub's
   * indexes found; for a system source, standard SQL to read: the source compiles its own).
   */
  plan(on: QuerySource | RecordsEngine, compiled: CompiledQuery, args: Readonly<Record<string, Json>>, sort: SortArg, found: Found = new Map()): CallPlan {
    const source = asSource(on);
    if (source.kind === 'system') { return planCall(compiled, READABLE_DIALECT, args, sort, this.pages); }
    return planCall(compiled, source.records.dialect, args, sort, this.pages, (def) => withSearches(def, found, source.records));
  }

  /**
   * Read a call's rows as a result table: refused when its estimated cost passes the admin's limit; the hub's own data
   * has its searches run on the hub's indexes first and its SQL read only, as the asker, stopped at the time limit; a
   * system source checks it (`queryValidate`) and runs it (`queryRun`) as the asker, within the time limit.
   */
  async read(on: QuerySource | RecordsEngine, compiled: CompiledQuery, args: Readonly<Record<string, Json>>, sort: SortArg, asker: DataAsker): Promise<{ table: ResultTable; plan: CallPlan }> {
    const source = asSource(on);
    const limits = await this.#deps.limits();
    const cost = source.engine.cost(compiled.query, undefined, { params: paramsOf(compiled, args) });
    if (cost.rows > limits.costLimit) {
      throw reject(400, 'DATA_QUERY_TOO_COSTLY', `this query would read about ${String(Math.round(cost.rows))} rows, over the ${String(limits.costLimit)} an admin allows: narrow it with filters on the types it reads, or join fewer types`);
    }
    if (source.kind === 'system') { return this.#readSystem(source, compiled, args, sort, asker, limits.timeLimit); }
    const engine = source.records;
    const port = this.#deps.store.dataQuery;
    if (port === undefined) { throw reject(501, 'DATA_QUERY_UNAVAILABLE', 'this hub\'s store can\'t run hub data queries yet'); }
    const found = await this.#searches(engine, compiled, args, asker);
    const plan = this.plan(engine, compiled, args, sort, found);
    const now = this.#deps.clock;
    const deadline = now() + limits.timeLimit * 1000;
    let read: { columns: string[]; rows: Json[][] };
    try {
      const run = () => port.read({ sql: plan.sql, params: plan.params }, { deadline, now, maxRows: plan.cap + 1 });
      // as the person (Postgres row-level security applies); a system outside a run is no person: it reads as the
      // hub, as its other reads do (the engine already keeps it to what it may read: all of its own types' records)
      read = await (readsAsHub(asker) ? run() : actingAs({ actor: asker.actor, admin: asker.access.admin }, run));
    } catch (error) {
      if (error instanceof StoreError && error.code === 'timeout') {
        throw reject(400, 'DATA_QUERY_TIMEOUT', `the query ran past the ${String(limits.timeLimit)} s an admin allows and was stopped: narrow it with filters, or read fewer types at once`);
      }
      if (error instanceof StoreError && error.code === 'not-a-read') { throw reject(400, 'DATA_QUERY_NOT_A_READ', error.message); }
      throw error;
    }
    return { table: refColumns(engine, compiled, recordsTable(engine, compiled, resultTable({ columns: read.columns, rows: read.rows.map((row) => row.map((cell) => Json.parse(cell))) }, compiled.columns, plan))), plan };
  }

  /** A system source's rows: its own check, then its run of the paged query, as the asker, within the time limit. */
  async #readSystem(source: SystemSource, compiled: CompiledQuery, args: Readonly<Record<string, Json>>, sort: SortArg, asker: DataAsker, timeLimit: number): Promise<{ table: ResultTable; plan: CallPlan }> {
    const problems = await this.validate(source, compiled, asker);
    if (problems.length > 0) { throw reject(400, 'QUERY_SOURCE_REFUSED', `${source.label} can't run this query: ${problems.join(' ')}`); }
    const planned = planQuery(compiled, args, sort, this.pages);
    const connection = this.#connection(source);
    const timeout = timeLimit * 1000;
    let read: { columns: string[]; rows: Json[][] };
    try {
      read = await connection.peer.call('queryRun', {
        query: Json.parse(planned.def), params: Object.fromEntries(Object.entries(planned.bound).map(([name, value]) => [name, Json.parse(value)])), includeTotal: planned.counted, maxRows: planned.cap + 1, timeout, as: asOf(asker),
      }, { signal: AbortSignal.any([connection.signal, AbortSignal.timeout(timeout + SOURCE_GRACE)]) });
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw reject(400, 'DATA_QUERY_TIMEOUT', `the query ran past the ${String(timeLimit)} s an admin allows and was stopped: narrow it with filters, or read fewer types at once`);
      }
      throw error;
    }
    const plan = this.plan(source, compiled, args, sort);
    return { table: resultTable(read, compiled.columns, plan), plan };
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
 * Each output column of a select that reads a declared ref field as it is (`board`, `tags`) says what it refers to, as
 * the Data page's record tables do: `ref` (a stored type), or `refHub` (a person, group, actor or resource), and
 * `refMany` for a list of ids, so its cells link to what they name.
 */
function refColumns(engine: RecordsEngine, compiled: CompiledQuery, table: ResultTable): ResultTable {
  if (compiled.def.kind !== 'select') { return table; }
  const aliases = sourceTypes(compiled.def, engine);
  const marks = compiled.def.fields.map((field) => {
    const read = FieldRead.safeParse(field.expr);
    if (!read.success) { return undefined; }
    const type = engine.types.get(aliases.get(read.data.source) ?? read.data.source);
    const declared = type?.stored.type.records.refs?.[read.data.field];
    if (declared === undefined) { return undefined; }
    return { ...(isRecordTarget(declared.to) ? { ref: declared.to } : { refHub: declared.to }), ...(declared.many === true ? { refMany: true as const } : {}) };
  });
  return { ...table, columns: table.columns.map((column, at) => ({ ...column, ...marks[at] })) };
}

/** A field read as it is: `<source>.<field>`. */
const FieldRead = z.object({ kind: z.literal('field-ref'), source: z.string(), field: z.string() });

/**
 * Rows as the hub data query gives them: a plain select of one type's records (its identity among the columns, no
 * grouping) says so (`records`), so each row opens and edits on the Data page and widgets draw them as records; its id
 * column refers to the type (`ref`).
 */
function recordsTable(engine: RecordsEngine, compiled: CompiledQuery, table: ResultTable): ResultTable {
  if (compiled.def.kind !== 'select' || (compiled.def.joins ?? []).length > 0 || compiled.def.from.kind !== 'type') { return table; }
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
