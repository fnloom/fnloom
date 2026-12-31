/**
 * The hub data query's fns ("Hub data query", `hub/records_*`), the same args and results as the database system's
 * query fns (`@fnloom/sdk/query`), and its fn kind `hub/records_query`:
 *
 * - `hub/records_types`: where data lives and what it looks like, under the budget (`DataQueryService.types`).
 * - `hub/records_get_query` / `hub/records_edit_query`: the shared authoring agent over the asker's engine, on the
 *   hub's models (charged to the run), finds or writes a saved query, keeps it as `hub/data.<name>` (owned by the
 *   run's person, private until shared, versioned) and runs it once.
 * - `hub/records_run_query`: run a saved query with args; refused as stale when a type it reads changed since it was
 *   written.
 * - `hub/records_drill_down`: the records behind one group of a grouped result.
 * - A saved query's own runs (kind `hub/records_query`) give its `ResultTable`.
 *
 * Every read is built from the run's person's engine (only the types they see; their own records of person-owned
 * types), so a saved query shared with someone else reads only what that person sees.
 */
import {
  argProblems, argsTypeOf, drillOf, GeneratedWrite, queryAuthoring, QueryAuthoring, QueryPayload, signatureOf, SortArg,
  type AuthoringSource, type GeneratedFnEntry, type GeneratedFnGroup, type GeneratedFnMade, type GeneratedFnsGenerateArgs, type GeneratedFnsList, type GeneratedFnsMade, type StaleSavedQuery, type CompiledQuery, type DraftTrial, type EditedQuery, type QueryAnswer, type QueryDraft, type QueryRun, type SavedQueryRef,
} from '@fnloom/sdk/query';
import type { z } from 'zod';
import { ginAs, hub, sampleArgs, wireType } from '@fnloom/sdk';
import { AuthoringError, hubAiOf, resultBlock } from '@fnloom/sdk/server';
import {
  FnDecl, Json, QualifiedName, RecordId, ResultTable, SystemName, qualify, splitName,
  type ActorId, type FnEffects, type GinTypeDef, type KindDescription, type ResultDrill, type RunInfo,
} from '@fnloom/core';
import { openScope, type AccessScope, type AccessService } from '../../access/index.ts';
import { HUB_WORK_ACTOR } from '../../execution/ai.ts';
import type { Catalog } from '../../catalog/index.ts';
import { itemVersionCount } from '../../catalog/versions.ts';
import { GatewayModelLink } from '../../boot/llm-fns.ts';
import type { AttachedPart } from '../../chat/index.ts';
import { fnError, RunRefused } from '../../execution/errors.ts';
import { InvalidArgs, type HubFnCtx, type HubFns } from '../../execution/executors.ts';
import type { LlmGateway } from '../../execution/index.ts';
import type { FnsServices } from '../../fns/index.ts';
import type { HubStore } from '../../store/index.ts';
import type { DataAsker } from '../index.ts';
import { KindUnreachable } from '../../link/describer.ts';
import type { DataQueryService, QuerySource, SourceType } from './service.ts';
import type { DataService } from '../index.ts';
import { canonicalJson } from '@fnloom/sdk';
import type { TableFn } from '@aeye/query';
import { legacyQueryName } from './migrate.ts';
import { generatedPayload, offeredFns, rebuiltFn, setPath, specsOf, toTableFnOp, typeHash, writeOf, writesOf, type SpecSet } from './generated.ts';

const HUB = SystemName.parse('hub');

/** The kind of every saved hub data query. */
export const DATA_QUERY_KIND = QualifiedName.parse('hub/records_query');

/** How many names a save tries when the one asked for is taken by a query that isn't the person's. */
const NAME_TRIES = 5;

/** Rows a clean draft's check shows the authoring agent. */
const DRAFT_ROWS = 5;

/** What the data query fns use, each looked up when a run arrives. */
export interface DataQueryFnDeps {
  readonly query: () => DataQueryService;
  readonly access: (actor: ActorId) => Promise<AccessScope>;
  readonly catalog: () => Pick<Catalog, 'fn' | 'declare'>;
  readonly sharing: () => Pick<AccessService, 'sharing' | 'own'>;
  readonly store: () => HubStore;
  /** Fns search, for the saved queries that may fit a request. */
  readonly fns: () => Pick<FnsServices, 'search'>;
  /** The LLM gateway the authoring agent calls models through, charged to its run. */
  readonly gateway: () => Pick<LlmGateway, 'forward'>;
  /** Attach rows to the run's answer for the person (a run in no chat has nowhere to show them). */
  readonly attach: (run: RunInfo['id'], part: AttachedPart) => Promise<void>;
  /** The hub's records, which a generated write changes with the record checks (never by a query). */
  readonly data: () => Pick<DataService, 'save' | 'get' | 'remove'>;
}

/** The run's person, as the data query reads. */
async function askerOf(deps: DataQueryFnDeps, ctx: HubFnCtx): Promise<DataAsker> {
  const run = ctx.request.run;
  return { actor: run.user.id, access: await deps.access(run.user.id), run: run.id, user: run.user };
}

/** The hub data query's worked examples, as the authoring agent's instructions show them. */
const EXAMPLES = [
  {
    request: 'open tasks per board, most first (after loading tasks.Task)',
    draft: {
      name: 'open_tasks_per_board', title: 'Open tasks per board', description: 'How many tasks.Task records with state open each board has, most first.', sorters: ['tasks'],
      query: {
        kind: 'select',
        fields: [
          { expr: { kind: 'field-ref', source: 'tasks.Task', field: 'board' }, as: 'board' },
          { expr: { kind: 'aggregate', function: 'count', args: {} }, as: 'tasks' },
        ],
        from: { kind: 'type', type: 'tasks.Task' },
        where: [{ kind: 'comparison', op: '=', left: { kind: 'field-ref', source: 'tasks.Task', field: 'state' }, right: { kind: 'param', name: 'state' } }],
        groupBy: [{ kind: 'field-ref', source: 'tasks.Task', field: 'board' }],
        order: [{ expr: { kind: 'output', name: 'tasks' }, dir: 'desc' }],
      },
      args: { state: 'open' },
    },
  },
  {
    request: 'tasks due in December 2026, soonest first: due is the date asked about, not created or scheduled (after loading tasks.Task)',
    draft: {
      name: 'tasks_due_between', title: 'Tasks due between two days', description: 'tasks.Task records whose due is from a start day to an end day, soonest due first.', sorters: ['due', 'title'],
      query: {
        kind: 'select',
        fields: [
          { expr: { kind: 'field-ref', source: 'tasks.Task', field: 'id' }, as: 'id' },
          { expr: { kind: 'field-ref', source: 'tasks.Task', field: 'title' }, as: 'title' },
          { expr: { kind: 'field-ref', source: 'tasks.Task', field: 'due' }, as: 'due' },
        ],
        from: { kind: 'type', type: 'tasks.Task' },
        where: [{ kind: 'between', value: { kind: 'field-ref', source: 'tasks.Task', field: 'due' }, lower: { kind: 'param', name: 'from' }, upper: { kind: 'param', name: 'to' } }],
        order: [{ expr: { kind: 'field-ref', source: 'tasks.Task', field: 'due' }, dir: 'asc' }],
      },
      args: { from: '2026-12-01', to: '2026-12-31' },
    },
  },
];

