/**
 * The hub's reads: the operation behind each web read the hub also offers as a `read` fn (`HUB_READ_ENDPOINTS`), given
 * the endpoint's parsed body and who is looking. The web handlers and the hub's read fns both call these, so the
 * chat LLM and the browser see the same things, and a person's fn sees only what they could see in the browser:
 * a member sees their own runs, sessions and model calls; the system logs are an admin's.
 *
 * The reads of other modules' endpoints (resources, context, model limits) are those modules' own (`resources/fns.ts`,
 * `contextor/fns.ts`); `HubReadName` is every other read fn, so a new one fails to compile until it is answered here.
 */
import { reject } from '@ayepi/core';
import { compact, QualifiedName, type ItemSection, type ListName, type ListQuery, type ModelCall, type ModelCallId, type QueryFnArgs, type QueryFnResult, type Run } from '@fnloom/core';
import type { HUB_READ_ENDPOINTS, HubReadFnName } from '@fnloom/sdk';
import type { z } from 'zod';
import type { HubServices } from '../boot/index.ts';
import type { AccessScope } from '../access/index.ts';
import { typeDefinitions } from '../catalog/definitions.ts';
import type { Where } from '../store/index.ts';
import { HubGraph } from '../graph/graph.ts';
import { HubQuery } from '../query/service.ts';
import { listSources } from '../query/sources.ts';
import { knownSystem } from './admin-ops.ts';
import { someRows } from '../store/rows.ts';
import { visibleRun, visibleSession, visibleTurn, type Viewer } from './web/access.ts';
import { buildTree, treeRuns } from './web/runs.ts';
import { itemVersionsPage } from '../catalog/versions.ts';
import { systemView } from './web/systems.ts';
import { readingFor } from '../store/acting.ts';
import { ModelNames } from '../chat/model-visibility.ts';
import { ChatExporter, exportCosts } from '../chat/transfer/export.ts';

/** The read fns other modules answer. */
export type ForeignReadName = 'resource_list' | 'resource_read' | 'ctx_get' | 'model_limits' | 'update_status' | 'update_notes';
/** The read fns answered here. */
export type HubReadName = Exclude<HubReadFnName, ForeignReadName>;

/** What an endpoint answers: its response schema's output. */
type ResultOf<E> = E extends { readonly cfg: { readonly response: infer R extends z.ZodType } } ? z.output<R> : void;

/** One read: an endpoint's parsed body and who is looking in, the endpoint's response out. */
export type ReadOp<E extends { readonly cfg: { readonly body: z.ZodType } }> = (data: z.output<E['cfg']['body']>, who: Viewer) => Promise<ResultOf<E>>;

/** Every read answered here, by the name of the hub fn that offers it, and the one model call read (an admin's). */
export type HubReads = { readonly [N in HubReadName]: ReadOp<(typeof HUB_READ_ENDPOINTS)[N]> } & {
  modelCall(id: ModelCallId): Promise<ModelCall>;
  /** Any list by the query standard (the `query` endpoint and the hub fn `hub/query`). */
  query(data: QueryFnArgs, who: Viewer): Promise<QueryFnResult>;
  /** Every list's query, typed per list, for the list endpoints that take a `query`. */
  readonly lists: HubQuery;
};

/** How many rows a page holds when the reader doesn't say. */
const PAGE_SIZE = 50;
/** How many systems a list shows at most. */
const MAX_SYSTEMS = 500;

/** Refuse a reader who isn't an admin. */
function adminOnly(who: Viewer, what: string): void {
  if (who.role !== 'admin') { throw reject(403, 'ADMIN_ONLY', `only an admin can see ${what}`); }
}

/** The lists whose rows name models (`modelCalls`, `llmCalls`): blanked for someone the hub hides model names from. */
const MODEL_LISTS: ReadonlySet<ListName> = new Set(['modelCalls', 'llmCalls']);
/** The fields of those lists that name a model. */
const MODEL_FIELDS: ReadonlySet<string> = new Set(['model', 'provider', 'routedTo']);

/**
 * A query of a list that names models, by someone the hub hides model names from: refused when it searches its text or
 * filters or sorts by a model field (which would tell the names by elimination).
 */
function guardModelQuery(names: ModelNames, list: ListName, query: ListQuery): void {
  if (names.shown || !MODEL_LISTS.has(list)) { return; }
  const named = [...(query.filters ?? []), ...(query.sort ?? [])].some((part) => MODEL_FIELDS.has(part.field));
  if (named || (query.text ?? '') !== '') { throw reject(403, 'MODELS_HIDDEN', 'This hub doesn’t show you which models are used, so these calls can’t be searched or sorted by model.'); }
}

/** Whether a person may see one item's history: a fn, type or context item by its own sharing, the rest with their system. */
async function seesItem(hub: HubServices, access: AccessScope, section: ItemSection, name: string): Promise<boolean> {
  const qualified = QualifiedName.safeParse(name);
  if (!qualified.success) { return true; }
  if (section === 'fns') { const fn = await hub.catalog.fn(qualified.data); return fn === undefined || access.seesFn(fn); }
  if (section === 'types') { const type = await hub.catalog.type(qualified.data); return type === undefined || access.seesType(type); }
  if (section === 'context') { const item = await hub.catalog.context(qualified.data); return item === undefined || access.seesContext(item); }
  return true;
}

