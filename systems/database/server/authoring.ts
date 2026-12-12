/**
 * The query authoring agent behind `get_query` and `edit_query`, on one database: the shared agent
 * (`@fnloom/sdk/query`'s `queryAuthoring`, the same one the hub's data query runs) over this instance as its source.
 * The chat model only describes what it wants; the agent finds a saved query (`find_queries`, `use_saved`), loads only
 * the tables it needs as the `types` fn shows them (`load_types`), drafts against the real types, fixes what the check
 * finds and saves the clean draft as a `database/query` fn of this instance (a new version when editing).
 */
import { renderTypes, QueryAuthoring, TYPES_BUDGET_DEFAULT, type AuthoringSource, type EditedQuery } from '@fnloom/sdk/query';
import type { FnSearchPage, FnSearchQuery } from '@fnloom/core';
import { QUERY_KIND } from '../shared/index.ts';
import { QueryPayload } from '../shared/shapes.ts';
import type { DatabaseInstance } from './instance.ts';
import { queryInstance, type QueryRunCtx, type QueryService } from './queries.ts';

export { AuthoringDraftSchema, QueryAuthoring, callText, queryAuthoring, type AuthoringDraft, type Chosen, type EditedQuery } from '@fnloom/sdk/query';

/** The query draft the examples write: orders with a status and their customer, biggest first. */
export const EXAMPLE_DRAFT = {
  name: 'orders_by_status', title: 'Orders by status', description: 'Orders with a given status and their customer, biggest first; the status is a param.', sorters: ['total', 'customer'],
  query: {
    kind: 'select',
    fields: [
      { expr: { kind: 'field-ref', source: 'orders', field: 'id' }, as: 'id' },
      { expr: { kind: 'field-ref', source: 'orders', field: 'total' }, as: 'total' },
      { expr: { kind: 'field-ref', source: 'customers', field: 'name' }, as: 'customer' },
    ],
    from: { kind: 'type', type: 'orders' },
    joins: [{ on: { kind: 'relation', source: 'orders', field: 'customer', as: 'customers' }, joinType: 'inner' }],
    where: [{ kind: 'comparison', op: '=', left: { kind: 'field-ref', source: 'orders', field: 'status' }, right: { kind: 'param', name: 'status' } }],
    order: [{ expr: { kind: 'field-ref', source: 'orders', field: 'total' }, dir: 'desc' }],
  },
  args: { status: 'paid' },
};

/** An insert the examples write: one new customer, its name and email as params and a fixed tier. */
export const EXAMPLE_INSERT_DRAFT = {
  name: 'add_customer', title: 'Add a customer', description: 'Adds one customer with a name and an email; the tier starts as basic.', sorters: [],
  query: {
    kind: 'insert',
    into: 'customers',
    rows: [{ name: { kind: 'param', name: 'name' }, email: { kind: 'param', name: 'email' }, tier: { kind: 'literal', value: 'basic' } }],
  },
  args: { name: 'Dee', email: 'dee@example.com' },
};

/** A date window the examples write: orders placed between two date params, so both ends are checked. */
export const EXAMPLE_RANGE_DRAFT = {
  name: 'orders_placed_between', title: 'Orders placed between two days', description: 'Orders placed from a start day to an end day (both included), newest first; the two days are params.', sorters: ['placed', 'total'],
  query: {
    kind: 'select',
    fields: [
      { expr: { kind: 'field-ref', source: 'orders', field: 'id' }, as: 'id' },
      { expr: { kind: 'field-ref', source: 'orders', field: 'placed' }, as: 'placed' },
      { expr: { kind: 'field-ref', source: 'orders', field: 'total' }, as: 'total' },
    ],
    from: { kind: 'type', type: 'orders' },
    where: [{ kind: 'between', value: { kind: 'field-ref', source: 'orders', field: 'placed' }, lower: { kind: 'param', name: 'from' }, upper: { kind: 'param', name: 'to' } }],
    order: [{ expr: { kind: 'field-ref', source: 'orders', field: 'placed' }, dir: 'desc' }],
  },
  args: { from: '2026-10-01', to: '2026-10-31' },
};

/** The database's worked examples, as the instructions show them. */
const EXAMPLES = [
  { request: 'orders with a given status (paid now), biggest first, with the customer\'s name (after loading orders and customers)', draft: EXAMPLE_DRAFT },
  { request: 'add a customer with a name and an email (Dee, dee@example.com) (after loading customers)', draft: EXAMPLE_INSERT_DRAFT },
  { request: 'orders placed in October 2026, newest first (after loading orders)', draft: EXAMPLE_RANGE_DRAFT },
];

/** What a database's authoring run is made from: the instance, its query service, the run's hub side and its search. */
export interface DatabaseAuthoringInput {
  readonly here: DatabaseInstance;
  readonly queries: QueryService;
  readonly run: QueryRunCtx;
  readonly search: (query: FnSearchQuery) => Promise<FnSearchPage>;
  readonly editing?: EditedQuery | undefined;
  readonly sampleRows: number;
}

/** One database as the shared authoring agent's source. */
export function databaseSource(input: DatabaseAuthoringInput): AuthoringSource {
  const { here, queries, run } = input;
  return {
    source: here.instance,
    label: `the ${here.config.label} database`,
    writes: here.writes,
    teachesWrites: true,
    engine: here.catalog.engine,
    examples: EXAMPLES,
    typeLines: () => here.catalog.tableList(),
    describeTypes: (names, fields) => renderTypes(here.catalog.typeEntries(here.config.label), {
      budget: TYPES_BUDGET_DEFAULT, args: { types: [...names], ...(fields === undefined ? {} : { fields: [...fields] }) }, places: [],
    }, 'row').text,
    findSaved: async (text) => (await input.search({ text, kinds: [QUERY_KIND], instance: here.instance, items: ['fn'], available: false, limit: 6 })).items
      .map((hit) => ({ name: hit.name, ...(hit.signature === undefined ? {} : { signature: hit.signature }), description: hit.description })),
    saved: async (fn) => {
      const stored = await run.getFn(fn);
      const payload = QueryPayload.safeParse(stored.payload);
      if (stored.kind !== QUERY_KIND || !payload.success || payload.data.source !== here.instance) { return { problem: `${fn} is not a saved query of this database.` }; }
      return { fn: stored.fn, version: stored.version, payload: payload.data };
    },
    compile: (payload) => here.compile(payload),
    tryDraft: (draft, args, rows) => queries.tryDraft(here, draft, args, rows),
    save: (draft, extra) => queries.save(here, draft, extra, run),
  };
}

/** A database's authoring run state (`QueryAuthoring` over `databaseSource`). */
export function databaseAuthoring(input: DatabaseAuthoringInput): QueryAuthoring {
  return new QueryAuthoring({ source: databaseSource(input), editing: input.editing, sampleRows: input.sampleRows });
}

/** A saved query's name within its instance, from its fn (`database/main.orders` → `orders`). */
export function localName(fn: string): string | undefined {
  const local = queryInstance(fn)?.local;
  return local === undefined ? undefined : local.slice(local.indexOf('.') + 1);
}