/** A saved hub data query as the catalog keeps it: its fn, version, payload and owner. */
interface SavedHubQuery {
  readonly fn: QualifiedName;
  readonly version: number;
  readonly payload: QueryPayload;
}

/** The run's sort and page from a call's args, and its param values. */
function callArgs(args: Json): { values: Record<string, Json>; sort: SortArg } {
  const values: Record<string, Json> = {};
  const given = typeof args === 'object' && args !== null && !Array.isArray(args) ? args : {};
  for (const [key, value] of Object.entries(given)) { if (key !== 'sort') { values[key] = value; } }
  const sort = SortArg.safeParse(given['sort']);
  return { values, sort: sort.success ? sort.data : [] };
}

/** The data query fns' work, over their deps. */
/** A saved query's local name prefix by its source: `data.` for the hub's data, `<system>_<instance>.` for a system source. */
function localPrefix(source: QuerySource): string {
  return source.kind === 'hub' ? 'data.' : `${source.system}_${source.instance}.`;
}

/** The source a run reports: its name, label, and dialect when the hub runs it itself. */
function sourceInfo(source: QuerySource): QueryRun['source'] {
  return source.kind === 'hub' ? { source: source.key, label: 'Hub data', dialect: source.records.dialectName } : { source: source.key, label: source.label };
}

/** A saved query ready to run: its payload as it runs now, and, for a generated write, the fn it is. */
export interface Prepared {
  readonly payload: QueryPayload;
  readonly write?: TableFn;
}

/** A source's types as tables, for its generated fns. */
function specsOfSource(source: QuerySource): SpecSet {
  return specsOf([...source.types.values()].map((type) => type.generating));
}

/** A type's identity field (the one its records are found by). */
function identityOf(def: { readonly identity?: string | string[] | undefined }): string {
  return (Array.isArray(def.identity) ? def.identity[0] : def.identity) ?? 'id';
}

/** One fn a type offers: what it is, its payload, the fn it is saved as, and its args (or why it isn't offered here). */
type OfferedFn = { readonly fn: TableFn; readonly payload: QueryPayload; readonly name: QualifiedName } & ({ readonly args: GinTypeDef } | { readonly problem: string });

/**
 * A saved query's payload as it runs now: a generated one is rebuilt from its op over the source's types as they are
 * (a change to the type reaches it at once; `hub/records_fns_generate` saves the new version), keeping its own
 * description; any other is as it was saved (`staleTypes` says when its types changed).
 */
export function prepareSaved(source: QuerySource, saved: { readonly fn: string; readonly payload: QueryPayload }, pages: { readonly page: number; readonly max: number }): Prepared | { problem: string } {
  const generated = saved.payload.generated;
  if (generated === undefined) { return { payload: saved.payload }; }
  const set = specsOfSource(source);
  const fn = rebuiltFn(toTableFnOp(generated.op), set, pages);
  if ('problem' in fn) {
    return { problem: `${saved.fn} was generated for an older shape of ${generated.op.table} and can't be rebuilt for it as it is now: ${fn.problem} See its fns now with hub/records_fns_available.` };
  }
  const payload: QueryPayload = { ...generatedPayload(source.key, fn, set, typeHash(fn.table, set), {}), description: saved.payload.description };
  return writesOf(fn.kind) ? { payload, write: fn } : { payload };
}

/** The data query fns' work, over their deps. */
export class DataQueryFns {
  readonly #deps: DataQueryFnDeps;

  constructor(deps: DataQueryFnDeps) {
    this.#deps = deps;
  }

