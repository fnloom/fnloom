/**
 * The query authoring agent behind `get_query` and `edit_query`, on the SDK's `authoringAgent`, shared by every query
 * source (a database, the hub's data): the chat model only describes what it wants; this agent works through a forced
 * workflow on `ctx.ai()` and the chat gets back the saved fn and its run, never the working context.
 *
 * - **find:** `find_queries` searches the saved queries of this source and lists its types by name; `use_saved`
 *   answers with a saved query that already does it.
 * - **inspect (progressive disclosure):** `load_types` shows only the types asked for, as the `types` fn shows them
 *   (every field with every detail, within a budget), `load_query` one saved query's JSON, and `query_syntax` the
 *   expressions, functions and worked examples for the loaded types.
 * - **draft → check → fix:** the draft's `query` arg is `@aeye/query`'s grammar (`QueryGrammar`) bound over the loaded
 *   types, so the model writes against the real types; each draft is checked (it compiles, a write only where writes
 *   are allowed, the args for this request fit its signature) and a clean read shows its first rows.
 * - **save:** the clean draft is kept as a query fn of its source (a new version when editing).
 *
 * A source plugs in as an `AuthoringSource`: its engine, its types as the `types` fn renders them, its saved queries,
 * and how it checks, tries and saves a draft.
 */
import { describeExprs, describeFunctions, describeQueryExamples, QueryGrammar, type BuildSchemasOptions, type QueryDef, type QueryEngine, type Registry, type Type } from '@aeye/query';
import { a, type Bound, type Bundle } from '@aeye/schema';
import { Json } from '@fnloom/core';
import type { AuthoredFn } from '../authored.ts';
import { authoringAgent, authoringTool, type AuthoringAgent, type AuthoringSession, type ShowArgs } from '../authoring.ts';
import { argsTypeOf, signatureOf, type CompiledQuery, type Refusal } from './compile.ts';
import { QueryDraft, type QueryCheck, type QueryHow, type QueryPayload, type SavedQueryRef } from './shapes.ts';

/** A draft as the agent writes it: a saved query's draft, its `query` typed by the loaded types, and this request's args. */
export interface AuthoringDraft {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly query: QueryDef;
  readonly sorters?: string[];
  readonly args?: Record<string, Json>;
}

/** A saved query being changed (`edit_query`). */
export interface EditedQuery {
  readonly fn: string;
  /** Its name within the source (`orders_by_status`); an edit keeps it. */
  readonly local: string;
  readonly payload: QueryPayload;
}

/** How the run ended up with its fn, and the args to run it with for this request. */
export interface Chosen {
  readonly how: QueryHow;
  readonly why: string;
  readonly args: Record<string, Json>;
}

/** A saved query as the source reads it back (its fn, version and payload), or why it isn't one of its own. */
export type SavedQuery = { readonly fn: string; readonly version: number; readonly payload: QueryPayload } | { readonly problem: string };

/** Where an authoring draft stands: the draft check with the request's args checked too, and the first rows a clean read gives. */
export interface DraftTrial {
  readonly check: QueryCheck;
  readonly sample?: ReadonlyArray<Record<string, Json>>;
}

/** A worked example the instructions show: the request in words and the draft it gets. */
export interface AuthoringExample {
  readonly request: string;
  readonly draft: object;
}

/** What one source gives the authoring agent. */
export interface AuthoringSource {
  /** Its name: `hub`, or a database instance (`main`). */
  readonly source: string;
  /** What it is called in the agent's words (`the Shop database`, `the hub's data`). */
  readonly label: string;
  /** Whether queries here may write rows (each run after approval). */
  readonly writes: boolean;
  /** Whether the instructions teach writes at all (the hub's data is only ever read). */
  readonly teachesWrites: boolean;
  /** The engine queries are checked against and the grammar is bound over. */
  readonly engine: QueryEngine;
  /** Its worked examples. */
  readonly examples: readonly AuthoringExample[];
  /** One line per type (`orders (one per checkout)`), for `find_queries`. */
  typeLines(): string[];
  /** Its types as the `types` fn shows them, narrowed to these (and these fields, when given). */
  describeTypes(names: readonly string[], fields?: readonly string[]): string;
  /** Its saved queries that may fit some words (name, signature, what it does). */
  findSaved(text: string): Promise<Array<{ name: string; signature?: string | undefined; description: string }>>;
  /** A saved query of this source, as the run's person may see it. */
  saved(fn: string): Promise<SavedQuery>;
  /** Check a payload against the types as they are now. */
  compile(payload: QueryPayload): CompiledQuery | Refusal;
  /** Check a draft with this request's args, and read its first rows when it is a clean read. */
  tryDraft(draft: QueryDraft, args: Readonly<Record<string, Json>>, rows: number): Promise<DraftTrial>;
  /** Keep a checked draft as a query fn of this source. */
  save(draft: QueryDraft, extra: { args: Readonly<Record<string, Json>>; askedFor: string; replace?: boolean }): Promise<SavedQueryRef | { invalid: string } | { failed: string }>;
}

