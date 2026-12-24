/**
 * One `ListSource` per list of `LIST_FIELDS`: how each reads its rows (bounded, narrowed to what the viewer may see
 * through the list's own endpoint), and how each field reads off a row. What the store can answer is pushed down to
 * it (exact column filters, number and date bounds on columns, a sort on number columns), so the scan bound cuts the
 * right rows. The filtering, free text, sorting and paging are the shared evaluator's (`evaluate.ts`), which applies
 * every filter again; when the scan stopped at its bound, the page says `partial`. The context list is the database's
 * whole (`contexts.ts`): SQL filters, sort and page, and the one hybrid search for its text.
 */
import { reject } from '@ayepi/core';
import { PeopleRules } from '../access/people.ts';
import { isLiveModel, offeredInChat, wantsDeprecated, withoutDeprecated, onChatGPTPlan, priceBand, type Capabilities, type ModelInfo, type ModelListRow, type ModelRoleView } from '@fnloom/core';
import {
  familyOf, promptTokenCount, type Actor, SessionSummary, runCount, type ContextListItem, type FieldValueOption, type FnRecord,
  type GraphNode, type ListField, type ListName, type ListQuery, type LlmInteraction, type LlmSummary, type ModelCall, type Notification, type Page, type ResourceRecord, type Run, type SystemView, type TypeRecord,
} from '@fnloom/core';
import type { AccessService } from '../access/index.ts';
import type { HubServices } from '../boot/index.ts';
import { systemView } from '../api/web/systems.ts';
import { HubGraph } from '../graph/graph.ts';
import { GraphSource } from '../graph/source.ts';
import type { FnSearch } from '../fns/index.ts';
import type { SearchDecisions } from '../fns/decided.ts';
import { ContextSource } from './contexts.ts';
import {
  FN_COLUMNS, FN_TEXT, GROUP_COLUMNS, GROUP_TEXT, LLM_CALL_COLUMNS, LLM_CALL_TEXT, MODEL_CALL_COLUMNS, MODEL_CALL_TEXT, NOTIFICATION_COLUMNS, NOTIFICATION_TEXT,
  RESOURCE_COLUMNS, RESOURCE_TEXT, RUN_COLUMNS, RUN_TEXT, SESSION_COLUMNS, SESSION_TEXT, TYPE_COLUMNS, TYPE_TEXT, USER_COLUMNS, USER_TEXT,
} from './columns.ts';
import { SqlSource } from './sql-source.ts';
import type { Order, Table, Where } from '../store/index.ts';
import { evaluate, valuesOf, type Evaluation } from './evaluate.ts';
import type { FieldAccessors, ListSource, QueryViewer } from './index.ts';
import type { QueryEnv } from './env.ts';
import { isHubUri } from '../resources/rules.ts';
import { ownSessionsOnly, resourceVisible, sessionVisible, typeVisible } from '../store/visibility.ts';

/** Each list's row: the record its endpoint lists. */
export interface ListRows {
  resources: ResourceRecord;
  fns: FnRecord;
  runs: Run;
  modelCalls: ModelCall;
  llmCalls: LlmSummary;
  sessions: SessionSummary;
  contexts: ContextListItem;
  notifications: Notification;
  systems: SystemView;
  types: TypeRecord;
  graph: GraphNode;
  users: Actor;
  groups: Actor;
  models: ModelListRow;
}

/** What the LLM-calls list leaves in the database: each call's request and response, which it never shows. */
const LLM_UNREAD: Partial<LlmInteraction> = { request: { messages: [] }, response: undefined };

/** Every list's source by name. */
export type ListSources = { readonly [L in ListName]: ListSource<L, ListRows[L]> };

/** The rows a source read, and whether the read stopped at the scan bound with more rows left unread. */
export interface Scan<Row> {
  readonly rows: readonly Row[];
  readonly partial: boolean;
}