  /** A saved hub data query the asker may see, or why not. */
  async saved(name: string, asker: DataAsker): Promise<SavedHubQuery | { problem: string }> {
    const parsed = QualifiedName.safeParse(name.trim());
    let fn = parsed.success ? await this.#deps.catalog().fn(parsed.data) : undefined;
    // a database system's saved query by its old name: its hub copy (`migrate.ts`)
    const moved = fn?.decl.kind === DATA_QUERY_KIND ? undefined : legacyQueryName(name);
    if (moved !== undefined) { fn = await this.#deps.catalog().fn(moved) ?? fn; }
    if (fn === undefined || !asker.access.seesFn(fn) || fn.decl.kind !== DATA_QUERY_KIND) { return { problem: `${name} is not a saved hub data query you may use.` }; }
    const payload = QueryPayload.safeParse(fn.decl.payload);
    if (!payload.success) { return { problem: `${name}'s saved query can't be read.` }; }
    return { fn: fn.name, version: Math.max(1, await itemVersionCount(this.#deps.store(), fn.system, 'fns', fn.name)), payload: payload.data };
  }

  /** The source a saved query reads, as the asker sees it now, or why it can't be read. */
  async #sourceOf(saved: SavedHubQuery, asker: DataAsker): Promise<QuerySource> {
    const source = await this.#deps.query().sourceFor(asker, saved.payload.source);
    if (source === undefined) { throw new InvalidArgs(`${saved.fn} reads ${saved.payload.source}, which you can't query now (not connected, or not yours to read).`); }
    return source;
  }

  /**
   * A saved query checked against its source's types now: compiled, or why it can't run (stale included). A generated
   * one is rebuilt from its op over the types as they are first (it never goes stale; one whose op no longer fits
   * says so); a generated write isn't a read, and is refused here (`runKind` runs it).
   */
  #ready(source: QuerySource, saved: SavedHubQuery): { compiled: CompiledQuery; payload: QueryPayload } | { problem: string } {
    const query = this.#deps.query();
    const prepared = this.prepare(source, saved);
    if ('problem' in prepared) { return prepared; }
    if (prepared.write !== undefined) { return { problem: `${saved.fn} changes data: call it by its own name (it isn't a read for hub/records_run_query or drill-down).` }; }
    const payload = prepared.payload;
    const compiled = query.compile(source, payload);
    const stale = query.staleTypes(source, payload);
    if (!('query' in compiled) || stale.length > 0) {
      const why = 'query' in compiled ? `the types it reads changed since it was written (${stale.join(', ')})` : compiled.problems.join(' ');
      return { problem: `The saved query ${saved.fn} is stale: ${why}. See the types now with hub/records_types and change it with hub/records_edit_query.` };
    }
    return { compiled, payload };
  }

  /** The `drill` a grouped read's result carries: `hub/records_drill_down` with the fn and the params it ran with. */
  #drill(compiled: CompiledQuery, fn: QualifiedName, values: Readonly<Record<string, Json>>): ResultDrill | undefined {
    const drill = drillOf(compiled);
    if (drill === undefined) { return undefined; }
    const params: Record<string, Json> = {};
    for (const param of compiled.params) {
      const value = values[param.name];
      if (value !== undefined) { params[param.name] = value; }
    }
    return { fn: hub.fns.records_drill_down.name, args: { fn, args: params }, keys: drill.keys.map((key) => key.column) };
  }

  /** Run a saved query as the asker: its table (with how its groups drill), or why it can't. */
  async runSaved(saved: SavedHubQuery, args: Json, asker: DataAsker): Promise<{ table: ResultTable; run: QueryRun }> {
    const query = this.#deps.query();
    const source = await this.#sourceOf(saved, asker);
    const ready = this.#ready(source, saved);
    if ('problem' in ready) { throw new InvalidArgs(ready.problem); }
    const { compiled, payload } = ready;
    const argsType = argsTypeOf(compiled, payload.sorters, query.pages, payload.optional);
    const called = { name: saved.fn, signature: signatureOf(saved.fn, argsType) };
    const problems = argProblems(argsType, args);
    if (problems.length > 0) { throw new InvalidArgs(`The args don't fit ${called.signature}: ${problems.join('; ')}`); }
    const { values, sort } = callArgs(args);
    const { table, plan } = await query.read(source, compiled, values, sort, asker);
    const drill = this.#drill(compiled, saved.fn, values);
    return {
      table: drill === undefined ? table : { ...table, drill },
      run: {
        source: sourceInfo(source), fn: called,
        query: { sql: plan.sql, structured: Json.parse(compiled.def), params: plan.bound, writes: false },
        ...(compiled.notes.length === 0 ? {} : { notes: [...compiled.notes] }),
      },
    };
  }

  /**
   * A saved query's payload as it runs now: a generated one rebuilt from its op over the types as they are (a write
   * also gives the fn it is, run through the record checks or the source's own write); any other as it was saved.
   */
  prepare(source: QuerySource, saved: Pick<SavedHubQuery, 'fn' | 'payload'>): Prepared | { problem: string } {
    return prepareSaved(source, saved, this.#deps.query().pages);
  }

  /** A saved query's own run (its fn called by name, or as a widget's source): a read's table, or a write's outcome. */
  async runKind(saved: SavedHubQuery, args: Json, asker: DataAsker): Promise<Json> {
    const source = await this.#sourceOf(saved, asker);
    const prepared = this.prepare(source, saved);
    if ('problem' in prepared) { throw new InvalidArgs(prepared.problem); }
    if (prepared.write === undefined) { return Json.parse((await this.runSaved(saved, args, asker)).table); }
    return Json.parse(await this.#write(source, saved.fn, prepared.payload, prepared.write, args, asker));
  }

  /** Run a generated write: the hub's records through their checks, a source system's rows by its own write. */
  async #write(source: QuerySource, fn: QualifiedName, payload: QueryPayload, generated: TableFn, args: Json, asker: DataAsker): Promise<GeneratedWrite> {
    const given = typeof args === 'object' && args !== null && !Array.isArray(args) ? args : {};
    if (source.kind === 'hub') {
      const problems = argProblems(generated.args, args);
      if (problems.length > 0) { throw new InvalidArgs(`The args don't fit ${signatureOf(fn, generated.args)}: ${problems.join('; ')}`); }
      return this.#writeRecords(source, generated, given, asker);
    }
    const query = this.#deps.query();
    const compiled = query.compile(source, payload, { writes: true });
    if (!('query' in compiled)) { throw new InvalidArgs(`${fn} no longer fits ${source.label}: ${compiled.problems.join(' ')}`); }
    const argsType = argsTypeOf(compiled, payload.sorters, query.pages, payload.optional);
    const problems = argProblems(argsType, args);
    if (problems.length > 0) { throw new InvalidArgs(`The args don't fit ${signatureOf(fn, argsType)}: ${problems.join('; ')}`); }
    const written = await query.write(source, compiled, callArgs(args).values, asker);
    return { shown: `${String(written.affected)} ${written.affected === 1 ? 'row' : 'rows'} changed in ${source.label}.`, affected: written.affected };
  }

  /** A generated write of one record of the hub's data, as hub/record_save and hub/record_remove do it, with their checks. */
  async #writeRecords(source: Extract<QuerySource, { kind: 'hub' }>, fn: TableFn, args: Readonly<Record<string, Json>>, asker: DataAsker): Promise<GeneratedWrite> {
    const type = source.records.types.get(fn.table);
    if (type === undefined) { throw new InvalidArgs(`${fn.table} is not a type you may see.`); }
    const write = writeOf(fn.query, identityOf(type.def));
    if (write === undefined) { throw new RunRefused(fnError('caller', `${fn.name} isn't a change the hub's records take one at a time.`)); }
    const qualified = type.stored.type.name;
    const data = this.#deps.data();
    const run = asker.run === undefined ? {} : { run: asker.run };
    // each field an arg gives (a left-out or empty one keeps its value)
    const fill = (base: Record<string, Json>, fields: ReadonlyMap<string, string>): { value: Record<string, Json>; set: number } => {
      let value = base;
      let set = 0;
      for (const [field, param] of fields) {
        const given = args[param];
        if (given === undefined || given === null) { continue; }
        value = setPath(value, field, given);
        set += 1;
      }
      return { value, set };
    };
    const idOf = (param: string): RecordId => {
      const id = RecordId.safeParse(args[param]);
      if (!id.success) { throw new InvalidArgs([{ path: param, message: `${param} must be the id of a ${qualified} record.` }]); }
      return id.data;
    };
    switch (write.kind) {
      case 'create': {
        const record = await data.save({ type: qualified, value: fill({}, write.fields).value, ...run }, asker);
        return { shown: `Added ${record.title === '' ? record.id : `"${record.title}"`} to ${qualified}.`, affected: 1, ids: [record.id] };
      }
      case 'update': {
        const id = idOf(write.id);
        const current = await data.get({ type: qualified, id, ...run }, asker);
        if (current === undefined) { throw new InvalidArgs([{ path: write.id, message: `There is no ${qualified} record ${id} you may see.` }]); }
        const base = typeof current.value === 'object' && current.value !== null && !Array.isArray(current.value) ? current.value : {};
        const { value, set } = fill(base, write.fields);
        if (set === 0) { return { shown: `Nothing to change in ${id}: no field was given.`, affected: 0, ids: [id] }; }
        const record = await data.save({ type: qualified, id, value, expect: current.version, ...run }, asker);
        return { shown: `Changed ${record.title === '' ? record.id : `"${record.title}"`} (${qualified}).`, affected: 1, ids: [record.id] };
      }
      case 'remove': {
        const id = idOf(write.id);
        const removed = await data.remove({ type: qualified, id, ...run }, asker);
        return { shown: removed ? `Removed ${id} from ${qualified}.` : `There was no ${qualified} record ${id} to remove.`, affected: removed ? 1 : 0, ids: removed ? [id] : [] };
      }
    }
  }

  /** The source and type a generated fns call is about: the source named, else the one source that has the type. */
  async #target(asker: DataAsker, type: string, named: string | undefined): Promise<{ source: QuerySource; type: SourceType }> {
    const query = this.#deps.query();
    const wanted = type.trim();
    const matches = (one: SourceType): boolean => one.name === wanted || one.qualified === wanted || one.name === wanted.replace('/', '.');
    const sources = named === undefined ? await query.sources(asker) : await query.sourceFor(asker, named).then((one) => (one === undefined ? [] : [one]));
    if (named !== undefined && sources.length === 0) { throw new InvalidArgs([{ path: 'source', message: `There is no source ${named} you may query. hub/records_types (no args) shows where the data lives.` }]); }
    const found = sources.flatMap((source) => [...source.types.values()].filter(matches).map((one) => ({ source, type: one })));
    const [only, ...others] = found;
    if (only === undefined) { throw new InvalidArgs([{ path: 'type', message: `There is no type ${wanted} you may see${named === undefined ? '' : ` in ${named}`}. hub/records_types shows the types and their names.` }]); }
    if (others.length > 0) { throw new InvalidArgs([{ path: 'source', message: `${wanted} is in more than one source: say which (${found.map((one) => one.source.key).join(', ')}).` }]); }
    return only;
  }