/** One authoring run's own state: its source, the query being edited, and what was chosen. */
export class QueryAuthoring {
  readonly source: AuthoringSource;
  readonly editing: EditedQuery | undefined;
  /** Rows a clean read's check shows the agent. */
  readonly sampleRows: number;
  #chosen: Chosen | undefined;

  constructor(input: { source: AuthoringSource; editing?: EditedQuery | undefined; sampleRows: number }) {
    this.source = input.source;
    this.editing = input.editing;
    this.sampleRows = input.sampleRows;
  }

  /** How the fn was come by, once it was saved or reused. */
  get chosen(): Chosen | undefined {
    return this.#chosen;
  }

  choose(chosen: Chosen): void {
    this.#chosen = chosen;
  }

  /** The engine's types of these names (all of them when none are named). */
  types(names: readonly string[]): Type[] {
    const all = this.source.engine.registry.typeList();
    return names.length === 0 ? all : all.filter((type) => names.includes(type.name));
  }

  /** The type names the agent may load: the engine's type names. */
  typeNames(): string[] {
    return this.source.engine.registry.typeList().map((type) => type.name);
  }
}

type Session = AuthoringSession<QueryAuthoring, AuthoringDraft>;

/** A query's param values, by name, as the model writes them. */
const ParamArgs = a.record(a.json());

/** A call written the way the chat model writes one. */
export function callText(fn: string, args: Readonly<Record<string, Json>>): string {
  return `${fn}(${JSON.stringify(args)})`;
}

/** The draft as the source checks and keeps it. */
function asDraft(draft: AuthoringDraft): QueryDraft {
  return { name: draft.name, title: draft.title, description: draft.description, query: Json.parse(draft.query), ...(draft.sorters === undefined ? {} : { sorters: draft.sorters }) };
}

/** The agent's job, step by step, with the source's worked examples, each written as the model writes the draft tool's args. */
function instructions(source: AuthoringSource, show: ShowArgs): string {
  return [
    `You write one saved query over ${source.label} for the request below, and nothing else. Work through the tools in order; each step unlocks the next.`,
    '',
    '1. find_queries with the request in plain words. It lists saved queries here that may fit, and the types (with what each holds).',
    '   A saved query that returns the same rows (other param values are fine) is the answer: call use_saved with its name and the args for this request.',
    '   When editing a saved query, it is listed first: load it with load_query.',
    '2. load_types with only the types the query needs (and load_query for a saved query you change). It shows each type\'s fields with every detail. Call query_syntax once if you are unsure how to write an expression, a join, a group or a function.',
    '3. draft the whole query. Rules:',
    '   - Use only the loaded types and their fields, by their exact names. A field is { "kind": "field-ref", "source": "<type>", "field": "<field>" }.',
    '   - The request names the fields it means. If it still leaves a choice between fields (a type with several dates: due, scheduled, created, updated), use the one it most likely means and say which field you used in "description". Never use a field the loaded types don\'t have.',
    '   - Join over a relation field: "joins": [{ "on": { "kind": "relation", "source": "orders", "field": "customer", "as": "customers" } }], then read joined fields with source "customers". Two types with no relation between them may be joined on matching fields ({ "on": { "kind": "type", "type": "<type>" }, "and": <the condition> }): it works, but no index helps it.',
    '   - Every value the request leaves open (a name, a date, a status) is a { "kind": "param", "name": "<name>" }, so the query is reused with other values; give this request\'s values in "args". Fixed values are literals.',
    '   - Name output fields with "as". No "limit" for a list (callers page it); only a fixed top-N ("the 5 largest") has its own limit.',
    '   - "name" is snake_case, "title" a few words, "description" one sentence on what it returns and what its params are for, in the exact type and field names (later requests are matched against it). "sorters" lists output fields a caller may sort by.',
    ...(source.teachesWrites
      ? ['   - Inserts, updates and deletes only when the request asks to change data; each run waits for the person\'s approval. An insert is { "kind": "insert", "into": "<table>", "rows": [{ "<field>": <value or param>, ... }] }: leave out the id (it fills itself in) and give every required field.']
      : ['   - Only reads (select): nothing here is changed by a query.']),
    '   - A time window ("last 30 days", "this month", "between May and June") needs both ends: a "between" with a "from" and a "to" param (or two comparisons). Give this request\'s dates in "args" as "YYYY-MM-DD", as the request states them. Look at the preview rows: if a window that should hold rows holds none, the condition is probably wrong.',
    '4. The draft is checked at once (and a read is run on a few rows for a preview). Fix every problem listed and draft again, whole.',
    '   A problem names where it is (a path such as "query.where.0.right"): change only what it names and keep the rest. Never send the same draft twice; if the same problem comes back, try another way of writing that part (query_syntax shows each one).',
    '5. Once it is clean, call save. Then answer in one line.',
    '',
    ...source.examples.flatMap((example) => [`Example. For "${example.request}", the draft is:`, show('draft', example.draft, 'draft')]),
  ].join('\n');
}

