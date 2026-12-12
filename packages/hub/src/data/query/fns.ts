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
  argProblems, argsTypeOf, drillOf, queryAuthoring, QueryAuthoring, QueryPayload, renderTypes, signatureOf, SortArg, typeEntriesOf,
  type AuthoringSource, type CompiledQuery, type DraftTrial, type EditedQuery, type QueryAnswer, type QueryDraft, type QueryRun, type SavedQueryRef,
} from '@fnloom/sdk/query';
import { ginAs, hub, sampleArgs, wireType } from '@fnloom/sdk';
import { AuthoringError, hubAiOf, resultBlock } from '@fnloom/sdk/server';
import {
  FnDecl, Json, QualifiedName, ResultTable, SystemName, qualify, splitName,
  type ActorId, type FnEffects, type KindDescription, type ResultDrill, type RunInfo,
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
import type { RecordsEngine } from './engine.ts';
import type { DataQueryService } from './service.ts';

const HUB = SystemName.parse('hub');

/** The kind of every saved hub data query. */
export const DATA_QUERY_KIND = QualifiedName.parse('hub/records_query');

/** A saved hub data query's local name: `data.<name>` (`hub/data.open_tasks`), as a database's are `<instance>.<name>`. */
const LOCAL_PREFIX = 'data.';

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
}