/** How a source reads the rows a query looks at: bounded, and only what the viewer may see. */
type Load<Row> = (viewer: QueryViewer, query: ListQuery) => Promise<Scan<Row>>;

/** A source over rows it reads whole, evaluated by the shared evaluator. */
export class RowsSource<L extends ListName, Row> implements ListSource<L, Row> {
  readonly list: L;
  readonly fields: FieldAccessors<L, Row>;
  readonly #load: Load<Row>;
  readonly #how: Evaluation<L, Row>;
  readonly #page: number;

  constructor(options: { list: L; fields: FieldAccessors<L, Row>; load: Load<Row>; search?: (row: Row) => string; page: number }) {
    this.list = options.list;
    this.fields = options.fields;
    this.#load = options.load;
    this.#how = { list: options.list, fields: options.fields, search: options.search };
    this.#page = options.page;
  }

  async page(query: ListQuery, viewer: QueryViewer): Promise<Page<Row> & { total: number; partial?: true }> {
    const scan = await this.#load(viewer, query);
    return { ...evaluate(scan.rows, query, this.#how, this.#page), ...(scan.partial ? { partial: true as const } : {}) };
  }

  async values(field: ListField<L>, prefix: string | undefined, limit: number, viewer: QueryViewer): Promise<FieldValueOption[]> {
    return valuesOf((await this.#load(viewer, {})).rows, this.#how, field, prefix, limit);
  }
}

/** A list whose rows are shown as another shape (a chat as its summary, a call without its prompt): the same reads. */
function mappedSource<L extends ListName, Out, Row extends Out>(inner: ListSource<L, Row>, present: (row: Row) => Out, fields: FieldAccessors<L, Out>): ListSource<L, Out> {
  return {
    list: inner.list,
    // a field reads the same off the row and its shown shape (the shape keeps every field a list names)
    fields,
    page: async (query, viewer, options) => {
      const found = await inner.page(query, viewer, options);
      return { ...found, items: found.items.map(present) };
    },
    values: (field, prefix, limit, viewer) => inner.values(field, prefix, limit, viewer),
  };
}

/** Refuse a viewer who isn't an admin. */
function adminOnly(viewer: QueryViewer, what: string): void {
  if (viewer.role !== 'admin') { throw reject(403, 'ADMIN_ONLY', `only an admin can list ${what}`); }
}

/**
 * Read the rows a where matches in an order, up to the scan bound, saying whether rows were left unread. `unread`: large
 * fields the list never shows, left in the database (`TableQuery.unread`).
 */
async function newest<Row, Key>(table: Table<Row, Key>, where: Where<Row>, order: Order<Row>, max: number, unread?: Readonly<Record<string, unknown>>): Promise<Scan<Row>> {
  const out: Row[] = [];
  let cursor: string | undefined;
  do {
    const page = await table.find({ where, order, limit: Math.min(500, max - out.length), ...(cursor === undefined ? {} : { cursor }), ...(unread === undefined ? {} : { unread }) });
    out.push(...page.items);
    cursor = page.cursor;
  } while (cursor !== undefined && out.length < max);
  return { rows: out, partial: cursor !== undefined };
}

/** A scan's rows changed by a function, keeping whether it was partial. */
async function mapped<Row, Out>(scan: Promise<Scan<Row>>, change: (rows: readonly Row[]) => Out[] | Promise<Out[]>): Promise<Scan<Out>> {
  const read = await scan;
  return { rows: await change(read.rows), partial: read.partial };
}

/** A span in milliseconds, when both ends are known. */
function span(from: number | undefined, to: number | undefined): number | undefined {
  return from === undefined || to === undefined ? undefined : Math.max(0, to - from);
}

/** The tokens a model call used, where its modality counts them. */
function callTokens(call: ModelCall): number | undefined {
  const units = call.units;
  switch (units.modality) {
    case 'chat': return promptTokenCount(units) + units.output + (units.reasoning ?? 0);
    case 'embed': case 'decide': return units.tokens;
    case 'image': case 'transcribe': case 'speech': return undefined;
  }
}

/** The LLM-calls list's fields, off a call or its summary alike. */
const llmFields: FieldAccessors<'llmCalls', LlmSummary> = {
  model: (c) => c.model, system: (c) => c.system, status: (c) => c.status, session: (c) => c.session, cost: (c) => c.cost,
  tokens: (c) => (c.usage === undefined ? undefined : c.usage.input + c.usage.output), duration: (c) => span(c.startedAt ?? c.queuedAt, c.endedAt),
  createdAt: (c) => c.queuedAt,
};

/** The chats list's fields, off a chat or its summary alike. */
const sessionFields: FieldAccessors<'sessions', SessionSummary> = {
  title: (s) => s.title, agent: (s) => s.agent, status: (s) => s.status, archived: (s) => s.archived, folder: (s) => s.folder, createdAt: (s) => s.createdAt, updatedAt: (s) => s.updatedAt,
};

/** Every list's source over the hub's services. */
export function listSources(
  hub: Pick<HubServices, 'store' | 'catalog'> & ModelReads & { readonly access: Pick<AccessService, 'scope'>; readonly fns: { readonly search: Pick<FnSearch, 'search'>; readonly decisions?: Pick<SearchDecisions, 'setting'> }; readonly capabilities?: Pick<Capabilities, 'has'> },
  settings: QueryEnv,
): ListSources {
  const { store } = hub;
  // on a hub for one person the people and groups lists show only its owner: the people it keeps are never named
  const people = hub.capabilities === undefined ? undefined : new PeopleRules({ store, capabilities: hub.capabilities });
  const shownActors = people === undefined ? {} : { shown: () => people.shownActors() };
  const max = settings.FNLOOM_QUERY_SCAN;
  const page = settings.FNLOOM_QUERY_PAGE;
  const sql = { store, access: hub.access, page, scan: max, total: true } as const;
  return {
    // a resource is listed to whoever sees it, by the database (`resourceVisible`): a system's by its roots, checked again
    // on each row; a file the hub keeps by its own record, which only the database reads
    resources: new SqlSource({
      ...sql, list: 'resources', table: 'resources', columns: RESOURCE_COLUMNS, text: RESOURCE_TEXT,
      visible: (viewer) => ({ sql: (dialect) => resourceVisible(dialect, viewer) }),
      sees: (access, row) => (isHubUri(row.uri) ? access.admin || access.viewer !== undefined : access.seesRoot(row.uri)),
      fields: {
        name: (r) => r.stat.name, system: (r) => r.system, family: (r) => familyOf(r.stat.format, r.stat.mime), source: (r) => r.source?.from ?? 'system',
        forms: (r) => r.forms ?? [], size: (r) => r.stat.size, seenAt: (r) => r.seenAt, modifiedAt: (r) => r.stat.modifiedAt,
      },
    }),
    fns: new SqlSource({
      ...sql, list: 'fns', table: 'fns', columns: FN_COLUMNS, text: FN_TEXT, inHub: ['runs', 'failures'],
      allow: (viewer) => { adminOnly(viewer, 'fns'); },
      fields: {
        name: (f) => f.name, system: (f) => f.system, kind: (f) => f.decl.kind, available: (f) => f.available === true, paused: (f) => f.paused,
        disabled: (f) => f.disabled, runs: (f) => runCount(f.stats.outcomes), failures: (f) => f.stats.outcomes.failed + f.stats.outcomes['invalid-input'],
        averageCost: (f) => f.stats.averageCost, averageTime: (f) => f.stats.averageTime, lastRunAt: (f) => f.stats.lastRunAt, updatedAt: (f) => f.updatedAt,
      },
    }),
    runs: new SqlSource({
      ...sql, list: 'runs', table: 'runs', columns: RUN_COLUMNS, text: RUN_TEXT,
      // a member sees the runs they started
      own: (viewer) => (viewer.role === 'admin' ? [] : [{ field: 'actor', op: 'is', value: viewer.id }]),
      fields: {
        fn: (r) => r.fn, system: (r) => r.system, status: (r) => r.status, session: (r) => r.session, actor: (r) => r.actor, cost: (r) => r.cost,
        duration: (r) => span(r.startedAt ?? r.createdAt, r.endedAt), createdAt: (r) => r.createdAt, endedAt: (r) => r.endedAt,
      },
    }),
    modelCalls: new SqlSource({
      ...sql, list: 'modelCalls', table: 'modelCalls', columns: MODEL_CALL_COLUMNS, text: MODEL_CALL_TEXT,
      // a member sees the model calls of their own chats, the chats read by the database in the same query
      ownSql: (viewer) => (viewer.role === 'admin' ? [] : [{ sql: () => ownSessionsOnly({ actor: viewer.id }, 'modelCalls') }]),
      fields: {
        modality: (c) => c.modality, model: (c) => c.model, provider: (c) => c.provider, system: (c) => c.system, status: (c) => c.status, session: (c) => c.session,
        cost: (c) => c.cost, tokens: callTokens, duration: (c) => c.total, createdAt: (c) => c.startedAt,
      },
    }),
    // a call's request and response (whole prompts and answers) are never listed, so they are never read
    llmCalls: mappedSource(new SqlSource({
      ...sql, list: 'llmCalls', table: 'llmInteractions', columns: LLM_CALL_COLUMNS, text: LLM_CALL_TEXT, unread: LLM_UNREAD, fields: llmFields,
      allow: (viewer) => { adminOnly(viewer, 'LLM calls'); },
    }), ({ request: _request, response: _response, ...summary }): LlmSummary => summary, llmFields),
    // a person's own chats and the ones shared with them, never an A/B compare's forks or subagents' chats
    sessions: mappedSource(new SqlSource({
      ...sql, list: 'sessions', table: 'sessions', columns: SESSION_COLUMNS, text: SESSION_TEXT, fields: sessionFields,
      own: () => [{ field: 'forkOf', op: 'empty' }, { field: 'subagentOf', op: 'empty' }],
      ownSql: (viewer) => [{ sql: () => sessionVisible({ actor: viewer.id }) }],
    }), (s) => SessionSummary.parse(s), sessionFields),
    // the database's whole: SQL filters, sort and page, and the one hybrid search for text (`contexts.ts`)
    contexts: new ContextSource({ store, access: hub.access, search: hub.fns.search, decisions: hub.fns.decisions, page, scan: max }),
    // the database's whole: a person's own, filtered, matched by kind, title and body, sorted and paged in SQL
    notifications: new SqlSource({
      list: 'notifications', table: 'notifications', store, access: hub.access, columns: NOTIFICATION_COLUMNS, text: NOTIFICATION_TEXT, page, scan: max,
      own: (viewer) => [{ field: 'user', op: 'is', value: viewer.id }],
      fields: { kind: (n) => n.reason, read: (n) => n.read, createdAt: (n) => n.createdAt },
    }),
    systems: new RowsSource({
      list: 'systems', page,
      load: (viewer) => {
        adminOnly(viewer, 'systems');
        return mapped(newest(store.table('systems'), {}, [['name', 'asc']], max), (records) => Promise.all(records.filter((r) => r.status !== 'removed').map((r) => systemView(hub, r))));
      },
      fields: {
        name: (s) => s.name, status: (s) => s.status, version: (s) => s.version, instances: (s) => s.counts.instances, fns: (s) => s.counts.fns,
        context: (s) => s.counts.context, types: (s) => s.counts.types, parts: (s) => s.counts.parts, pending: (s) => s.counts.pending, refusals: (s) => s.counts.refusals,
        lastSeenAt: (s) => s.lastSeenAt,
      },
    }),
    // a type is listed to whoever sees it: its system, and its audience when it has one (a database's table types), in SQL
    types: new SqlSource({
      ...sql, list: 'types', table: 'types', columns: TYPE_COLUMNS, text: TYPE_TEXT, inHub: ['references'],
      visible: (viewer) => ({ sql: (dialect) => typeVisible(dialect, viewer) }), sees: (access, row) => access.seesType(row),
      fields: {
        name: (t) => t.name, system: (t) => t.system, instance: (t) => t.instance, references: (t) => t.references.length, updatedAt: (t) => t.updatedAt,
      },
    }),
    // the graph's nodes, as the viewer may see them: the graph builds them for the query's text and filters
    graph: new GraphSource({ graph: new HubGraph({ store, catalog: hub.catalog, limit: settings.FNLOOM_GRAPH_LIMIT }), access: hub.access, page }),
    // SSO: people and groups (admins), the actors table's rows of that kind, all in SQL
    users: new SqlSource({
      list: 'users', table: 'actors', store, access: hub.access, columns: USER_COLUMNS, text: USER_TEXT, page, scan: max,
      allow: (viewer) => { adminOnly(viewer, 'people'); }, own: () => [{ field: 'kind', op: 'is', value: 'user' }], ...shownActors,
      fields: {
        name: (a) => a.name, email: (a) => (a.kind === 'user' ? a.email : undefined), role: (a) => (a.kind === 'user' ? a.role : undefined),
        disabled: (a) => a.disabled, createdAt: (a) => a.createdAt,
      },
    }),
    groups: new SqlSource({
      list: 'groups', table: 'actors', store, access: hub.access, columns: GROUP_COLUMNS, text: GROUP_TEXT, page, scan: max,
      allow: (viewer) => { adminOnly(viewer, 'groups'); }, own: () => [{ field: 'kind', op: 'is', value: 'group' }], ...shownActors,
      fields: { name: (a) => a.name, createdAt: (a) => a.createdAt },
    }),
    // every model the providers offer (admins), one row per provider and id, with the roles each fills now; deprecated
    // ones only when the query asks (`includeDeprecated`, or a filter on `deprecated`), so nobody picks one by mistake
    models: new RowsSource({
      list: 'models', page,
      load: async (viewer, query) => {
        adminOnly(viewer, 'models');
        const rows = await modelRows(hub);
        return { rows: withoutDeprecated(rows, { includeDeprecated: wantsDeprecated(query) }), partial: false };
      },
      search: (m) => `${m.name} ${m.id} ${m.provider} ${m.capabilities.join(' ')}`,
      fields: {
        name: (m) => m.name, provider: (m) => m.provider, can: (m) => m.capabilities, band: (m) => priceBand(m), input: (m) => m.pricing?.input, output: (m) => m.pricing?.output,
        context: (m) => m.contextWindow, inPicker: (m) => offeredInChat(m), inRole: (m) => m.roles.length > 0, deprecated: (m) => m.deprecated === true,
      },
    }),
  };
}

/** What the models list reads: the hub AI's models and its roles' choices (absent on a hub built without them, in tests). */
type ModelReads = {
  readonly execution?: { readonly llm: { models(): Promise<readonly ModelInfo[]> } };
  readonly models?: { readonly roles: { list(): Promise<readonly ModelRoleView[]> } };
};

/** Every live model once per provider and id, with the roles whose choice resolves to it. */
async function modelRows(hub: ModelReads): Promise<ModelListRow[]> {
  const [models, roles] = await Promise.all([hub.execution?.llm.models() ?? Promise.resolve([]), hub.models?.roles.list() ?? Promise.resolve([])]);
  const rows = new Map<string, ModelListRow>();
  for (const model of models) {
    if (!isLiveModel(model) || onChatGPTPlan(model)) { continue; }
    const key = `${model.provider} ${model.id}`;
    if (rows.has(key)) { continue; }
    const using = roles.filter((role) => role.resolved !== undefined && 'model' in role.resolved && role.resolved.model === model.id).map((role) => role.role);
    rows.set(key, { ...model, roles: using });
  }
  return [...rows.values()];
}