/** `find_queries`: the saved queries of this source that may fit, and its types by name. */
const findQueries = authoringTool<QueryAuthoring, AuthoringDraft, { text: string }>({
  name: 'find_queries',
  stage: 'find',
  description: 'Search the saved queries here by what the request wants, and list the types.',
  instructions: 'Call it first, with the request in a few plain words.',
  schema: a.object({ text: a.string().min(1).describe('What the request wants, in plain words.') }),
  async call({ text }, session) {
    const state = session.state;
    const hits = (await state.source.findSaved(text)).filter((hit) => hit.name !== state.editing?.fn);
    const found = [...(state.editing === undefined ? [] : [state.editing.fn]), ...hits.map((hit) => hit.name)];
    session.disclosure.markSearched('fn');
    session.disclosure.markAware('fn', found);
    session.disclosure.markAware('type', state.typeNames());
    return [
      state.editing === undefined ? '' : `Editing ${state.editing.fn}: ${state.editing.payload.description}`,
      hits.length === 0 ? 'No saved query fits.' : 'Saved queries that may fit:',
      ...hits.map((hit) => `- ${hit.name}${hit.signature === undefined ? '' : ` ${hit.signature}`}: ${hit.description}`),
      `Types of ${state.source.label} (${state.source.writes ? 'writes allowed, each after approval' : 'read-only'}): ${state.source.typeLines().join('; ')}.`,
      'Load the types you need with load_types.',
    ].filter((line) => line !== '').join('\n');
  },
});

/** `use_saved`: a saved query already does it; it runs with this request's args. */
const useSaved = authoringTool<QueryAuthoring, AuthoringDraft, { fn: string; args?: Record<string, Json> }>({
  name: 'use_saved',
  stage: 'find',
  description: 'Answer with a saved query find_queries listed that returns what was asked, run with this request\'s args.',
  schema: a.object({ fn: a.string().min(1), args: ParamArgs.optional().describe('The values for its params, by name.') }),
  when: (session) => session.disclosure.searched('fn') && session.state.editing === undefined,
  async call({ fn, args }, session) {
    const state = session.state;
    if (!session.disclosure.awareUnloaded('fn').includes(fn) && !session.disclosure.isLoaded('fn', fn)) { throw new Error(`${fn} was not listed by find_queries.`); }
    const stored = await state.source.saved(fn);
    if ('problem' in stored) { throw new Error(stored.problem); }
    const compiled = state.source.compile(stored.payload);
    if (!('query' in compiled)) { throw new Error(`${fn} no longer fits the types: ${compiled.problems.join(' ')} Write a new query instead.`); }
    const given = args ?? {};
    const signature = signatureOf(stored.fn, argsTypeOf(compiled, stored.payload.sorters, { page: 1, max: 1 }, stored.payload.optional));
    state.choose({ how: 'reused', why: `The saved ${stored.fn} already does this.`, args: given });
    const result: AuthoredFn = { fn: stored.fn, version: stored.version, signature, about: stored.payload.description, reused: true, call: callText(stored.fn, given) };
    session.finish(result);
    return `Using ${stored.fn}. Now answer in one line.`;
  },
});

/** `load_types`: the named types in full (fields with every detail, relations), only those, as the `types` fn shows them. */
const loadTypes = authoringTool<QueryAuthoring, AuthoringDraft, { types: string[]; fields?: string[] }>({
  name: 'load_types',
  stage: 'inspect',
  description: 'Show types in full, as the types fn does: their fields with kinds, choices, formats, ranges and descriptions, and their relations. Load only the types the query needs.',
  schema: a.object({
    types: a.array(a.string().min(1)).min(1).describe('Type names as find_queries listed them.'),
    fields: a.array(a.string().min(1)).optional().describe('Only these fields (`<type>.<field>`), when a type is too big to show whole.'),
  }),
  when: (session) => session.disclosure.awareUnloaded('type').length > 0,
  call({ types, fields }, session) {
    const known = session.state.typeNames();
    const unknown = types.filter((name) => !known.includes(name));
    if (unknown.length > 0) { throw new Error(`No type ${unknown.join(', ')}; the types are ${known.join(', ')}.`); }
    session.disclosure.markLoaded('type', types);
    return session.state.source.describeTypes(types, fields);
  },
});