/** The reads on the hub's services. */
export function hubReads(hub: HubServices): HubReads {
  const { store, catalog, chat } = hub;
  const lists = new HubQuery(listSources(hub, hub.settings.queryEnv));
  const graph = new HubGraph({ store, catalog, limit: hub.settings.queryEnv.FNLOOM_GRAPH_LIMIT });
  const exporter = new ChatExporter({ store, clock: hub.clock });
  return {
    lists,
    graph: async (data, who) => graph.query(data, await hub.access.scope(who.id)),
    item_versions: async (data, who) => {
      const access = await hub.access.scope(who.id);
      if (!access.seesSystem(data.system) || !await seesItem(hub, access, data.section, data.name)) { throw reject(404, 'NO_SUCH_ITEM', `no item ${data.name} of ${data.system} you can see`); }
      return itemVersionsPage(store, data);
    },
    query: async (data, who) => {
      const names = await ModelNames.for(store, who);
      guardModelQuery(names, data.list, data.query);
      const found = await lists.query(data, who);
      return MODEL_LISTS.has(data.list) ? { ...found, items: names.rows(found.items) } : found;
    },
    types_get: async (data, who) => {
      const access = await hub.access.scope(who.id);
      return typeDefinitions(catalog, data.names, (record) => access.seesType(record));
    },
    runs_list: async (data, who) => {
      if (data.query !== undefined) { return lists.page('runs', data.query, who); }
      // a member sees the runs they started
      const where: Where<Run> = who.role === 'admin' ? {} : { actor: who.id };
      return store.table('runs').find({ where, order: [['createdAt', 'desc']], limit: data.limit ?? PAGE_SIZE, ...(data.cursor === undefined ? {} : { cursor: data.cursor }) });
    },
    run_get: (data, who) => visibleRun(hub, data.run, who),
    run_tree: async (data, who) => {
      const turn = await visibleTurn(hub, data.turn, who);
      // a branch's copy of a turn shows the original's tree (`Turn.copyOf`)
      const original = turn.copyOf === undefined ? turn : (await store.table('turns').get(turn.copyOf)) ?? turn;
      const { runs, calls } = await treeRuns(store, original.id);
      const tree = buildTree(original, runs, calls);
      if (tree === undefined) { throw reject(404, 'TURN_HAS_NO_RUNS', 'nothing has run in this turn yet'); }
      return (await ModelNames.for(store, who)).tree(tree);
    },
    llm_call: async (data, who) => {
      const call = await store.table('llmInteractions').get(data.id);
      if (call === undefined) { throw reject(404, 'LLM_CALL_NOT_FOUND', 'no such LLM call'); }
      await visibleRun(hub, call.run, who);
      return (await ModelNames.for(store, who)).interaction(call);
    },
    model_calls: async (data, who) => {
      const names = await ModelNames.for(store, who);
      if (data.query !== undefined) {
        guardModelQuery(names, 'modelCalls', data.query);
        const found = await lists.page('modelCalls', data.query, who);
        return { ...found, items: found.items.map((call) => names.modelCall(call)) };
      }
      if (who.role !== 'admin') {
        // a member reads the model calls of a run or session they can see
        if (data.run !== undefined) { await visibleRun(hub, data.run, who); }
        else { throw reject(403, 'ADMIN_ONLY', 'name a run of yours to see its model calls'); }
      }
      const found = await hub.metrics.calls.list(compact(data));
      return { ...found, items: found.items.map((call) => names.modelCall(call)) };
    },
    modelCall: async (id) => {
      const call = await hub.metrics.calls.get(id);
      if (call === undefined) { throw reject(404, 'MODEL_CALL_NOT_FOUND', 'no such model call'); }
      return call;
    },
    fns_metrics: (data) => hub.metrics.fns.metrics(compact(data)),
    // a person's chats and a chat's messages are read as them (`store/acting.ts`): plain reads, no hub work in them
    sessions_list: (data, who) => (data.query === undefined ? readingFor(who, () => chat.sessions.list(who.id, compact(data))) : lists.page('sessions', data.query, who)),
    session_messages: ({ session, ...page }, who) => readingFor(who, async () => {
      await visibleSession(hub, session, who);
      return chat.sessions.messages(session, who.id, compact(page));
    }),
    // a chat the person sees, as its Export gives it (`chat/transfer/export.ts`)
    chat_export: (data, who) => readingFor(who, async () => exporter.one(await visibleSession(hub, data.session, who), data.format ?? 'markdown', await exportCosts(store, who))),
    systems_list: async (data, who) => {
      if (data.query !== undefined) { return (await lists.page('systems', data.query, who)).items; }
      const records = await someRows(store.table('systems'), { order: [['name', 'asc']] }, MAX_SYSTEMS);
      return Promise.all(records.filter((r) => r.status !== 'removed').map((r) => systemView(hub, r)));
    },
    system_get: async (data) => systemView(hub, await knownSystem(hub, data.system)),
    system_fns: (data) => catalog.fns({ system: data.system }),
    system_logs: (data, who) => {
      adminOnly(who, 'a system\'s output');
      return hub.link.output.read(data, data.limit ?? LOG_LINES);
    },
    model_roles: () => hub.models.roles.list(),
  };
}

/** How many output lines `system_logs` returns when not asked. */
export const LOG_LINES = 500;