  /** A generated fn checked against its source: its args, or why it isn't offered here (a source that only reads takes no writes). */
  async #checked(source: QuerySource, fn: TableFn, payload: QueryPayload, asker: DataAsker, writable: { ok?: boolean; why?: string }): Promise<{ args: GinTypeDef } | { problem: string }> {
    const query = this.#deps.query();
    if (!writesOf(fn.kind)) {
      const compiled = query.compile(source, payload);
      return 'query' in compiled ? { args: argsTypeOf(compiled, payload.sorters, query.pages, payload.optional) } : { problem: `${fn.name} doesn't check here: ${compiled.problems.join(' ')}` };
    }
    if (source.kind === 'hub') {
      const type = source.records.types.get(fn.table);
      return type !== undefined && writeOf(fn.query, identityOf(type.def)) !== undefined ? { args: fn.args } : { problem: `${fn.name} changes records by conditions; the hub's records change one at a time.` };
    }
    const compiled = query.compile(source, payload, { writes: true });
    if (!('query' in compiled)) { return { problem: `${fn.name} doesn't check here: ${compiled.problems.join(' ')}` }; }
    if (writable.ok === undefined) {
      // asked once per listing: whether the source takes writes at all (a read-only database doesn't)
      const problems = await query.validate(source, compiled, asker, true).catch((error: unknown) => [error instanceof Error ? error.message : String(error)]);
      writable.ok = problems.length === 0;
      writable.why = problems.join(' ');
    }
    if (!writable.ok) { return { problem: `${fn.name} changes rows, and ${source.label} doesn't take changes now: ${writable.why ?? ''}`.trim() }; }
    return { args: argsTypeOf(compiled, payload.sorters, query.pages, payload.optional) };
  }

  /** A type's offered fns, each with its payload, args and the fn it is saved as, or why it isn't offered here. */
  async #offered(source: QuerySource, type: SourceType, asker: DataAsker): Promise<{ set: SpecSet; hash: string; more: number; fns: OfferedFn[] }> {
    const query = this.#deps.query();
    const set = specsOfSource(source);
    const hash = typeHash(type.name, set);
    const listed = offeredFns(type.name, set, query.pages);
    const writable: { ok?: boolean; why?: string } = {};
    const fns: OfferedFn[] = [];
    for (const fn of listed.fns) {
      const payload = generatedPayload(source.key, fn, set, hash, {});
      const checked = await this.#checked(source, fn, payload, asker, writable);
      fns.push({ fn, payload, name: qualify(HUB, `${localPrefix(source)}${type.name}_${fn.name}`), ...checked });
    }
    return { set, hash, more: listed.more, fns };
  }

  /** `hub/records_fns_available`: a type's fns by group, each marked as it stands in the hub, and the saved queries over it gone stale. */
  async fnsAvailable(args: { type: string; source?: string | undefined }, ctx: HubFnCtx): Promise<GeneratedFnsList> {
    const asker = await askerOf(this.#deps, ctx);
    const { source, type } = await this.#target(asker, args.type, args.source);
    const offered = await this.#offered(source, type, asker);
    const groups: GeneratedFnGroup[] = [];
    for (const one of offered.fns) {
      if ('problem' in one) { continue; }
      const entry: GeneratedFnEntry = {
        name: one.fn.name, fn: one.name, about: one.fn.about, signature: signatureOf(one.name, one.args), mode: one.fn.mode,
        ...await this.#state(one.name, offered.hash),
      };
      const group = groups.find((known) => known.group === one.fn.group);
      if (group === undefined) { groups.push({ group: one.fn.group, fns: [entry] }); } else { group.fns.push(entry); }
    }
    return { source: source.key, type: type.name, hash: offered.hash, groups, more: offered.more, stale: await this.#staleSaved(source, type, asker) };
  }

  /** How a generated fn stands: not made, made for the type as it is, or for an older shape of it. */
  async #state(name: QualifiedName, hash: string): Promise<{ state: 'new' | 'current' | 'stale'; version?: number }> {
    const existing = await this.#deps.catalog().fn(name);
    if (existing === undefined) { return { state: 'new' }; }
    const payload = QueryPayload.safeParse(existing.decl.payload);
    const version = Math.max(1, await itemVersionCount(this.#deps.store(), HUB, 'fns', name));
    return { state: payload.success && payload.data.generated?.hash === hash ? 'current' : 'stale', version };
  }

  /** The saved queries (written, not generated) that read a type and no longer fit it: each is to be changed with edit_query. */
  async #staleSaved(source: QuerySource, type: SourceType, asker: DataAsker): Promise<StaleSavedQuery[]> {
    const page = await this.#deps.fns().search.search(
      { kinds: [DATA_QUERY_KIND], items: ['fn'], available: false, limit: 50, types: { reads: [type.qualified] } },
      { actor: asker.actor, access: asker.access, forModel: true, ...(asker.run === undefined ? {} : { run: asker.run }) },
    );
    const stale: StaleSavedQuery[] = [];
    for (const hit of page.items) {
      if (hit.item !== 'fn') { continue; }
      const saved = await this.saved(hit.name, asker);
      if ('problem' in saved || saved.payload.generated !== undefined || saved.payload.source !== source.key) { continue; }
      const ready = this.#ready(source, saved);
      if ('problem' in ready) { stale.push({ fn: saved.fn, why: ready.problem }); }
    }
    return stale;
  }

  /** `hub/records_fns_generate`: make or bring up to date a type's generated fns (every one it offers when none are named). */
  async fnsGenerate(args: GeneratedFnsGenerateArgs, ctx: HubFnCtx): Promise<GeneratedFnsMade> {
    const asker = await askerOf(this.#deps, ctx);
    const person = ctx.request.run.user;
    const query = this.#deps.query();
    const { source, type } = await this.#target(asker, args.type, args.source);
    const offered = await this.#offered(source, type, asker);
    const names = args.names ?? offered.fns.flatMap((one) => ('problem' in one ? [] : [one.fn.name]));
    const made: GeneratedFnMade[] = [];
    const skipped: { name: string; why: string }[] = [];
    for (const name of new Set(names)) {
      let one = offered.fns.find((known) => known.fn.name === name);
      if (one === undefined) { skipped.push({ name, why: `${type.name} offers no fn ${name}: use the names hub/records_fns_available lists.` }); continue; }
      if (one.fn.kind === 'selectPage' && args.derived !== undefined && args.derived.length > 0) {
        const fn = rebuiltFn({ ...one.fn.op, derived: args.derived }, offered.set, query.pages);
        if ('problem' in fn) { skipped.push({ name, why: fn.problem }); continue; }
        const payload = generatedPayload(source.key, fn, offered.set, offered.hash, {});
        one = { fn, payload, name: one.name, ...await this.#checked(source, fn, payload, asker, {}) };
      }
      if ('problem' in one) { skipped.push({ name, why: one.problem }); continue; }
      const saved = await this.#saveGenerated(source, type, one, person);
      if ('why' in saved) { skipped.push({ name, why: saved.why }); } else { made.push(saved); }
    }
    return { source: source.key, type: type.name, fns: made, ...(skipped.length === 0 ? {} : { skipped }) };
  }

  /** Keep one generated fn: unchanged when its payload is the same; a new version when it changed; anyone may use it. */
  async #saveGenerated(source: QuerySource, type: SourceType, one: OfferedFn & { args: GinTypeDef }, person: { readonly id: ActorId }): Promise<GeneratedFnMade | { why: string }> {
    const catalog = this.#deps.catalog();
    const name = one.name;
    const signature = signatureOf(name, one.args);
    const existing = await catalog.fn(name);
    if (existing !== undefined) {
      const stored = QueryPayload.safeParse(existing.decl.payload);
      if (existing.decl.kind !== DATA_QUERY_KIND || !stored.success || stored.data.generated === undefined) { return { why: `${name} is taken by a query that wasn't generated.` }; }
      if (canonicalJson(existing.decl.payload ?? null) === canonicalJson(Json.parse(one.payload))) {
        return { fn: name, signature, version: Math.max(1, await itemVersionCount(this.#deps.store(), HUB, 'fns', name)), status: 'unchanged' };
      }
    }
    const fn = one.fn;
    const writes = writesOf(fn.kind);
    const where = source.kind === 'hub' ? 'the hub\'s data' : source.label;
    const paging = fn.list ? ' Page with limit and offset; you get the columns, counts and first rows, and a person watching the chat is shown the rows too.' : '';
    const optional = fn.optional.length === 0 ? '' : ` Leave out ${fn.optional.join(', ')} for no filter (or, in a change, to keep the value).`;
    const changes = !writes ? '' : source.kind === 'hub'
      ? ` It ${fn.mode === 'delete' ? 'removes' : 'saves'} one ${type.qualified} record with the checks hub/record_save and hub/record_remove make.`
      : ` It ${fn.mode === 'delete' ? 'deletes' : 'changes'} rows: every run waits for the person to approve it.`;
    const base = sampleArgs(one.args);
    const decl = FnDecl.parse({
      name: splitName(name).local, description: writes && source.kind !== 'hub' ? `${fn.about} (Writes: waits for approval.)` : fn.about,
      instructions: `${fn.about} Generated from ${type.qualified} in ${where}; call it as ${signature}.${optional}${paging}${changes}`,
      kind: DATA_QUERY_KIND, payload: Json.parse(one.payload), args: one.args,
      returns: wireType(writes ? ginAs(GeneratedWrite) : ginAs(ResultTable)), deps: [], handlers: {}, progress: { type: 'none' },
      operations: { cancel: true, pause: false, undo: false, background: false }, display: 'card', limits: {}, visibility: 'both',
      tags: ['data', 'query', 'generated', writes ? 'write' : 'read'],
      examples: [{ args: base, note: Object.keys(base).length === 0 ? 'Every arg may be left out.' : 'Sample values: use real ones.' }],
    } satisfies z.input<typeof FnDecl>);
    const report = await catalog.declare(HUB, decl, person.id);
    const refused = report.refused[0];
    if (refused !== undefined) { return { why: refused.problems.join('; ') || `${name} was refused` }; }
    // generated fns are the same for everyone, and each run reads (and writes) only as the person who calls it
    if (existing === undefined) { await this.#deps.sharing().own({ kind: 'fn', fn: name }, person.id, { visibility: 'public', with: [] }); }
    const version = Math.max(1, await itemVersionCount(this.#deps.store(), HUB, 'fns', name));
    return { fn: name, signature, version, status: existing === undefined ? 'created' : 'updated' };
  }

  /** `hub/records_run_query`: the run's answer, the rows attached for the person and summed up for the model. */
  async runQuery(fn: string, args: Json, ctx: HubFnCtx): Promise<QueryRun> {
    const asker = await askerOf(this.#deps, ctx);
    const saved = await this.saved(fn, asker);
    if ('problem' in saved) { throw new InvalidArgs([{ path: 'fn', message: saved.problem }]); }
    const { table, run } = await this.runSaved(saved, args, asker);
    return { ...run, result: await this.#shown(table, run, args, ctx) };
  }

  /** Attach rows for the person (when the run has a chat to show them in) and give the model its block. */
  async #shown(table: ResultTable, run: QueryRun, args: Json, ctx: HubFnCtx): Promise<QueryRun['result']> {
    const info = ctx.request.run;
    await this.#deps.attach(info.id, { type: 'attachment', attachment: QualifiedName.parse('hub/result'), data: Json.parse(table), title: run.fn.name, run: info.id }).catch(() => undefined);
    const given = typeof args === 'object' && args !== null && !Array.isArray(args) ? args : {};
    return resultBlock(table, { fn: run.fn, args: given, watched: info.watched === true });
  }

  /** `hub/records_drill_down`: the rows behind one group of a saved grouped read, a page at a time. */
  async drill(args: { fn: string; args?: Record<string, Json> | undefined; group: Record<string, Json>; limit?: number | undefined; offset?: number | undefined }, ctx: HubFnCtx): Promise<ResultTable> {
    const asker = await askerOf(this.#deps, ctx);
    const saved = await this.saved(args.fn, asker);
    if ('problem' in saved) { throw new InvalidArgs([{ path: 'fn', message: saved.problem }]); }
    const query = this.#deps.query();
    const source = await this.#sourceOf(saved, asker);
    const ready = this.#ready(source, saved);
    if ('problem' in ready) { throw new InvalidArgs(ready.problem); }
    const { compiled, payload } = ready;
    const given = Json.parse({ ...args.args });
    const problems = argProblems(argsTypeOf(compiled, payload.sorters, query.pages, payload.optional), given);
    if (problems.length > 0) { throw new InvalidArgs(`The args don't fit ${saved.fn}: ${problems.join('; ')}`); }
    const drill = drillOf(compiled);
    if (drill === undefined) { throw new InvalidArgs(`${saved.fn} can't be drilled into: its query doesn't group rows in a way that un-ravels.`); }
    const { values } = callArgs(given);
    const bound: Record<string, Json> = {};
    for (const param of compiled.params) {
      const value = values[param.name];
      if (value !== undefined) { bound[param.name] = value; }
    }
    for (const key of drill.keys) {
      const value = args.group[key.column];
      if (value === undefined || value === null || Array.isArray(value)) { throw new InvalidArgs(`The group has no value for ${key.column} to drill into.`); }
      bound[key.param] = value;
    }
    const drilled = query.compile(source, { query: Json.parse(drill.def) });
    if (!('query' in drilled)) { throw new RunRefused(fnError('caller', `The rows behind that group can't be read: ${drilled.problems.join(' ')}`)); }
    const page = { ...(args.limit === undefined ? {} : { limit: args.limit }), ...(args.offset === undefined ? {} : { offset: args.offset }) };
    return (await query.read(source, drilled, { ...bound, ...page }, [], asker)).table;
  }

  /** The authoring agent's source: one query source as the asker sees it, their saved queries, checks and saves as them. */
  #source(source: QuerySource, asker: DataAsker, person: { readonly id: ActorId; readonly role: string; readonly name: string }): AuthoringSource {
    const query = this.#deps.query();
    return {
      source: source.key, label: source.kind === 'hub' ? 'the hub\'s data' : `${source.label} (source ${source.key})`, writes: false, teachesWrites: false,
      engine: source.engine, examples: source.kind === 'hub' ? EXAMPLES : [],
      typeLines: () => [...source.types.values()].map((type) => `${type.name} (${type.description})`),
      describeTypes: (names, fields) => query.typesText(source, names, fields),
      findSaved: async (text) => {
        const page = await this.#deps.fns().search.search({ text, kinds: [DATA_QUERY_KIND], items: ['fn'], available: false, limit: 6 }, { actor: asker.actor, access: asker.access, forModel: true, ...(asker.run === undefined ? {} : { run: asker.run }) });
        const hits = page.items.flatMap((hit) => (hit.item === 'fn' ? [{ name: QualifiedName.parse(hit.name), description: hit.description }] : []));
        // only this source's saved queries, each with its args alone: every saved query returns the same result table,
        // and its full return type (over a thousand characters) buried the description the agent matches the request on
        const ours = hits.filter((hit) => splitName(hit.name).local.startsWith(localPrefix(source)));
        const catalog = this.#deps.catalog();
        return Promise.all(ours.map(async (hit) => {
          const decl = (await catalog.fn(hit.name))?.decl;
          return { name: hit.name, description: hit.description, ...(decl === undefined ? {} : { signature: signatureOf(hit.name, decl.args) }) };
        }));
      },
      saved: async (fn) => {
        const saved = await this.saved(fn, asker);
        if ('problem' in saved) { return saved; }
        return saved.payload.source === source.key ? { fn: saved.fn, version: saved.version, payload: saved.payload } : { problem: `${fn} reads ${saved.payload.source}, not ${source.key}.` };
      },
      compile: (payload) => query.compile(source, payload),
      tryDraft: (draft, args, rows) => this.#tryDraft(source, draft, args, rows, asker),
      save: (draft, extra) => this.#save(source, draft, extra, person),
    };
  }

  /** Check a draft with this request's args (the hub's check, then its source's), and read its first rows when clean. */
  async #tryDraft(source: QuerySource, draft: QueryDraft, args: Readonly<Record<string, Json>>, rows: number, asker: DataAsker): Promise<DraftTrial> {
    const query = this.#deps.query();
    const compiled = query.compile(source, { query: draft.query });
    if (!('query' in compiled)) { return { check: { ok: false, problems: compiled.problems } }; }
    const fn = qualify(HUB, `${localPrefix(source)}${draft.name}`);
    const argsType = argsTypeOf(compiled, draft.sorters ?? [], query.pages);
    const base = {
      sql: query.plan(source, compiled, {}, []).sql, signature: signatureOf(fn, argsType), writes: false,
      ...(compiled.notes.length === 0 ? {} : { notes: [...compiled.notes] }),
    };
    const refused = await query.validate(source, compiled, asker);
    if (refused.length > 0) { return { check: { ok: false, problems: refused, ...base } }; }
    const problems = argProblems(argsType, Json.parse({ ...args }));
    if (problems.length > 0) { return { check: { ok: false, problems: problems.map((problem) => `The args for this request: ${problem}`), ...base } }; }
    const { values, sort } = callArgs(Json.parse({ ...args }));
    try {
      const { table } = await query.read(source, compiled, compiled.list ? { ...values, limit: rows, offset: 0 } : values, sort, asker);
      const sample = table.rows.slice(0, rows).map((row) => Object.fromEntries(table.columns.map((column, at) => [column.name, row[at] ?? null])));
      return { check: { ok: true, problems: [], ...base }, sample };
    } catch (error) {
      return { check: { ok: false, problems: [error instanceof Error ? error.message : String(error)], ...base } };
    }
  }

  /** Keep a checked draft as the person's `hub/<prefix><name>` fn (a taken name that isn't theirs gets the next free one). */
  async #save(source: QuerySource, draft: QueryDraft, extra: { args: Readonly<Record<string, Json>>; askedFor: string; replace?: boolean }, person: { readonly id: ActorId; readonly role: string; readonly name: string }): Promise<SavedQueryRef | { invalid: string }> {
    const query = this.#deps.query();
    const compiled = query.compile(source, { query: draft.query });
    if (!('query' in compiled)) { return { invalid: `The draft doesn't run here: ${compiled.problems.join(' ')} Fix the draft first.` }; }
    const sorters = (draft.sorters ?? []).filter((name) => compiled.columns.some((column) => column.name === name));
    const payload: QueryPayload = { source: source.key, description: draft.description, query: Json.parse(compiled.def), sorters, list: compiled.list, types: query.hashes(source, compiled) };
    const args = argsTypeOf(compiled, sorters, query.pages);
    const catalog = this.#deps.catalog();
    const sharing = this.#deps.sharing();
    const where = source.kind === 'hub' ? 'the hub\'s data' : source.label;
    for (let attempt = 0; attempt < NAME_TRIES; attempt += 1) {
      const local = `${localPrefix(source)}${attempt === 0 ? draft.name : `${draft.name}_${String(attempt + 1)}`}`;
      const name = qualify(HUB, local);
      const existing = await catalog.fn(name);
      if (existing !== undefined) {
        const { owner } = await sharing.sharing({ kind: 'fn', fn: name });
        const theirs = existing.decl.kind === DATA_QUERY_KIND && (owner === person.id || person.role === 'admin');
        if (extra.replace === true && !theirs) { return { invalid: `${name} is not ${person.name}'s to change.` }; }
        if (extra.replace !== true) { continue; }
      }
      const decl = FnDecl.parse({
        name: local, description: draft.description, instructions: `${draft.title}, over ${where}. You get the columns, counts and first rows; a person watching the chat is shown the rows too. Page with limit and offset.`,
        kind: DATA_QUERY_KIND, payload: Json.parse(payload), args, returns: wireType(ginAs(ResultTable)), deps: [], handlers: {}, progress: { type: 'none' },
        operations: { cancel: true, pause: false, undo: false, background: false }, display: 'card', limits: {}, visibility: 'both', tags: ['data', 'query', 'read'],
        examples: [{ args: Json.parse({ ...extra.args }), note: extra.askedFor }],
        // typed as the declaration's input, so a field it needs fails to compile here (`progress` was once left out,
        // and every new query was refused at save)
      } satisfies z.input<typeof FnDecl>);
      const report = await catalog.declare(HUB, decl, person.id);
      const refused = report.refused[0];
      if (refused !== undefined) { return { invalid: refused.problems.join('; ') || `${name} was refused` }; }
      if (existing === undefined) { await sharing.own({ kind: 'fn', fn: name }, person.id, { visibility: 'private', with: [] }); }
      const version = Math.max(1, await itemVersionCount(this.#deps.store(), HUB, 'fns', name));
      return { fn: name, signature: signatureOf(name, args), version, created: existing === undefined };
    }
    return { invalid: `Every name tried for ${draft.name} is taken; choose another name.` };
  }

  /**
   * The source a new query is for: the one named; else the one whose type names the description mentions; else the
   * only one there is; else the person is asked (through the caller) which.
   */
  async #pick(asker: DataAsker, named: string | undefined, description: string): Promise<QuerySource> {
    const query = this.#deps.query();
    if (named !== undefined) {
      const source = await query.sourceFor(asker, named);
      if (source === undefined) { throw new InvalidArgs([{ path: 'source', message: `There is no source ${named} you may query. hub/records_types (no args) shows where the data lives and each source's name.` }]); }
      return source;
    }
    const sources = await query.sources(asker);
    const mentioned = sources.filter((source) => [...source.types.values()].some((type) => description.includes(type.name) || description.includes(type.qualified)));
    const [only, ...others] = mentioned.length > 0 ? mentioned : sources.filter((source) => source.types.size > 0);
    if (only !== undefined && others.length === 0) { return only; }
    const choices = (mentioned.length > 0 ? mentioned : sources).map((source) => `${source.key} (${source.kind === 'hub' ? 'the hub\'s data' : source.label})`).join(', ');
    throw new InvalidArgs([{ path: 'source', message: `Say which source the query reads (\`source\`): ${choices}. hub/records_types shows what each holds; ask the person when it isn't clear.` }]);
  }

  /** `hub/records_get_query` and `hub/records_edit_query`: the authoring agent finds or writes the query, then it runs. */
  async author(request: string, target: { readonly edit: string } | { readonly source?: string | undefined }, ctx: HubFnCtx): Promise<QueryAnswer> {
    const asker = await askerOf(this.#deps, ctx);
    const query = this.#deps.query();
    let editing: EditedQuery | undefined;
    let source: QuerySource;
    if ('edit' in target) {
      const saved = await this.saved(target.edit, asker);
      if ('problem' in saved) { throw new InvalidArgs([{ path: 'name', message: saved.problem }]); }
      source = await this.#sourceOf(saved, asker);
      editing = { fn: saved.fn, local: splitName(saved.fn).local.slice(localPrefix(source).length), payload: saved.payload };
    } else {
      source = await this.#pick(asker, target.source?.trim() || undefined, request);
    }
    if (source.kind === 'hub' && !query.available) { throw new RunRefused(fnError('caller', 'This hub\'s store can\'t run hub data queries yet.', 'unavailable')); }
    const person = ctx.request.run.user;
    const authoring = this.#source(source, asker, person);
    const state = new QueryAuthoring({ source: authoring, editing, sampleRows: DRAFT_ROWS });
    const ai = await hubAiOf({ hub: new GatewayModelLink(this.#deps.gateway(), ctx.request.run.id, ctx.signal) });
    let authored: Awaited<ReturnType<ReturnType<typeof queryAuthoring>['run']>>['result'];
    try {
      authored = (await queryAuthoring(authoring).run(ai, request, state)).result;
    } catch (error) {
      if (!(error instanceof AuthoringError)) { throw error; }
      const last = error.problems.length === 0 ? '' : ` Its last problems: ${error.problems.join(' ')}`;
      throw new RunRefused(fnError('caller', `No query was written: ${error.message}${last} Describe what you want differently or more exactly, in the exact type and field names hub/records_types shows.`, 'not-written'));
    }
    const chosen = state.chosen;
    if (chosen === undefined) { throw new RunRefused(fnError('caller', `The authoring agent kept ${authored.fn} without saying how.`)); }
    const saved = await this.saved(authored.fn, asker);
    if ('problem' in saved) { throw new RunRefused(fnError('caller', saved.problem)); }
    const { table, run } = await this.runSaved(saved, Json.parse(chosen.args), asker);
    return {
      ...run, result: await this.#shown(table, run, Json.parse(chosen.args), ctx),
      fn: { ...run.fn, version: authored.version, about: authored.about, call: authored.call, how: chosen.how, why: chosen.why },
    };
  }
}

/**
 * A saved hub data query's description for the catalog (`HubKindDescriber`): its args, its rows (a `ResultTable`), the
 * types it reads (so a change to one describes it again), and its SQL. Described as an admin sees its source; each run
 * reads as its own person. A source that isn't connected now leaves the fn's last description.
 */
export async function describeDataQuery(query: DataQueryService, payload: Json): Promise<{ problems: string[]; description?: KindDescription }> {
  const parsed = QueryPayload.safeParse(payload);
  if (!parsed.success) { return { problems: ['The payload is not a saved hub data query.'] }; }
  const source = await query.sourceFor({ actor: HUB_WORK_ACTOR, access: openScope(HUB_WORK_ACTOR) }, parsed.data.source);
  if (source === undefined) { throw new KindUnreachable(`${parsed.data.source} isn't connected: the saved query keeps its last description`); }
  // a generated one as it runs now (rebuilt over the types as they are)
  const prepared = prepareSaved(source, { fn: 'the generated fn', payload: parsed.data }, query.pages);
  if ('problem' in prepared) { return { problems: [prepared.problem] }; }
  if (prepared.write !== undefined) { return describeWrite(query, source, prepared.payload, prepared.write); }
  const payloadNow = prepared.payload;
  const compiled = query.compile(source, payloadNow);
  if (!('query' in compiled)) { return { problems: compiled.problems }; }
  const args = argsTypeOf(compiled, payloadNow.sorters, query.pages, payloadNow.optional);
  const reads = compiled.tables.flatMap((name) => { const type = source.types.get(name); return type === undefined ? [] : [type.qualified]; });
  const effects: FnEffects = { mode: 'read', reads, writes: [], free: true };
  return {
    problems: [],
    description: {
      args, returns: wireType(ginAs(ResultTable)), deps: [], types: reads, effects,
      operations: { cancel: true, pause: false, undo: false, background: false },
      readable: { language: 'sql', code: query.plan(source, compiled, {}, []).sql },
      examples: [{ args: sampleArgs(args), note: `${parsed.data.description} Sample values for its params: use real ones.` }],
    },
  };
}

/**
 * A generated write's description: its args (the hub's records: the fn's own, saved through the record checks; a source
 * system: the query's, approved by the person every run), what it changes, and in words or SQL how.
 */
function describeWrite(query: DataQueryService, source: QuerySource, payload: QueryPayload, fn: TableFn): { problems: string[]; description?: KindDescription } {
  const type = source.types.get(fn.table);
  if (type === undefined) { return { problems: [`${fn.table} is not a type of ${source.label}.`] }; }
  const mode = fn.mode === 'delete' ? 'delete' : 'write';
  const effects: FnEffects = { mode, reads: [type.qualified], writes: [type.qualified], free: true };
  const operations = { cancel: true, pause: false, undo: false, background: false };
  const returns = wireType(ginAs(GeneratedWrite));
  if (source.kind === 'hub') {
    const verb = fn.kind === 'create' ? 'Adds' : fn.kind === 'remove' ? 'Removes' : 'Changes';
    return {
      problems: [],
      description: {
        args: fn.args, returns, deps: [], types: [type.qualified], effects, operations,
        readable: { language: 'text', code: `${verb} one ${type.qualified} record with the checks hub/record_save and hub/record_remove make: ${fn.about}` },
        examples: [{ args: sampleArgs(fn.args), note: `${fn.about} Sample values: use real ones.` }],
      },
    };
  }
  const compiled = query.compile(source, payload, { writes: true });
  if (!('query' in compiled)) { return { problems: compiled.problems }; }
  const args = argsTypeOf(compiled, payload.sorters, query.pages, payload.optional);
  return {
    problems: [],
    description: {
      args, returns, deps: [], types: [type.qualified], effects, operations,
      // a change to a source system's rows waits for the person every time
      approval: { preview: false, remember: false },
      readable: { language: 'sql', code: query.plan(source, compiled, {}, []).sql },
      examples: [{ args: sampleArgs(args), note: `${fn.about} Sample values: use real ones.` }],
    },
  };
}

/** Register the data query fns and the `hub/records_query` kind's runs. */
export function registerDataQueryFns(fns: HubFns, deps: DataQueryFnDeps): DataQueryFns {
  const work = new DataQueryFns(deps);
  fns.register(hub.fns.records_types, async (args, ctx) => deps.query().types(args, await askerOf(deps, ctx)));
  fns.register(hub.fns.records_get_query, async (args, ctx) => work.author(args.detailedDescription, { source: args.source }, ctx));
  fns.register(hub.fns.records_edit_query, async (args, ctx) => work.author(args.instructions, { edit: args.name }, ctx));
  fns.register(hub.fns.records_run_query, async (args, ctx) => work.runQuery(args.fn, Json.parse(args.args ?? {}), ctx));
  fns.register(hub.fns.records_drill_down, async (args, ctx) => work.drill(args, ctx));
  fns.register(hub.fns.records_fns_available, async (args, ctx) => work.fnsAvailable(args, ctx));
  fns.register(hub.fns.records_fns_generate, async (args, ctx) => work.fnsGenerate(args, ctx));
  // a saved query's own run: its table, drawn for the person (a widget can use it as its source); a generated write's
  // outcome
  fns.registerKind(DATA_QUERY_KIND, async (payload, args, ctx) => {
    const asker = await askerOf(deps, ctx);
    const fn = ctx.fn?.name ?? ctx.request.run.fn;
    const saved = QueryPayload.safeParse(payload);
    if (!saved.success) { throw new InvalidArgs(`${fn}'s saved query can't be read.`); }
    return work.runKind({ fn, version: 1, payload: saved.data }, args, asker);
  });
  return work;
}