/** `load_query`: a saved query's description, sorters and JSON, to change it or write one like it. */
const loadQuery = authoringTool<QueryAuthoring, AuthoringDraft, { fn: string }>({
  name: 'load_query',
  stage: 'inspect',
  description: 'Show a saved query find_queries listed: its description, sorters and its query JSON.',
  schema: a.object({ fn: a.string().min(1) }),
  when: (session) => session.disclosure.awareUnloaded('fn').length > 0,
  async call({ fn }, session) {
    const state = session.state;
    let payload: QueryPayload;
    if (state.editing?.fn === fn) {
      payload = state.editing.payload;
    } else {
      const stored = await state.source.saved(fn);
      if ('problem' in stored) { throw new Error(stored.problem); }
      payload = stored.payload;
    }
    session.disclosure.markLoaded('fn', [fn]);
    return [`${fn}: ${payload.description}`, `Sorters: ${payload.sorters.join(', ') || 'none'}`, `Query: ${JSON.stringify(payload.query)}`].join('\n');
  },
});

/** `query_syntax`: the expressions, functions and worked examples usable on the loaded types, once types are loaded. */
const querySyntax = authoringTool<QueryAuthoring, AuthoringDraft, Record<string, never>>({
  name: 'query_syntax',
  stage: 'inspect',
  description: 'Show the query language for the loaded types: every expression kind, the functions, and worked example queries.',
  schema: a.object({}),
  when: (session) => session.disclosure.loaded('type').length > 0 && !session.disclosure.isLoaded('docs', 'syntax'),
  call(_input, session) {
    const engine = session.state.source.engine;
    const types = session.state.types(session.disclosure.loaded('type'));
    session.disclosure.markLoaded('docs', ['syntax']);
    return [describeExprs(engine, types, 'all', 1), describeFunctions(engine, 'all', 1), describeQueryExamples(engine, 1)].join('\n\n');
  },
});

/** The draft: a saved query's draft whose `query` is in the query grammar, and this request's args. */
export const AuthoringDraftSchema: Bundle<AuthoringDraft, [Registry, BuildSchemasOptions?]> = QueryGrammar.result(QueryDraft.extend({
  query: a.ref('Query').describe('The query, typed by the loaded types.'),
  args: ParamArgs.optional().describe('This request\'s values for the query\'s params, by name.'),
}));

/** The draft's schema for this session: the query grammar bound over the loaded types. */
function draftSchema(session: Session): Bound<AuthoringDraft> {
  const state = session.state;
  return AuthoringDraftSchema.bind(state.source.engine.registry, { types: state.types(session.disclosure.loaded('type')) });
}

/** The query authoring agent for one source (its instructions name it and show its examples). Run it with the run's `ctx.ai()` and a `QueryAuthoring` over the same source. */
export const queryAuthoring = (source: AuthoringSource): AuthoringAgent<QueryAuthoring, AuthoringDraft> => authoringAgent<QueryAuthoring, AuthoringDraft>({
  name: 'query_author',
  description: 'Find or write one saved query for a request.',
  instructions: (show) => instructions(source, show),
  tools: [findQueries, useSaved, loadTypes, loadQuery, querySyntax],
  draft: { description: 'a saved query: name, title, description, the query, sorters, and this request\'s args.', schema: draftSchema },
  async check(draft, session) {
    const state = session.state;
    const problems: string[] = [];
    if (state.editing !== undefined && draft.name !== state.editing.local) { problems.push(`Keep the name "${state.editing.local}": this edits that query.`); }
    const trial = await state.source.tryDraft(asDraft(draft), draft.args ?? {}, state.sampleRows);
    problems.push(...trial.check.problems);
    const note = [
      trial.check.sql === undefined ? '' : `SQL: ${trial.check.sql}`,
      trial.check.signature === undefined ? '' : `Fn: ${trial.check.signature}`,
      ...(trial.check.notes ?? []).map((line) => `Note: ${line}`),
    ].filter((line) => line !== '').join('\n');
    return { problems, ...(trial.sample === undefined ? {} : { preview: [...trial.sample] }), ...(note === '' ? {} : { note }) };
  },
  async save(draft, session) {
    const state = session.state;
    const args = draft.args ?? {};
    const saved = await state.source.save(asDraft(draft), { args, askedFor: session.request, ...(state.editing === undefined ? {} : { replace: true }) });
    if (!('fn' in saved)) { throw new Error('invalid' in saved ? saved.invalid : saved.failed); }
    state.choose(state.editing === undefined
      ? { how: 'created', why: `No saved query did this, so ${saved.fn} was written: ${draft.description}`, args }
      : { how: 'edited', why: `Changed as asked; version ${String(saved.version)}. ${draft.description}`, args });
    const preview = session.lastCheck?.preview;
    return { fn: saved.fn, version: saved.version, signature: saved.signature, about: draft.description, reused: false, ...(preview === undefined ? {} : { preview }), call: callText(saved.fn, args) };
  },
});