/** The run's person, as the data query reads. */
async function askerOf(deps: DataQueryFnDeps, ctx: HubFnCtx): Promise<DataAsker> {
  const run = ctx.request.run;
  return { actor: run.user.id, access: await deps.access(run.user.id), run: run.id };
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
export class DataQueryFns {
  readonly #deps: DataQueryFnDeps;

  constructor(deps: DataQueryFnDeps) {
    this.#deps = deps;
  }

  /** A saved hub data query the asker may see, or why not. */
  async saved(name: string, asker: DataAsker): Promise<SavedHubQuery | { problem: string }> {
    const parsed = QualifiedName.safeParse(name.trim());
    const fn = parsed.success ? await this.#deps.catalog().fn(parsed.data) : undefined;
    if (fn === undefined || !asker.access.seesFn(fn) || fn.decl.kind !== DATA_QUERY_KIND) { return { problem: `${name} is not a saved hub data query you may use.` }; }
    const payload = QueryPayload.safeParse(fn.decl.payload);
    if (!payload.success) { return { problem: `${name}'s saved query can't be read.` }; }
    return { fn: fn.name, version: Math.max(1, await itemVersionCount(this.#deps.store(), fn.system, 'fns', fn.name)), payload: payload.data };
  }

  /** A saved query checked against the asker's engine now: compiled, or why it can't run (stale included). */
  #ready(engine: RecordsEngine, saved: SavedHubQuery): CompiledQuery | { problem: string } {
    const query = this.#deps.query();
    const compiled = query.compile(engine, saved.payload);
    const stale = query.staleTypes(engine, saved.payload);
    if (!('query' in compiled) || stale.length > 0) {
      const why = 'query' in compiled ? `the types it reads changed since it was written (${stale.join(', ')})` : compiled.problems.join(' ');
      return { problem: `The saved query ${saved.fn} is stale: ${why}. See the types now with hub/records_types and change it with hub/records_edit_query.` };
    }
    return compiled;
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
    const engine = await query.engineFor(asker);
    const compiled = this.#ready(engine, saved);
    if ('problem' in compiled) { throw new InvalidArgs(compiled.problem); }
    const argsType = argsTypeOf(compiled, saved.payload.sorters, query.pages, saved.payload.optional);
    const called = { name: saved.fn, signature: signatureOf(saved.fn, argsType) };
    const problems = argProblems(argsType, args);
    if (problems.length > 0) { throw new InvalidArgs(`The args don't fit ${called.signature}: ${problems.join('; ')}`); }
    const { values, sort } = callArgs(args);
    const { table, plan } = await query.read(engine, compiled, values, sort, asker);
    const drill = this.#drill(compiled, saved.fn, values);
    const drawn = drill === undefined ? table : { ...table, drill };
    return {
      table: drawn,
      run: {
        source: { source: 'hub', label: 'Hub data', dialect: engine.dialectName }, fn: called,
        query: { sql: plan.sql, structured: Json.parse(compiled.def), params: plan.bound, writes: false },
        ...(compiled.notes.length === 0 ? {} : { notes: [...compiled.notes] }),
      },
    };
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

  /** `hub/records_drill_down`: the records behind one group of a saved grouped read, a page at a time. */
  async drill(args: { fn: string; args?: Record<string, Json> | undefined; group: Record<string, Json>; limit?: number | undefined; offset?: number | undefined }, ctx: HubFnCtx): Promise<ResultTable> {
    const asker = await askerOf(this.#deps, ctx);
    const saved = await this.saved(args.fn, asker);
    if ('problem' in saved) { throw new InvalidArgs([{ path: 'fn', message: saved.problem }]); }
    const query = this.#deps.query();
    const engine = await query.engineFor(asker);
    const compiled = this.#ready(engine, saved);
    if ('problem' in compiled) { throw new InvalidArgs(compiled.problem); }
    const given = Json.parse({ ...args.args });
    const problems = argProblems(argsTypeOf(compiled, saved.payload.sorters, query.pages, saved.payload.optional), given);
    if (problems.length > 0) { throw new InvalidArgs(`The args don't fit ${saved.fn}: ${problems.join('; ')}`); }
    const drill = drillOf(compiled);
    if (drill === undefined) { throw new InvalidArgs(`${saved.fn} can't be drilled into: its query doesn't group records in a way that un-ravels.`); }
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
    const drilled = query.compile(engine, { query: Json.parse(drill.def) });
    if (!('query' in drilled)) { throw new RunRefused(fnError('caller', `The records behind that group can't be read: ${drilled.problems.join(' ')}`)); }
    const page = { ...(args.limit === undefined ? {} : { limit: args.limit }), ...(args.offset === undefined ? {} : { offset: args.offset }) };
    return (await query.read(engine, drilled, { ...bound, ...page }, [], asker)).table;
  }

  /** The authoring agent's source: the asker's engine, their saved queries, checks and saves as the asker. */
  #source(engine: RecordsEngine, asker: DataAsker, person: { readonly id: ActorId; readonly role: string; readonly name: string }): AuthoringSource {
    const query = this.#deps.query();
    const entries = (): ReturnType<typeof typeEntriesOf> => [...engine.types.values()].flatMap((type) => {
      const known = engine.engine.registry.type(type.name);
      return known === undefined ? [] : typeEntriesOf(engine.engine, [known], { source: 'hub', group: `Hub data: ${type.stored.type.system}`, about: () => type.stored.type.description, aliases: () => [type.stored.type.name] });
    });
    return {
      source: 'hub', label: 'the hub\'s data', writes: false, teachesWrites: false, engine: engine.engine, examples: EXAMPLES,
      typeLines: () => [...engine.types.values()].map((type) => `${type.name} (${type.stored.type.description})`),
      describeTypes: (names, fields) => renderTypes(entries(), { budget: 50_000, places: [], args: { types: [...names], ...(fields === undefined ? {} : { fields: [...fields] }) } }, 'record').text,
      findSaved: async (text) => {
        const page = await this.#deps.fns().search.search({ text, kinds: [DATA_QUERY_KIND], items: ['fn'], available: false, limit: 6 }, { actor: asker.actor, access: asker.access, forModel: true, ...(asker.run === undefined ? {} : { run: asker.run }) });
        return page.items.flatMap((hit) => (hit.item === 'fn' ? [{ name: hit.name, ...(hit.signature === undefined ? {} : { signature: hit.signature }), description: hit.description }] : []));
      },
      saved: async (fn) => {
        const saved = await this.saved(fn, asker);
        return 'problem' in saved ? saved : { fn: saved.fn, version: saved.version, payload: saved.payload };
      },
      compile: (payload) => query.compile(engine, payload),
      tryDraft: (draft, args, rows) => this.#tryDraft(engine, draft, args, rows, asker),
      save: (draft, extra) => this.#save(engine, draft, extra, person),
    };
  }

  /** Check a draft with this request's args, and read its first rows when it is clean. */
  async #tryDraft(engine: RecordsEngine, draft: QueryDraft, args: Readonly<Record<string, Json>>, rows: number, asker: DataAsker): Promise<DraftTrial> {
    const query = this.#deps.query();
    const compiled = query.compile(engine, { query: draft.query });
    if (!('query' in compiled)) { return { check: { ok: false, problems: compiled.problems } }; }
    const fn = qualify(HUB, `${LOCAL_PREFIX}${draft.name}`);
    const argsType = argsTypeOf(compiled, draft.sorters ?? [], query.pages);
    const base = {
      sql: query.plan(engine, compiled, {}, []).sql, signature: signatureOf(fn, argsType), writes: false,
      ...(compiled.notes.length === 0 ? {} : { notes: [...compiled.notes] }),
    };
    const problems = argProblems(argsType, Json.parse({ ...args }));
    if (problems.length > 0) { return { check: { ok: false, problems: problems.map((problem) => `The args for this request: ${problem}`), ...base } }; }
    const { values, sort } = callArgs(Json.parse({ ...args }));
    try {
      const { table } = await query.read(engine, compiled, compiled.list ? { ...values, limit: rows, offset: 0 } : values, sort, asker);
      const sample = table.rows.slice(0, rows).map((row) => Object.fromEntries(table.columns.map((column, at) => [column.name, row[at] ?? null])));
      return { check: { ok: true, problems: [], ...base }, sample };
    } catch (error) {
      return { check: { ok: false, problems: [error instanceof Error ? error.message : String(error)], ...base } };
    }
  }

  /** Keep a checked draft as the person's `hub/data.<name>` fn (a taken name that isn't theirs gets the next free one). */
  async #save(engine: RecordsEngine, draft: QueryDraft, extra: { args: Readonly<Record<string, Json>>; askedFor: string; replace?: boolean }, person: { readonly id: ActorId; readonly role: string; readonly name: string }): Promise<SavedQueryRef | { invalid: string }> {
    const query = this.#deps.query();
    const compiled = query.compile(engine, { query: draft.query });
    if (!('query' in compiled)) { return { invalid: `The draft doesn't run here: ${compiled.problems.join(' ')} Fix the draft first.` }; }
    const sorters = (draft.sorters ?? []).filter((name) => compiled.columns.some((column) => column.name === name));
    const payload: QueryPayload = { source: 'hub', description: draft.description, query: Json.parse(compiled.def), sorters, list: compiled.list, types: query.hashes(engine, compiled) };
    const args = argsTypeOf(compiled, sorters, query.pages);
    const catalog = this.#deps.catalog();
    const sharing = this.#deps.sharing();
    for (let attempt = 0; attempt < NAME_TRIES; attempt += 1) {
      const local = `${LOCAL_PREFIX}${attempt === 0 ? draft.name : `${draft.name}_${String(attempt + 1)}`}`;
      const name = qualify(HUB, local);
      const existing = await catalog.fn(name);
      if (existing !== undefined) {
        const { owner } = await sharing.sharing({ kind: 'fn', fn: name });
        const theirs = existing.decl.kind === DATA_QUERY_KIND && (owner === person.id || person.role === 'admin');
        if (!theirs || extra.replace !== true) { if (extra.replace === true && attempt === 0) { return { invalid: `${name} is not ${person.name}'s to change.` }; } continue; }
      }
      const decl = FnDecl.parse({
        name: local, description: draft.description, instructions: `${draft.title}, over the hub's data. You get the columns, counts and first rows; a person watching the chat is shown the rows too. Page with limit and offset.`,
        kind: DATA_QUERY_KIND, payload: Json.parse(payload), args, returns: wireType(ginAs(ResultTable)), deps: [], handlers: {},
        operations: { cancel: true, pause: false, undo: false, background: false }, display: 'card', limits: {}, visibility: 'both', tags: ['data', 'query', 'read'],
        examples: [{ args: Json.parse({ ...extra.args }), note: extra.askedFor }],
      });
      const report = await catalog.declare(HUB, decl, person.id);
      const refused = report.refused[0];
      if (refused !== undefined) { return { invalid: refused.problems.join('; ') || `${name} was refused` }; }
      if (existing === undefined) { await sharing.own({ kind: 'fn', fn: name }, person.id, { visibility: 'private', with: [] }); }
      const version = Math.max(1, await itemVersionCount(this.#deps.store(), HUB, 'fns', name));
      return { fn: name, signature: signatureOf(name, args), version, created: existing === undefined };
    }
    return { invalid: `Every name tried for ${draft.name} is taken; choose another name.` };
  }

  /** `hub/records_get_query` and `hub/records_edit_query`: the authoring agent finds or writes the query, then it runs. */
  async author(request: string, edit: string | undefined, ctx: HubFnCtx): Promise<QueryAnswer> {
    const asker = await askerOf(this.#deps, ctx);
    const query = this.#deps.query();
    if (!query.available) { throw new RunRefused(fnError('caller', 'This hub\'s store can\'t run hub data queries yet.', 'unavailable')); }
    const engine = await query.engineFor(asker);
    let editing: EditedQuery | undefined;
    if (edit !== undefined) {
      const saved = await this.saved(edit, asker);
      if ('problem' in saved) { throw new InvalidArgs([{ path: 'name', message: saved.problem }]); }
      editing = { fn: saved.fn, local: splitName(saved.fn).local.slice(LOCAL_PREFIX.length), payload: saved.payload };
    }
    const person = ctx.request.run.user;
    const source = this.#source(engine, asker, person);
    const state = new QueryAuthoring({ source, editing, sampleRows: DRAFT_ROWS });
    const ai = await hubAiOf({ hub: new GatewayModelLink(this.#deps.gateway(), ctx.request.run.id, ctx.signal) });
    let authored: Awaited<ReturnType<ReturnType<typeof queryAuthoring>['run']>>['result'];
    try {
      authored = (await queryAuthoring(source).run(ai, request, state)).result;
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
 * types it reads (so a change to one describes it again), and its SQL. Described over every stored type, as an admin
 * sees them; each run reads as its own person.
 */
export async function describeDataQuery(query: DataQueryService, payload: Json): Promise<{ problems: string[]; description?: KindDescription }> {
  const parsed = QueryPayload.safeParse(payload);
  if (!parsed.success) { return { problems: ['The payload is not a saved hub data query.'] }; }
  const engine = await query.engineFor({ actor: HUB_WORK_ACTOR, access: openScope(HUB_WORK_ACTOR) });
  const compiled = query.compile(engine, parsed.data);
  if (!('query' in compiled)) { return { problems: compiled.problems }; }
  const args = argsTypeOf(compiled, parsed.data.sorters, query.pages, parsed.data.optional);
  const reads = compiled.tables.flatMap((name) => { const type = engine.types.get(name); return type === undefined ? [] : [type.stored.type.name]; });
  const effects: FnEffects = { mode: 'read', reads, writes: [], free: true };
  return {
    problems: [],
    description: {
      args, returns: wireType(ginAs(ResultTable)), deps: [], types: reads, effects,
      operations: { cancel: true, pause: false, undo: false, background: false },
      readable: { language: 'sql', code: query.plan(engine, compiled, {}, []).sql },
      examples: [{ args: sampleArgs(args), note: `${parsed.data.description} Sample values for its params: use real ones.` }],
    },
  };
}

/** Register the data query fns and the `hub/records_query` kind's runs. */
export function registerDataQueryFns(fns: HubFns, deps: DataQueryFnDeps): DataQueryFns {
  const work = new DataQueryFns(deps);
  fns.register(hub.fns.records_types, async (args, ctx) => deps.query().types(args, await askerOf(deps, ctx)));
  fns.register(hub.fns.records_get_query, async (args, ctx) => {
    const source = args.source?.trim();
    if (source !== undefined && source !== 'hub') {
      throw new InvalidArgs([{ path: 'source', message: `${source} is not the hub's data: a database is queried with database/get_query, which takes the same args. hub/records_types shows where each type lives.` }]);
    }
    return work.author(args.detailedDescription, undefined, ctx);
  });
  fns.register(hub.fns.records_edit_query, async (args, ctx) => work.author(args.instructions, args.name, ctx));
  fns.register(hub.fns.records_run_query, async (args, ctx) => work.runQuery(args.fn, Json.parse(args.args ?? {}), ctx));
  fns.register(hub.fns.records_drill_down, async (args, ctx) => work.drill(args, ctx));
  // a saved query's own run: its table, drawn for the person (a widget can use it as its source)
  fns.registerKind(DATA_QUERY_KIND, async (payload, args, ctx) => {
    const asker = await askerOf(deps, ctx);
    const fn = ctx.fn?.name ?? ctx.request.run.fn;
    const saved = QueryPayload.safeParse(payload);
    if (!saved.success) { throw new InvalidArgs(`${fn}'s saved query can't be read.`); }
    const { table } = await work.runSaved({ fn, version: 1, payload: saved.data }, args, asker);
    return Json.parse(table);
  });
  return work;
}
