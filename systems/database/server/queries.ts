/**
 * Queries on one instance, as the query tools and the query authoring agent use them: the tables to write against, checking a draft, keeping
 * a checked one in the hub as a `database/query` fn of this instance (`hub/fns_save`), and running a saved one into
 * what the model reads. Saved queries are the hub's: their payload is read back with `hub/fns_get`, as the run's
 * person, so who may use one is always the hub's to say. Reads run straight away, their rows attached for the person;
 * a write is proposed as a run of its fn that waits for the person's approval, with a preview of what it would do.
 */
import { CallFailed, SAVE_FN_TAKEN, type Log, type ResultBlock } from '@fnloom/sdk';
import { Json, QualifiedName, qualify, slashedName, type InstanceName, type ApprovalPreview, type FnExample, type ProposedRun, type ResultDrill, type ResultTable, type RunInfo, type ShareRule, type UserInfo } from '@fnloom/core';
import { resultBlock } from '@fnloom/sdk/server';
import { QUERY_KIND, database } from '../shared/index.ts';
import {
  argProblems, argsTypeOf, drillOf, renderTypes, resultTable, signatureOf,
  type CallPlan, type CompiledQuery, type DraftTrial, type Refusal, type SourceInfo, type TypesAnswer, type TypesArgs,
} from '@fnloom/sdk/query';
import { QueryPayload, SortArg, type DrillArgs, type QueryCheck, type QueryDraft, type QueryRun, type SavedQueryRef, type WriteResult } from '../shared/shapes.ts';

export type { DraftTrial };

/** How rows read reach the person and the model: attached for the person, worded for whether anyone is watching. */
export type ReadCtx = Pick<QueryRunCtx, 'attach'> & { readonly watched: boolean | undefined };
import type { DatabaseSettings } from './env.ts';
import type { DatabaseInstance } from './instance.ts';

/** A saved fn as `hub/fns_get` gives it (the parts a query needs). */
export interface StoredQuery {
  readonly fn: string;
  readonly kind: string;
  readonly payload?: Json | undefined;
  readonly version: number;
}

/** What `hub/fns_save` is given for a query. */
export interface SaveQuery {
  readonly kind: string;
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly payload: Json;
  readonly examples: FnExample[];
  readonly tags: string[];
  readonly share: ShareRule;
  readonly routing: { to: 'instance'; instance: InstanceName };
  readonly replace?: boolean;
}

/** What running and saving a query need from the run they are part of. */
export interface QueryRunCtx {
  readonly run: RunInfo;
  readonly log: Log;
  propose(fn: string, args: Json, options: { preview: ApprovalPreview; approver?: 'person' | 'admins' }): Promise<ProposedRun>;
  /** Attach rows for the person. */
  attach(table: ResultTable, title: string): void;
  /** `hub/fns_get`: a saved fn, as the run's person may see it. */
  getFn(fn: string): Promise<StoredQuery>;
  /** `hub/fns_save`. */
  saveFn(save: SaveQuery): Promise<{ fn: QualifiedName; version: number; created: boolean }>;
}

/** Why a request couldn't be answered: the caller's to fix (`invalid`), or a failure. */
export type QueryProblem = { invalid: string } | { failed: string };

/**
 * Whether a person may use a database with this audience (`DatabaseConfig.audience`): anyone when it is public; admins
 * always; otherwise the people and groups it names.
 */
export function mayUse(audience: ShareRule, user: UserInfo): boolean {
  if (audience.visibility === 'public' || user.role === 'admin') { return true; }
  return audience.visibility === 'shared' && (audience.with.includes(user.id) || user.groups.some((group) => audience.with.includes(group.id)));
}

/** What a person who may not use a database is told. */
export function notYours(label: string): { invalid: string } {
  return { invalid: `You may not use the ${label} database; an admin chooses who may on its config.` };
}

/** A fn's local name from a saved name (`Overdue invoices!` becomes `overdue_invoices`). */
export function slugOf(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48);
  return slug === '' || /^[0-9]/.test(slug) ? `query_${slug}` : slug;
}

/**
 * Where a saved query's name points: its instance and its stored name (`<instance>.<name>`). Takes the qualified name
 * (`database/main.orders`), the stored one (`main.orders`), or a bare one (`orders`), which means this instance.
 */
export function savedQueryName(name: string, here: string): { instance: string; stored: string } {
  const unqualified = name.replace(/^database\//, '');
  const dot = unqualified.indexOf('.');
  return dot <= 0 ? { instance: here, stored: `${here}.${unqualified}` } : { instance: unqualified.slice(0, dot), stored: unqualified };
}

/** The call's args a saved query's fn takes, read out of JSON: its params, the page and the sort. */
export function callArgs(args: Json): { values: Record<string, Json>; sort: SortArg } {
  const values: Record<string, Json> = {};
  if (typeof args === 'object' && args !== null && !Array.isArray(args)) {
    for (const [key, value] of Object.entries(args)) { if (key !== 'sort') { values[key] = value; } }
  }
  const sort = SortArg.safeParse(typeof args === 'object' && args !== null && !Array.isArray(args) ? args['sort'] : undefined);
  return { values, sort: sort.success ? sort.data : [] };
}

/** A call's args again from its param values and sort (the sort left out when there is none). */
export function callOf(values: Readonly<Record<string, Json>>, sort: SortArg): Record<string, Json> {
  return sort.length === 0 ? { ...values } : { ...values, sort: sort.map((entry) => ({ column: entry.column, dir: entry.dir })) };
}

/** The fn that reads the rows behind one group of a saved grouped read (`drill_down`). */
export const DRILL_FN = QualifiedName.parse(qualify(database.name, 'drill_down'));

/**
 * The `drill` a saved read's result carries when its query can be drilled into (`drillOf`): `drill_down` with the fn
 * and the params it ran with (no paging or sort), and the group key columns a click takes its values from.
 */
export function drillFor(compiled: CompiledQuery, fn: string, values: Readonly<Record<string, Json>>): ResultDrill | undefined {
  const drill = drillOf(compiled);
  if (drill === undefined) { return undefined; }
  const params: Record<string, Json> = {};
  for (const param of compiled.params) {
    const value = values[param.name];
    if (value !== undefined) { params[param.name] = value; }
  }
  return { fn: DRILL_FN, args: { fn, args: params }, keys: drill.keys.map((key) => key.column) };
}

/** Whether an answer is a problem rather than what was asked for. */
export function isProblem<T extends object>(answer: T | QueryProblem): answer is QueryProblem {
  return 'invalid' in answer || 'failed' in answer;
}

/** Whether a hub call failed because the name is taken. */
function nameTaken(error: unknown): boolean {
  return error instanceof CallFailed && error.error.class !== 'cancelled' && error.error.code === SAVE_FN_TAKEN;
}

/** Where a saved query fn points: its instance and its local name (`database/main.orders` gives `main`, `main.orders`). */
export function queryInstance(fn: string): { instance: string; local: string } | undefined {
  // the tools' spelling (`database__main__expenses_create`) is read by the rule, as the hub reads a fn name the model wrote
  const given = fn.trim();
  const local = (given.startsWith('database__') ? slashedName(given) : given).replace(/^database\//, '');
  const dot = local.indexOf('.');
  return dot <= 0 ? undefined : { instance: local.slice(0, dot), local };
}

/** One instance's queries, for the query tools and the query authoring agent. */
export class QueryService {
  readonly #instance: () => DatabaseInstance | undefined;
  readonly #settings: DatabaseSettings;

  readonly #refresh: (instance: DatabaseInstance, payload: QueryPayload) => QueryPayload;

  /** `refresh` rebuilds a generated fn's payload from the tables as they are now (`TableFnService.refreshPayload`). */
  constructor(deps: { instance: () => DatabaseInstance | undefined; settings: DatabaseSettings; refresh: (instance: DatabaseInstance, payload: QueryPayload) => QueryPayload }) {
    this.#instance = deps.instance;
    this.#settings = deps.settings;
    this.#refresh = deps.refresh;
  }

  /** The configured instance the person may use, or why not. */
  instance(user: UserInfo): DatabaseInstance | QueryProblem {
    const instance = this.#instance();
    if (instance === undefined) { return { failed: 'This database is not configured yet: an admin sets its connection on the system\'s page.' }; }
    return mayUse(instance.config.audience, user) ? instance : notYours(instance.config.label);
  }

  /**
   * `types` for this database: its tables as the shared renderer shows them (`@fnloom/sdk/query`), within `budget`
   * characters (the hub's admin setting caps it; the caller worked it out).
   */
  types(instance: DatabaseInstance, args: Pick<TypesArgs, 'types' | 'fields'>, budget: number): TypesAnswer {
    const entries = instance.catalog.typeEntries(instance.config.label);
    return renderTypes(entries, {
      budget, args: { source: instance.instance, ...(args.types === undefined ? {} : { types: args.types }), ...(args.fields === undefined ? {} : { fields: args.fields }) },
      places: [{ source: instance.instance, label: instance.config.label, kind: 'database', types: entries.length, writes: instance.writes, schemaChanges: instance.schemaChanges }],
    }, 'row');
  }

  /** The source a query ran on, as its run reads it. */
  sourceOf(instance: DatabaseInstance): SourceInfo {
    return { source: instance.instance, label: instance.config.label, dialect: instance.catalog.dialectName };
  }

  /** Whether a draft runs here, its SQL and signature, or what to fix. */
  check(instance: DatabaseInstance, draft: QueryDraft): QueryCheck {
    const compiled = instance.compile(this.#payload(instance, draft));
    if (!('query' in compiled)) { return { ok: false, problems: compiled.problems }; }
    const problems = compiled.writes && !instance.writes ? [`${instance.config.label} is read-only: only select queries.`] : [];
    const plan = instance.plan(compiled, {}, []);
    const fn = qualify(database.name, `${instance.instance}.${draft.name}`);
    return {
      ok: problems.length === 0, problems, sql: plan.sql, signature: signatureOf(fn, argsTypeOf(compiled, draft.sorters ?? [], this.#limits())), writes: compiled.writes,
      ...(compiled.notes.length === 0 ? {} : { notes: [...compiled.notes] }),
    };
  }

  /** Keep a checked draft in the hub as this instance's query fn; a taken name gets the next free one. */
  async save(
    instance: DatabaseInstance, draft: QueryDraft,
    extra: { args?: Readonly<Record<string, Json>> | undefined; askedFor?: string | undefined; replace?: boolean | undefined }, ctx: QueryRunCtx,
  ): Promise<SavedQueryRef | QueryProblem> {
    const compiled = instance.compile(this.#payload(instance, draft));
    if (!('query' in compiled)) { return { invalid: `The draft doesn't run here: ${compiled.problems.join(' ')} Fix the draft first.` }; }
    if (compiled.writes && !instance.writes) { return { invalid: `${instance.config.label} is read-only: a query that writes can't be saved.` }; }
    const payload = this.#payload(instance, draft, compiled);
    const example: FnExample = { args: Json.parse({ ...extra.args }), ...(extra.askedFor === undefined ? {} : { note: extra.askedFor }) };
    for (let attempt = 0; attempt < this.#settings.DATABASE_NAME_TRIES; attempt += 1) {
      const name = `${instance.instance}.${attempt === 0 ? draft.name : `${draft.name}_${attempt + 1}`}`;
      try {
        const saved = await ctx.saveFn({
          kind: QUERY_KIND, name, payload: Json.parse(payload),
          description: compiled.writes ? `${draft.description} (Writes: waits for approval.)` : draft.description,
          instructions: `${draft.title}, on the ${instance.config.label} database. ${compiled.writes ? 'A write: every run waits for the person to approve it.' : 'You get the columns, counts and first rows; a person watching the chat is shown the rows too. Page with limit and offset.'}`,
          examples: [example],
          tags: ['database', 'query', ...(compiled.writes ? ['write'] : [])],
          share: instance.config.audience,
          // a saved query reads its own database, so it always runs on that instance
          routing: { to: 'instance', instance: instance.instance },
          ...(extra.replace === true ? { replace: true } : {}),
        });
        ctx.log.info('database.saved', { query: saved.fn, version: saved.version, writes: compiled.writes });
        return { fn: saved.fn, signature: signatureOf(saved.fn, argsTypeOf(compiled, payload.sorters, this.#limits())), version: saved.version, created: saved.created };
      } catch (error) {
        if (extra.replace === true || !nameTaken(error)) { throw error; }
      }
    }
    return { invalid: `Every name tried for ${draft.name} is taken; choose another name.` };
  }

  /** `run_query`: run a saved query for the model: a read's result, or a write proposed for approval. */
  async run(instance: DatabaseInstance, fn: string, args: Readonly<Record<string, Json>>, ctx: QueryRunCtx): Promise<QueryRun | QueryProblem> {
    const stored = await ctx.getFn(fn);
    const parsed = QueryPayload.safeParse(stored.payload);
    if (stored.kind !== QUERY_KIND || !parsed.success) { return { invalid: `${fn} is not a saved database query.` }; }
    if (parsed.data.source !== instance.instance) { return { invalid: `${fn} runs on the ${parsed.data.source} database, not this one.` }; }
    const payload = this.#refresh(instance, parsed.data);
    const compiled = instance.compile(payload);
    if (!('query' in compiled)) { return this.#stale(fn, compiled); }
    const argsType = argsTypeOf(compiled, payload.sorters, this.#limits(), payload.optional);
    const called = { name: stored.fn, signature: signatureOf(stored.fn, argsType) };
    // the hub checks a direct call's args against the fn's type; through run_query they are checked here the same way
    const problems = argProblems(argsType, Json.parse({ ...args }));
    if (problems.length > 0) { return { invalid: `The args don't fit ${called.signature}: ${problems.join('; ')}` }; }
    const { values, sort } = callArgs(Json.parse({ ...args }));
    const plan = instance.plan(compiled, values, sort);
    const base = {
      source: this.sourceOf(instance), fn: called, query: { sql: plan.sql, structured: Json.parse(compiled.def), params: plan.bound, writes: compiled.writes },
      ...(compiled.notes.length === 0 ? {} : { notes: [...compiled.notes] }),
    };
    if (compiled.writes) {
      if (!instance.writes) { return { invalid: `${instance.config.label} is read-only now.` }; }
      const preview = await this.preview(instance, compiled, plan, payload.description);
      const local = queryInstance(stored.fn)?.local ?? stored.fn;
      const proposed = await ctx.propose(local, Json.parse(callOf(values, sort)), { preview, approver: 'person' });
      return {
        ...base,
        approval: { run: proposed.run, state: 'waiting', says: `${preview.title}: this waits for the person to approve it in the chat. Tell them what it will do and end your turn; once approved it runs and its result shows, and if they decline you are told why.` },
      };
    }
    return { ...base, result: await this.read(instance, compiled, plan, called, callOf(values, sort), { attach: (table, title) => { ctx.attach(table, title); }, watched: ctx.run.watched }) };
  }

  /**
   * Read rows as a result table: a saved query run directly (its output is the table; the hub words it for the model).
   * `drill` says how its groups are drilled into, when they can be.
   */
  async table(instance: DatabaseInstance, compiled: CompiledQuery, plan: CallPlan, drill?: ResultDrill): Promise<ResultTable> {
    const table = resultTable(await instance.read(plan), compiled.columns, plan);
    return drill === undefined ? table : { ...table, drill };
  }

  /**
   * `drill_down`: the rows behind one group of a saved grouped read, a page at a time. The saved query is read as the
   * person (`hub/fns_get`), its args checked as a call's are, its select un-ravelled (`drillOf`) with each group key
   * pinned to the clicked group's value; a query that can't be drilled into, or a group without a value for a key
   * (NULL included: it pins no rows), is the caller's to fix.
   */
  async drill(instance: DatabaseInstance, args: DrillArgs, ctx: Pick<QueryRunCtx, 'getFn'>): Promise<ResultTable | QueryProblem> {
    const stored = await ctx.getFn(args.fn);
    const parsed = QueryPayload.safeParse(stored.payload);
    if (stored.kind !== QUERY_KIND || !parsed.success) { return { invalid: `${args.fn} is not a saved database query.` }; }
    if (parsed.data.source !== instance.instance) { return { invalid: `${args.fn} runs on the ${parsed.data.source} database, not this one.` }; }
    const payload = this.#refresh(instance, parsed.data);
    const compiled = instance.compile(payload);
    if (!('query' in compiled)) { return this.#stale(args.fn, compiled); }
    const given = Json.parse({ ...args.args });
    const problems = argProblems(argsTypeOf(compiled, payload.sorters, this.#limits(), payload.optional), given);
    if (problems.length > 0) { return { invalid: `The args don't fit ${args.fn}: ${problems.join('; ')}` }; }
    const drill = drillOf(compiled);
    if (drill === undefined) { return { invalid: `${args.fn} can't be drilled into: its query doesn't group rows in a way that un-ravels.` }; }
    const { values } = callArgs(given);
    const bound: Record<string, Json> = {};
    for (const param of compiled.params) {
      const value = values[param.name];
      if (value !== undefined) { bound[param.name] = value; }
    }
    for (const key of drill.keys) {
      const value = args.group[key.column];
      if (value === undefined || value === null || Array.isArray(value)) { return { invalid: `The group has no value for ${key.column} to drill into.` }; }
      bound[key.param] = value;
    }
    const drilled = instance.compile({
      source: payload.source, description: payload.description, query: Json.parse(drill.def), sorters: [], list: true,
      ...(payload.generated === undefined ? {} : { generated: payload.generated }),
    });
    if (!('query' in drilled)) { return { failed: `The rows behind that group can't be read: ${drilled.problems.join(' ')}` }; }
    const page = { ...(args.limit === undefined ? {} : { limit: args.limit }), ...(args.offset === undefined ? {} : { offset: args.offset }) };
    const plan = instance.plan(drilled, { ...bound, ...page }, []);
    return resultTable(await instance.read(plan), drilled.columns, plan);
  }

  /** Read rows for a call: attach them for the person, and give the model its result block (`args` as called, sort too, for the next page's call). */
  async read(instance: DatabaseInstance, compiled: CompiledQuery, plan: CallPlan, fn: { name: string; signature: string }, args: Readonly<Record<string, Json>>, ctx: ReadCtx): Promise<ResultBlock> {
    const read = resultTable(await instance.read(plan), compiled.columns, plan);
    const drill = drillFor(compiled, fn.name, callArgs(Json.parse({ ...args })).values);
    const table = drill === undefined ? read : { ...read, drill };
    ctx.attach(table, fn.name);
    return resultBlock(table, { fn, args, watched: ctx.watched === true });
  }

  /**
   * Try an authoring draft: the draft check, then the args for this request against the fn it would be (a
   * missing required param is a problem, never NULL), then, for a clean read, its first `rows` rows with those args.
   */
  async tryDraft(instance: DatabaseInstance, draft: QueryDraft, args: Readonly<Record<string, Json>>, rows: number): Promise<DraftTrial> {
    const check = this.check(instance, draft);
    const compiled = instance.compile(this.#payload(instance, draft));
    if (!check.ok || !('query' in compiled)) { return { check }; }
    const problems = argProblems(argsTypeOf(compiled, draft.sorters ?? [], this.#limits()), Json.parse({ ...args }));
    if (problems.length > 0) { return { check: { ...check, ok: false, problems: problems.map((problem) => `The args for this request: ${problem}`) } }; }
    if (compiled.writes) { return { check }; }
    const { values, sort } = callArgs(Json.parse({ ...args }));
    const plan = instance.plan(compiled, compiled.list ? { ...values, limit: rows, offset: 0 } : values, sort);
    const table = resultTable(await instance.read(plan), compiled.columns, plan);
    const sample = table.rows.slice(0, rows).map((row) => Object.fromEntries(table.columns.map((column, at) => [column.name, row[at] ?? null])));
    return { check, sample };
  }

  /** Run an approved write, and what the model reads about it. */
  async write(instance: DatabaseInstance, compiled: CompiledQuery, plan: CallPlan, fn: { name: string; signature: string }, ctx: ReadCtx): Promise<WriteResult> {
    const written = await instance.write(plan);
    const shown = `${written.affected} ${written.affected === 1 ? 'row' : 'rows'} changed.`;
    if (written.columns.length === 0) { return { shown, affected: written.affected }; }
    // rows a write returns show what it changed: the view of them is read-only
    const table = { ...resultTable(written, compiled.columns, { offset: 0, limit: undefined, sort: [], cap: this.#settings.DATABASE_MAX_ROWS }), write: { affected: written.affected } };
    ctx.attach(table, fn.name);
    return { shown, affected: written.affected, returned: resultBlock(table, { fn, watched: ctx.watched === true }) };
  }

  /** What a write would do: its SQL, how many rows (from a rolled-back run), and the rows it matches now. */
  async preview(instance: DatabaseInstance, compiled: CompiledQuery, plan: CallPlan, description: string): Promise<ApprovalPreview> {
    const dry = await instance.dryRun(plan);
    const verb = compiled.def.kind === 'insert' ? 'Insert' : compiled.def.kind === 'delete' ? 'Delete' : 'Change';
    const target = compiled.tables[0] ?? 'rows';
    const parts: ApprovalPreview['parts'] = [
      { type: 'text', text: description },
      { type: 'code', language: 'sql', code: plan.sql, title: 'SQL' },
    ];
    const matched = await this.#matched(instance, compiled, plan);
    if (matched !== undefined) { parts.push({ type: 'table', title: compiled.def.kind === 'delete' ? 'Rows it deletes' : 'Rows it changes', table: matched }); }
    return { title: `${verb} ${dry.affected} ${dry.affected === 1 ? 'row' : 'rows'} in ${target} (${instance.config.label} database)`, parts, irreversible: compiled.def.kind === 'delete' };
  }

  #limits(): { page: number; max: number } {
    return { page: this.#settings.DATABASE_PAGE_ROWS, max: this.#settings.DATABASE_MAX_ROWS };
  }

  /** A saved query the tables no longer fit. */
  #stale(fn: string, refusal: Refusal): QueryProblem {
    return { invalid: `The saved query ${fn} no longer fits the tables: ${refusal.problems.join(' ')} Fix it with edit_query.` };
  }

  /** The rows an update or delete matches now, read with the same joins and conditions. */
  async #matched(instance: DatabaseInstance, compiled: CompiledQuery, plan: CallPlan): Promise<ResultTable | undefined> {
    const def = compiled.def;
    const target = def.kind === 'update' ? def.type : def.kind === 'delete' ? def.from : undefined;
    if (target === undefined || (def.kind !== 'update' && def.kind !== 'delete')) { return undefined; }
    const spec = instance.catalog.spec(target);
    if (spec === undefined) { return undefined; }
    const match = instance.compile({
      source: instance.instance, description: 'matched rows', sorters: [], list: true,
      query: Json.parse({
        kind: 'select',
        fields: spec.columns.map((column) => ({ expr: { kind: 'field-ref', source: target, field: column.name }, as: column.name })),
        from: { kind: 'type', type: target },
        ...(def.joins === undefined ? {} : { joins: def.joins }),
        ...(def.where === undefined ? {} : { where: def.where }),
      }),
    });
    if (!('query' in match)) { return undefined; }
    const values: Record<string, Json> = { ...plan.bound, limit: this.#settings.DATABASE_PREVIEW_ROWS };
    const matchPlan = instance.plan(match, values, []);
    return resultTable(await instance.read(matchPlan), match.columns, matchPlan);
  }

  /** The payload of a draft: checked against the tables when `compiled` is given (only its output columns kept as sorters). */
  #payload(instance: DatabaseInstance, draft: QueryDraft, compiled?: CompiledQuery): QueryPayload {
    const sorters = draft.sorters ?? [];
    return QueryPayload.parse({
      source: instance.instance,
      description: draft.description,
      query: compiled === undefined ? draft.query : Json.parse(compiled.def),
      sorters: compiled === undefined ? sorters : sorters.filter((name) => compiled.columns.some((column) => column.name === name)),
      list: compiled?.list ?? true,
    });
  }
}
