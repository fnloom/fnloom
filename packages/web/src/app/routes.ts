/**
 * Every page is a URL, so a refresh returns to the same place: the chat and its session, the inbox and its filter,
 * each settings section, the admin pages and the system being looked at. Route names and the values a URL part may
 * take are defined here once; links are made with `links` so they can't point at a page that doesn't exist. Each
 * page's query is declared once too (`QUERIES`): links take its input, and pages read its keys (`useRouteQuery`), so a
 * renamed or misspelled key breaks both at compile time.
 */
import {
  GuideStepId, type HubMcpId, type InstanceName, LlmInteractionId, ModelCallId, ModelRole, NotificationId, PairingId, SearchItemKind, splitName, ResourceUri, RunId, SessionId, TurnId, type MessageId, type Notification, type NotificationAlso, type NotificationLink, QualifiedName, type SystemName, type SystemPageArea,
} from '@fnloom/core';
import type { RouteLocationRaw, RouteRecordRaw } from 'vue-router';
import { z } from 'zod';
import { FnTab, InstanceTab, LimitsTab, McpTab, ModelsTab, PartTab, ReviewTab, SystemTab } from '../admin/sections.ts';
import { LlmCallTab, RunTab, TAB_KEYS } from '../chat/logic/inspect.ts';
import { VariantParam } from '../chat/logic/compare.ts';
import { BrowserQuery } from '../resources/logic/browse.ts';
import { ContextBrowseQuery, ContextItemQuery } from '../context/logic/context.ts';
import { GraphUrl } from '../graph/url.ts';
import { DataSetsUrl, RecordsUrl, typeParts } from '../data/logic/data.ts';
import { InboxFilter } from '../state/inbox.ts';
import { NOTICE_VIAS, OPEN_KEY, VIA_KEY, type NoticeVia } from '../state/push-payload.ts';
import { REPLY_KEY, REPLY_PATH } from '../state/notice-push.ts';
import { NEEDS_APPROVAL, queryParam } from '../state/query.ts';
import { alsoParam } from '../runs/logic.ts';
import { CatalogFilterChoice } from '../components/events/logic.ts';
import { ListingFilter } from '../admin/state/marketplace.ts';

declare module 'vue-router' {
  interface RouteMeta {
    /** Reachable signed out. */
    public?: boolean;
    /** Drawn without the shell's navigation. */
    bare?: boolean;
    /** The page's name in the tab title. */
    title?: string;
    /** Only admins may open it (set on the admin area's parent route). */
    admin?: boolean;
    /** Routes of one group share their page: moving between them keeps it mounted (the chat's list, session and tree). */
    group?: string;
    /** The page draws its own header with the navigation button, so a compact shell shows no top bar over it (an open chat). */
    ownHeader?: boolean;
  }
}

/** The route names. */
export const ROUTES = {
  signIn: 'sign-in',
  chat: 'chat',
  session: 'session',
  turnTree: 'turn-tree',
  inbox: 'inbox',
  /** The reply page of a chat notice (`hub/notify_me`): its buttons and a text box, sent into its chat. */
  reply: 'reply',
  admin: 'admin',
  /** The admin area's frame (`/admin`, its nav over each admin page): extensions add admin pages under it by this name. */
  adminArea: 'admin-area',
  systems: 'systems',
  /** Browse systems: the marketplace sources' listings, to install from. */
  marketplace: 'marketplace',
  /** One listing's details: its fns, sign-ins, README and screenshots, with Install. */
  marketplaceListing: 'marketplace-listing',
  system: 'system',
  review: 'review',
  instance: 'instance',
  fn: 'fn',
  fns: 'fns',
  models: 'models',
  limits: 'limits',
  policies: 'policies',
  actorSettings: 'actor-settings',
  chatSettings: 'chat-settings',
  /** People: the tabs extensions add (`/admin/people/<id>`); a hub for one person has none. */
  people: 'people',
  /** A page fnloom Pro or Enterprise adds, shown locked while no extension brings it (`/admin/pro/<feature>`, `pro/`). */
  proFeature: 'pro-feature',
  runs: 'runs',
  /** One run for its own person (and admins), `/run/<run>`: where a run outside any chat opens. */
  run: 'run',
  /** A new saved llm fn (`/llm-fns/new`), for everyone. */
  newLlmFn: 'new-llm-fn',
  /** One saved llm fn to change (or view), `/llm-fns/hub/<name>`. */
  llmFn: 'llm-fn',
  /** The fns the signed-in person saved (`/my-fns`), for everyone: llm fns, code fns, api fns, with New llm fn. */
  myFns: 'my-fns',
  /** The Vault for each person (`/vault`): what they may use, what waits for their own value, what they declared. */
  vault: 'vault',
  /** One vault entry (`/vault/<name>`), with its set form (`?set=shared|mine`). */
  vaultEntry: 'vault-entry',
  /** Admin › Vault (`/admin/vault`): every entry, those waiting for a value first. */
  adminVault: 'admin-vault',
  /** One vault entry in the admin area (`/admin/vault/<name>`). */
  adminVaultEntry: 'admin-vault-entry',
  llmCalls: 'llm-calls',
  modelCalls: 'model-calls',
  /** Admin › Workers (`/admin/workers`): the hub's workers, the switch, the work queue and how responsive the hub is. */
  adminWorkers: 'admin-workers',
  /** Admin › Events (`/admin/events`): every event type, its switches, counts and listeners. */
  adminEvents: 'admin-events',
  /** Admin › Events › Log (`/admin/events/log`): the live tail and history of every event. */
  adminEventLog: 'admin-event-log',
  /** One event in the admin area (`/admin/events/log/<id>`). */
  adminEvent: 'admin-event',
  /** Admin › Events › Listeners (`/admin/events/listeners`): every durable consumer and the hooks by owner. */
  adminEventListeners: 'admin-event-listeners',
  /** Admin › Events › Webhooks (`/admin/events/webhooks`): every inbound webhook endpoint. */
  adminWebhooks: 'admin-webhooks',
  /** Admin › Events › Settings (`/admin/events/settings`): who may make hooks, presets, caps, the kill switch. */
  adminEventSettings: 'admin-event-settings',
  /** One event for anyone who may see it (`/event/<id>`): "Events about this" and "My events" lead here. */
  event: 'event',
  mcps: 'mcps',
  mcp: 'mcp',
  pair: 'pair',
  resources: 'resources',
  explore: 'explore',
  context: 'context',
  contextItem: 'context-item',
  graph: 'graph',
  data: 'data',
  dataType: 'data-type',
  connect: 'connect',
  /** A page a system adds (item 9): `/s/<system>/<page>/<path…>`, drawn by its client build. */
  systemPage: 'system-page',
  /** A system's admin page (`area: 'admin'`), drawn inside the admin area: `/admin/s/<system>/<page>/<path…>`. */
  adminSystemPage: 'admin-system-page',
  settings: 'settings',
  /** Every guide: the Setup guide and the topic tours. */
  guides: 'guides',
  /** The Setup guide, open on one step. */
  setupGuide: 'setup-guide',
  design: 'design',
  notFound: 'not-found',
} as const;
export type RouteName = (typeof ROUTES)[keyof typeof ROUTES];

/** The settings sections, each its own URL. */
export const SettingsSection = z.enum(['appearance', 'app', 'notifications', 'account', 'connections', 'hub', 'updates', 'license']);
export type SettingsSection = z.infer<typeof SettingsSection>;

/** The panels a chat can have open besides inspectors. */
export const ChatPanel = z.enum(['settings', 'people', 'model']);
export type ChatPanel = z.infer<typeof ChatPanel>;

/** Which chats the list shows. */
export const ChatsView = z.enum(['active', 'archived']);
export type ChatsView = z.infer<typeof ChatsView>;

/**
 * The chat's query, shared by the list, a session and a turn's tree: the list's search (`q`) and view (`chats`), the
 * panels open over a session (a run, an LLM call, an answer's turn details, a resource, settings), and their tabs.
 */
const CHAT_QUERY = z.object({
  q: z.string(), chats: ChatsView,
  /** Debug mode: the thread shows the messages and parts it hides. */
  debug: z.literal('1'),
  run: RunId, llm: LlmInteractionId, details: TurnId, resource: ResourceUri, panel: ChatPanel,
  /** A/B compare: the compared turn open over the chat, and the variant shown first (on a phone, the one tab shown). */
  compare: TurnId, v: VariantParam,
  [TAB_KEYS.run]: RunTab, [TAB_KEYS.llm]: LlmCallTab,
  /** A widget's drill levels (`TableLevels` as JSON: whose, and each step's fn, crumb and args). */
  level: z.string(),
}).partial();

/** Which of a notification's links the inbox opens it by (`?via=`). */
export const NoticeViaSchema = z.enum(NOTICE_VIAS);

/** Each page's query keys and the values they take; a page without an entry takes no query. */
export const QUERIES = {
  /** Where to go after, and why a provider sign-in failed (the hub's redirect back says). */
  [ROUTES.signIn]: z.object({ next: z.string(), problem: z.string() }).partial(),
  [ROUTES.chat]: CHAT_QUERY,
  [ROUTES.session]: CHAT_QUERY,
  [ROUTES.turnTree]: CHAT_QUERY,
  /** The search and filter, and a notification to open (a push's click), by its main link or its second (`via=also`, a push's action). */
  [ROUTES.inbox]: z.object({ q: z.string(), filter: InboxFilter, [OPEN_KEY]: NotificationId, [VIA_KEY]: NoticeViaSchema }).partial(),
  /** The notice to answer (a push's Reply, or a tap on an answerable notice). */
  [ROUTES.reply]: z.object({ [REPLY_KEY]: NotificationId }).partial(),
  [ROUTES.systems]: z.object({ pairing: PairingId, q: z.string() }).partial(),
  /** The search, and which listings show (`ListingFilter`: not installed when absent). */
  [ROUTES.marketplace]: z.object({ q: z.string(), show: ListingFilter }).partial(),
  /** The section the Parts tab shows, and the Graph tab's filters. */
  [ROUTES.system]: GraphUrl.extend({ part: PartTab.optional() }),
  [ROUTES.review]: GraphUrl.extend({ part: PartTab.optional() }),
  [ROUTES.models]: z.object({ q: z.string(), role: ModelRole, model: z.string(), decision: z.literal('1'), search: SearchItemKind, classifier: z.literal('1'), images: z.literal('1'), embedder: z.literal('1') }).partial(),
  [ROUTES.limits]: z.object({ user: z.string(), session: SessionId }).partial(),
  /** The locked tab open, one fnloom Pro adds (`pro/`), while no extension brings its real tab. */
  [ROUTES.people]: z.object({ feature: z.string() }).partial(),
  [ROUTES.runs]: z.object({ q: z.string(), run: RunId, [TAB_KEYS.run]: RunTab }).partial(),
  /** The details' tab, and the second link of the notification that led here (`NotificationAlso` as JSON, `alsoParam`). */
  [ROUTES.run]: z.object({ [TAB_KEYS.run]: RunTab, also: z.string() }).partial(),
  [ROUTES.llmCalls]: z.object({ q: z.string(), call: LlmInteractionId, [TAB_KEYS.llm]: LlmCallTab }).partial(),
  [ROUTES.resources]: BrowserQuery,
  /** The file opened in the folder shown, by its name there. */
  [ROUTES.explore]: z.object({ open: z.string().min(1) }).partial(),
  [ROUTES.context]: ContextBrowseQuery,
  [ROUTES.contextItem]: ContextItemQuery,
  /** The graph's search and filters (`q`), focus and hops, collapsed systems and references outside. */
  [ROUTES.graph]: GraphUrl,
  /** The stored types' words and system; a type's records page's words, filters, sort and first row (build 8). */
  [ROUTES.data]: DataSetsUrl,
  [ROUTES.dataType]: RecordsUrl,
  [ROUTES.modelCalls]: z.object({ q: z.string(), run: RunId, call: ModelCallId, [TAB_KEYS.llm]: LlmCallTab }).partial(),
  [ROUTES.fns]: z.object({ q: z.string() }).partial(),
  /** The catalog's words, filter chip and the type open. */
  [ROUTES.adminEvents]: z.object({ q: z.string(), filter: CatalogFilterChoice, type: z.string() }).partial(),
  /** The log narrowed to an event or pattern. */
  [ROUTES.adminEventLog]: z.object({ event: z.string() }).partial(),
  /** The words My fns is narrowed by. */
  [ROUTES.myFns]: z.object({ q: z.string() }).partial(),
  /** The vault's words and which entries (all, waiting for a value, mine). */
  [ROUTES.vault]: z.object({ q: z.string(), filter: z.enum(['pending', 'mine']) }).partial(),
  [ROUTES.adminVault]: z.object({ q: z.string(), filter: z.enum(['pending', 'mine']) }).partial(),
  /** The set form open, for the shared value or the person's own. */
  [ROUTES.vaultEntry]: z.object({ set: z.enum(['shared', 'mine']) }).partial(),
  [ROUTES.adminVaultEntry]: z.object({ set: z.enum(['shared', 'mine']) }).partial(),
  [ROUTES.mcps]: z.object({ create: z.literal('1') }).partial(),
  [ROUTES.fn]: z.object({ days: z.enum(['7', '30', '90']), form: z.enum(['readable', 'stored']), tab: FnTab }).partial(),
  [ROUTES.pair]: z.object({ code: z.string() }).partial(),
  /** Why connecting failed, as the hub's redirect back from the provider says. */
  [ROUTES.connect]: z.object({ problem: z.string() }).partial(),
  /** A system page's own keys (its search, filters, tab): the page binds them through its host (`host.query`). */
  [ROUTES.systemPage]: z.object({}).catchall(z.string()),
  [ROUTES.adminSystemPage]: z.object({}).catchall(z.string()),
} as const satisfies Partial<Record<RouteName, z.ZodObject>>;

/** The pages that take a query. */
export type QueryRoute = keyof typeof QUERIES;
/** A page's query, as a link writes it. */
export type RouteQuery<R extends QueryRoute> = z.input<(typeof QUERIES)[R]>;
/** One of a page's query keys. */
export type QueryKey<R extends QueryRoute> = keyof RouteQuery<R> & string;

/** A page's query for a link: checked with its schema, keys with no value left out, and no query at all when empty. */
function queryOf<R extends QueryRoute>(route: R, query: RouteQuery<R>): { readonly query?: Readonly<Record<string, string>> } {
  const entries = Object.entries(QUERIES[route].parse(query)).flatMap(([key, value]) => (typeof value === 'string' ? [[key, value] as const] : []));
  return entries.length === 0 ? {} : { query: Object.fromEntries(entries) };
}

/** The design gallery's sections. */
export const DesignSection = z.enum(['actions', 'inputs', 'overlays', 'feedback', 'content', 'gin', 'viewers']);
export type DesignSection = z.infer<typeof DesignSection>;

/** Links to every page. */
export const links = {
  signIn: (next?: string): RouteLocationRaw => ({ name: ROUTES.signIn, ...queryOf(ROUTES.signIn, { next }) }),
  chat: (): RouteLocationRaw => ({ name: ROUTES.chat }),
  session: (session: SessionId): RouteLocationRaw => ({ name: ROUTES.session, params: { session } }),
  /** A message in a session: the thread scrolls to it and lights it briefly. */
  message: (session: SessionId, message: MessageId): RouteLocationRaw => ({ name: ROUTES.session, params: { session }, hash: `#m-${message}` }),
  /** A turn's fn tree, over its session. */
  turnTree: (session: SessionId, turn: TurnId): RouteLocationRaw => ({ name: ROUTES.turnTree, params: { session, turn } }),
  /** The reply page of a chat notice. */
  reply: (notification: NotificationId): RouteLocationRaw => ({ name: ROUTES.reply, ...queryOf(ROUTES.reply, { [REPLY_KEY]: notification }) }),
  inbox: (filter: InboxFilter = 'all'): RouteLocationRaw => ({ name: ROUTES.inbox, ...queryOf(ROUTES.inbox, filter === 'all' ? {} : { filter }) }),
  /** The systems page; `pairing` picks out a pairing request. */
  systems: (query: RouteQuery<typeof ROUTES.systems> = {}): RouteLocationRaw => ({ name: ROUTES.systems, ...queryOf(ROUTES.systems, query) }),
  /** Browse systems, with words searched for. */
  marketplace: (query: RouteQuery<typeof ROUTES.marketplace> = {}): RouteLocationRaw => ({ name: ROUTES.marketplace, ...queryOf(ROUTES.marketplace, query) }),
  /** One marketplace listing's details, by its source and name. */
  marketplaceListing: (source: string, name: string): RouteLocationRaw => ({ name: ROUTES.marketplaceListing, params: { source, name } }),
  /** A system's page, on one of its tabs (the overview's URL has no tab). */
  system: (name: SystemName, tab: SystemTab = 'overview'): RouteLocationRaw => ({ name: ROUTES.system, params: tab === 'overview' ? { name } : { name, tab } }),
  /** A system's review (build 7): what it declares, before it goes live or when changes wait (the fns tab's URL has no tab). */
  review: (name: SystemName, tab: ReviewTab = 'fns'): RouteLocationRaw => ({ name: ROUTES.review, params: tab === 'fns' ? { name } : { name, tab } }),
  /** One instance of a system (a fleet's copy), on one of its tabs. */
  instance: (name: SystemName, instance: InstanceName, tab: InstanceTab = 'overview'): RouteLocationRaw => ({
    name: ROUTES.instance, params: tab === 'overview' ? { name, instance } : { name, instance, tab },
  }),
  /** One fn of a system with its metrics (`fs/read` is `/admin/systems/fs/fns/read`). */
  fn: (fn: QualifiedName, query: RouteQuery<typeof ROUTES.fn> = {}): RouteLocationRaw => {
    const { system, local } = splitName(fn);
    return { name: ROUTES.fn, params: { name: system, fn: local }, ...queryOf(ROUTES.fn, query) };
  },
  /** Every fn of every system with its stats; `q` narrows and sorts it. */
  fns: (query: RouteQuery<typeof ROUTES.fns> = {}): RouteLocationRaw => ({ name: ROUTES.fns, ...queryOf(ROUTES.fns, query) }),
  /** The providers and models page, on a tab; `query` opens a role (`role`), a model's limits (`model`), the decision model (`decision`), a search setting (`search`: `fn` or `context`), the auto classifier (`classifier`), where pictures are embedded (`images`) or the search model (`embedder`). */
  models: (tab: ModelsTab = 'providers', query: RouteQuery<typeof ROUTES.models> = {}): RouteLocationRaw => ({
    name: ROUTES.models, params: tab === 'providers' ? {} : { tab }, ...queryOf(ROUTES.models, query),
  }),
  limits: (tab: LimitsTab = 'budgets'): RouteLocationRaw => ({ name: ROUTES.limits, params: tab === 'budgets' ? {} : { tab } }),
  policies: (): RouteLocationRaw => ({ name: ROUTES.policies }),
  actorSettings: (): RouteLocationRaw => ({ name: ROUTES.actorSettings }),
  chatSettings: (): RouteLocationRaw => ({ name: ROUTES.chatSettings }),
  /** People: it opens the first tab an extension adds. */
  people: (): RouteLocationRaw => ({ name: ROUTES.people }),
  /** The runs browser; `query` narrows it (`q`, a written query: `queryParam('runs', ...)`) or opens one (`run`). */
  runs: (query: RouteQuery<typeof ROUTES.runs> = {}): RouteLocationRaw => ({ name: ROUTES.runs, ...queryOf(ROUTES.runs, query) }),
  /** One run on its person's run page (`/run/run_1`); `query` opens a details tab or carries a notification's second link (`also`). */
  run: (run: RunId, query: RouteQuery<typeof ROUTES.run> = {}): RouteLocationRaw => ({ name: ROUTES.run, params: { run }, ...queryOf(ROUTES.run, query) }),
  /** A new saved llm fn: its editor, empty. */
  newLlmFn: (): RouteLocationRaw => ({ name: ROUTES.newLlmFn }),
  /** A saved llm fn's editor (`hub/triage_ticket` is `/llm-fns/hub/triage_ticket`): changed by its owner or an admin, viewed by others. */
  llmFn: (fn: QualifiedName): RouteLocationRaw => {
    const { system, local } = splitName(fn);
    return { name: ROUTES.llmFn, params: { system, fn: local } };
  },
  /** The fns the person saved; `query` narrows them. */
  myFns: (query: RouteQuery<typeof ROUTES.myFns> = {}): RouteLocationRaw => ({ name: ROUTES.myFns, ...queryOf(ROUTES.myFns, query) }),
  /** The Vault for each person; `query` narrows it. */
  vault: (query: RouteQuery<typeof ROUTES.vault> = {}): RouteLocationRaw => ({ name: ROUTES.vault, ...queryOf(ROUTES.vault, query) }),
  /** One vault entry (`/vault/openweather_key`); `set` opens its set form for the shared value or the person's own. */
  vaultEntry: (name: string, query: RouteQuery<typeof ROUTES.vaultEntry> = {}): RouteLocationRaw => ({ name: ROUTES.vaultEntry, params: { name }, ...queryOf(ROUTES.vaultEntry, query) }),
  /** Admin › Vault; `query` narrows it. */
  adminVault: (query: RouteQuery<typeof ROUTES.adminVault> = {}): RouteLocationRaw => ({ name: ROUTES.adminVault, ...queryOf(ROUTES.adminVault, query) }),
  /** One vault entry in the admin area. */
  adminVaultEntry: (name: string, query: RouteQuery<typeof ROUTES.adminVaultEntry> = {}): RouteLocationRaw => ({ name: ROUTES.adminVaultEntry, params: { name }, ...queryOf(ROUTES.adminVaultEntry, query) }),
  /** The runs of one fn. */
  fnRuns: (fn: QualifiedName): RouteLocationRaw => links.runs({ q: queryParam('runs', { filters: [{ field: 'fn', op: 'is', value: fn }] }) }),
  /** The runs waiting for an approval, of one system when it is given. */
  waitingRuns: (system?: SystemName): RouteLocationRaw => links.runs({
    q: queryParam('runs', { filters: [NEEDS_APPROVAL, ...(system === undefined ? [] : [{ field: 'system', op: 'is' as const, value: system }])] }),
  }),
  /** The fns catalogue narrowed to one system's fns. */
  systemFns: (system: SystemName): RouteLocationRaw => links.fns({ q: queryParam('fns', { filters: [{ field: 'system', op: 'is', value: system }] }) }),
  /** The context browser narrowed to one system's items. */
  systemContext: (system: SystemName): RouteLocationRaw => links.context({ q: queryParam('contexts', { filters: [{ field: 'system', op: 'is', value: system }] }) }),
  /** The LLM calls browser; `query` narrows it (`q`) or opens one (`call`). */
  llmCalls: (query: RouteQuery<typeof ROUTES.llmCalls> = {}): RouteLocationRaw => ({ name: ROUTES.llmCalls, ...queryOf(ROUTES.llmCalls, query) }),
  /** The resource browser; `query` lays it out (`view`, `group`), narrows it (`q`, `system`, `family`, `under`, `in`) or opens one (`uri`, `mode`). */
  resources: (query: RouteQuery<typeof ROUTES.resources> = {}): RouteLocationRaw => ({ name: ROUTES.resources, ...queryOf(ROUTES.resources, query) }),
  /** Every context item, filtered; `query` may open the remember or make-from-a-resource dialog. */
  /**
   * A system instance's files, live (`/explore/fs/main/work/src?open=app.ts`): `path` is a root's name and the folders
   * under it, `open` a file in that folder.
   */
  explore: (system: SystemName, instance: InstanceName, path: readonly string[] = [], open?: string): RouteLocationRaw => ({
    name: ROUTES.explore, params: { system, instance, path: [...path] }, ...queryOf(ROUTES.explore, { open }),
  }),
  context: (query: RouteQuery<typeof ROUTES.context> = {}): RouteLocationRaw => ({ name: ROUTES.context, ...queryOf(ROUTES.context, query) }),
  /** The graph of every system's items and how they connect, with its search, filters and controls (`/admin/graph`). */
  graph: (query: RouteQuery<typeof ROUTES.graph> = {}): RouteLocationRaw => ({ name: ROUTES.graph, ...queryOf(ROUTES.graph, query) }),
  /** The stored types the person sees, by system (build 8). */
  data: (query: RouteQuery<typeof ROUTES.data> = {}): RouteLocationRaw => ({ name: ROUTES.data, ...queryOf(ROUTES.data, query) }),
  /** One stored type's records (`notes/Note` is `/data/notes/Note`), with one record open when `id` is given. */
  dataType: (type: QualifiedName, query: RouteQuery<typeof ROUTES.dataType> = {}, id?: string): RouteLocationRaw => ({
    name: ROUTES.dataType, params: { ...typeParts(type), ...(id === undefined ? {} : { id }) }, ...queryOf(ROUTES.dataType, query),
  }),
  /** One context item with its links both ways (`fs/guide` is `/context/fs/guide`). */
  contextItem: (item: QualifiedName, query: RouteQuery<typeof ROUTES.contextItem> = {}): RouteLocationRaw => {
    const { system, local } = splitName(item);
    return { name: ROUTES.contextItem, params: { system, local }, ...queryOf(ROUTES.contextItem, query) };
  },
  /** Every model call of every modality; `query` narrows it (`q`, `run`) or opens one (`call`). */
  modelCalls: (query: RouteQuery<typeof ROUTES.modelCalls> = {}): RouteLocationRaw => ({ name: ROUTES.modelCalls, ...queryOf(ROUTES.modelCalls, query) }),
  /** The hub MCPs; `create: '1'` opens the new MCP dialog. */
  mcps: (query: RouteQuery<typeof ROUTES.mcps> = {}): RouteLocationRaw => ({ name: ROUTES.mcps, ...queryOf(ROUTES.mcps, query) }),
  adminWorkers: (): RouteLocationRaw => ({ name: ROUTES.adminWorkers }),
  /** Admin › Events: the catalog, open on one type (`type`), narrowed by words (`q`). */
  adminEvents: (query: RouteQuery<typeof ROUTES.adminEvents> = {}): RouteLocationRaw => ({ name: ROUTES.adminEvents, ...queryOf(ROUTES.adminEvents, query) }),
  /** Admin › Events › Log, narrowed to an event or pattern (`event`). */
  adminEventLog: (query: RouteQuery<typeof ROUTES.adminEventLog> = {}): RouteLocationRaw => ({ name: ROUTES.adminEventLog, ...queryOf(ROUTES.adminEventLog, query) }),
  adminEvent: (id: string): RouteLocationRaw => ({ name: ROUTES.adminEvent, params: { id } }),
  adminEventListeners: (): RouteLocationRaw => ({ name: ROUTES.adminEventListeners }),
  adminWebhooks: (): RouteLocationRaw => ({ name: ROUTES.adminWebhooks }),
  adminEventSettings: (): RouteLocationRaw => ({ name: ROUTES.adminEventSettings }),
  /** One event, for anyone who may see it. */
  event: (id: string): RouteLocationRaw => ({ name: ROUTES.event, params: { id } }),
  /** One hub MCP, on one of its tabs. */
  mcp: (id: HubMcpId, tab: McpTab = 'rules'): RouteLocationRaw => ({ name: ROUTES.mcp, params: tab === 'rules' ? { id } : { id, tab } }),
  /** The page a system's pairing QR code opens: approve it with its instance and config. */
  pair: (pairing: PairingId, code?: string): RouteLocationRaw => ({ name: ROUTES.pair, params: { pairing }, ...queryOf(ROUTES.pair, { code }) }),
  /** A per-person system's page (`/connect/google-calendar`): connect your own account and choose what it may do. */
  connect: (system: SystemName): RouteLocationRaw => ({ name: ROUTES.connect, params: { system } }),
  /**
   * A page a system adds (`/s/claude/sessions`), with the parts under it and its own query (empty keys left out); an
   * admin page (`area: 'admin'`) is in the admin area (`/admin/s/mcp/servers`).
   */
  systemPage: (system: SystemName, page: string, path: readonly string[] = [], query: Readonly<Record<string, string | undefined>> = {}, area: SystemPageArea = 'app'): RouteLocationRaw => ({
    name: area === 'admin' ? ROUTES.adminSystemPage : ROUTES.systemPage, params: { system, page, path: [...path] },
    ...queryOf(ROUTES.systemPage, Object.fromEntries(Object.entries(query).flatMap(([key, value]) => (value === undefined || value === '' ? [] : [[key, value]])))),
  }),
  settings: (section: SettingsSection = 'appearance'): RouteLocationRaw => ({ name: ROUTES.settings, params: { section } }),
  /** Every guide: the Setup guide with its progress, and the topic tours. */
  guides: (): RouteLocationRaw => ({ name: ROUTES.guides }),
  /** The Setup guide, open on a step (the first one not done when none is named). */
  setupGuide: (step?: GuideStepId): RouteLocationRaw => ({ name: ROUTES.setupGuide, params: step === undefined ? {} : { step } }),
  design: (section: DesignSection = 'actions'): RouteLocationRaw => ({ name: ROUTES.design, params: { section } }),
} as const;

/** Where to go after sign-in: only a path in this app, never another site. */
export function safeNext(next: unknown): string | undefined {
  return typeof next === 'string' && /^\/(?![/\\])/.test(next) ? next : undefined;
}

/** Finds the chat a run belongs to, if any. */
export type SessionOfRun = (run: RunId) => Promise<SessionId | undefined>;

/**
 * Where a notification leads. A run in a chat leads to that chat, where its question or approval waits in the dock
 * and is answered; a run outside any chat opens on its run page (for admins too), which carries the notification's
 * second link (`also`) so it can offer it beside the run. A page link opens that system's page. An approval leads to
 * the runs waiting on one.
 */
export async function notificationTarget(link: NotificationLink, sessionOf: SessionOfRun, also?: NotificationAlso): Promise<RouteLocationRaw> {
  // a chat notice's link may open a run or resource over its chat (`hub/notify_me`)
  if ('session' in link) {
    const over = link.open?.run !== undefined ? { run: link.open.run } : link.open?.resource !== undefined ? { resource: link.open.resource } : {};
    return { name: ROUTES.session, params: { session: link.session }, ...queryOf(ROUTES.session, over) };
  }
  if ('system' in link) { return links.system(link.system); }
  if ('pairing' in link) { return links.systems({ pairing: link.pairing }); }
  if ('approval' in link) { return links.waitingRuns(); }
  if ('page' in link) { return links.systemPage(link.page.system, link.page.segment, link.page.path ?? [], link.page.query ?? {}); }
  if ('models' in link) { const { tab, ...query } = link.models; return links.models(ModelsTab.safeParse(tab).data ?? 'providers', query); }
  if ('budget' in link) { return links.limits(); }
  if ('updates' in link) { return links.settings('updates'); }
  if ('vault' in link) { return links.vaultEntry(link.vault, link.target === undefined || link.target === 'hosts' ? {} : { set: link.target }); }
  // a context source, open on the Context page's Sources tab
  if ('source' in link) { return links.context({ tab: 'sources', source: link.source }); }
  // the Context page (its Review tab) or one item's page
  if ('context' in link) {
    const item = QualifiedName.safeParse(link.context);
    if (link.context !== '' && item.success) { return links.contextItem(item.data); }
    return links.context(link.tab === 'review' ? { tab: 'review' } : {});
  }
  const session = await sessionOf(link.run).catch(() => undefined);
  return session === undefined ? links.run(link.run, also === undefined ? {} : { also: alsoParam(also) }) : links.session(session);
}

/**
 * Where opening a notification leads: its main link (carrying its second link to a run page), or its second link
 * (`also`: the inbox's second button, a push's action). A notification without a second link opens its main one.
 */
export function noticeTarget(notification: Pick<Notification, 'link' | 'also'>, sessionOf: SessionOfRun, via: NoticeVia = 'link'): Promise<RouteLocationRaw> {
  return via === 'also' && notification.also !== undefined
    ? notificationTarget(notification.also.link, sessionOf)
    : notificationTarget(notification.link, sessionOf, notification.also);
}

/** A redirect's path parts from its params: each one given (a repeated one's every value), in order. */
function givenParts(...values: readonly unknown[]): string[] {
  return values.flat().filter((value): value is string => typeof value === 'string' && value !== '');
}

/** A path pattern matching one of an enum's values. */
const tabs = (schema: { readonly options: readonly string[] }): string => schema.options.join('|');

/** The route table. Pages load on first visit. */
export const routes: RouteRecordRaw[] = [
  { path: '/sign-in', name: ROUTES.signIn, component: () => import('../pages/SignInPage.vue'), meta: { public: true, bare: true, title: 'Sign in' } },
  { path: '/', redirect: { name: ROUTES.chat } },
  { path: '/chat', name: ROUTES.chat, component: () => import('../pages/ChatPage.vue'), meta: { title: 'Chat', group: 'chat' } },
  { path: '/chat/:session', name: ROUTES.session, component: () => import('../pages/ChatPage.vue'), meta: { title: 'Chat', group: 'chat', ownHeader: true } },
  { path: '/chat/:session/turn/:turn/tree', name: ROUTES.turnTree, component: () => import('../pages/ChatPage.vue'), meta: { title: 'Run tree', group: 'chat', ownHeader: true } },
  { path: '/resources', name: ROUTES.resources, component: () => import('../pages/ResourcesPage.vue'), meta: { title: 'Resources' } },
  // a system's pairing QR code opens this (admins; a signed-out visitor signs in first and comes back)
  { path: '/explore/:system/:instance/:path(.*)*', name: ROUTES.explore, component: () => import('../pages/ExplorePage.vue'), meta: { title: 'Files' } },
  { path: '/context', name: ROUTES.context, component: () => import('../pages/ContextPage.vue'), meta: { title: 'Context' } },
  // the graph moved into the admin area; old links keep their filters
  { path: '/graph', redirect: (to) => ({ name: ROUTES.graph, query: to.query, hash: to.hash }) },
  // the Claude pages moved into the claude system (`/s/claude/…`); old links keep their filters and open task
  { path: '/claude', redirect: (to) => ({ name: ROUTES.systemPage, params: { system: 'claude', page: 'sessions', path: [] }, query: to.query, hash: to.hash }) },
  { path: '/claude/:instance/:session', redirect: (to) => ({ name: ROUTES.systemPage, params: { system: 'claude', page: 'session', path: [String(to.params['instance']), String(to.params['session'])] }, query: to.query, hash: to.hash }) },
  { path: '/data', name: ROUTES.data, component: () => import('../pages/DataPage.vue'), meta: { title: 'Data' } },
  // the saved widgets moved to the widgets system's own page (`/s/widgets/saved`); old links keep their search
  { path: '/data/widgets', redirect: (to) => ({ name: ROUTES.systemPage, params: { system: 'widgets', page: 'saved', path: [] }, query: to.query, hash: to.hash }) },
  { path: '/data/:system/:local/:id?', name: ROUTES.dataType, component: () => import('../pages/DataTypePage.vue'), meta: { title: 'Data' } },
  { path: '/context/:system/:local(.+)', name: ROUTES.contextItem, component: () => import('../pages/ContextItemPage.vue'), meta: { title: 'Context' } },
  { path: '/pair/:pairing', name: ROUTES.pair, component: () => import('../pages/PairPage.vue'), meta: { title: 'Pair a system', admin: true } },
  // a system's page: the host finds it among the live systems' pages, or says the system isn't installed (keeping the URL)
  { path: '/s/:system/:page/:path(.*)*', name: ROUTES.systemPage, component: () => import('../system-pages/SystemPageHost.vue'), meta: { title: 'Page' } },
  { path: '/connect/:system', name: ROUTES.connect, component: () => import('../pages/ConnectPage.vue'), meta: { title: 'Connect' } },
  // one event for anyone who may see it (the hub answers 404 to anyone else)
  { path: '/event/:id', name: ROUTES.event, component: () => import('../pages/EventPage.vue'), meta: { title: 'Event' } },
  // one run for its own person (and admins): where a run outside any chat opens
  { path: '/run/:run', name: ROUTES.run, component: () => import('../pages/RunPage.vue'), meta: { title: 'Run' } },
  // saved llm fns, made and changed by anyone signed in (the hub checks who may change one)
  { path: '/llm-fns/new', name: ROUTES.newLlmFn, component: () => import('../pages/LlmFnPage.vue'), meta: { title: 'New llm fn' } },
  { path: '/llm-fns/:system/:fn', name: ROUTES.llmFn, component: () => import('../pages/LlmFnPage.vue'), meta: { title: 'Llm fn' } },
  // the fns each person saved, with New llm fn
  { path: '/my-fns', name: ROUTES.myFns, component: () => import('../pages/MyFnsPage.vue'), meta: { title: 'My fns' } },
  // the Vault: each person's entries, and one entry with its set form (the hub checks who may see and set what)
  { path: '/vault', name: ROUTES.vault, component: () => import('../pages/VaultPage.vue'), meta: { title: 'Vault' } },
  { path: '/vault/:name', name: ROUTES.vaultEntry, component: () => import('../pages/VaultEntryPage.vue'), meta: { title: 'Vault' } },
  { path: '/inbox', name: ROUTES.inbox, component: () => import('../pages/InboxPage.vue'), meta: { title: 'Inbox' } },
  { path: REPLY_PATH, name: ROUTES.reply, component: () => import('../pages/ReplyPage.vue'), meta: { title: 'Reply' } },
  {
    path: '/admin', name: ROUTES.adminArea, component: () => import('../admin/views/AdminLayout.vue'), meta: { admin: true },
    children: [
      { path: '', name: ROUTES.admin, redirect: { name: ROUTES.systems } },
      { path: 'systems', name: ROUTES.systems, component: () => import('../admin/views/SystemsView.vue'), meta: { title: 'Systems' } },
      { path: 'browse-systems', name: ROUTES.marketplace, component: () => import('../admin/views/MarketplaceView.vue'), meta: { title: 'Browse systems' } },
      { path: 'browse-systems/:source/:name', name: ROUTES.marketplaceListing, component: () => import('../admin/views/MarketplaceListingView.vue'), meta: { title: 'System details' } },
      { path: `systems/:name/review/:tab(${tabs(ReviewTab)})?`, name: ROUTES.review, component: () => import('../admin/views/ReviewView.vue'), meta: { title: 'Review' } },
      { path: `systems/:name/:tab(${tabs(SystemTab)})?`, name: ROUTES.system, component: () => import('../admin/views/SystemView.vue'), meta: { title: 'System' } },
      { path: `systems/:name/instances/:instance/:tab(${tabs(InstanceTab)})?`, name: ROUTES.instance, component: () => import('../admin/views/InstanceView.vue'), meta: { title: 'Instance' } },
      { path: 'fns', name: ROUTES.fns, component: () => import('../admin/views/FnsView.vue'), meta: { title: 'Fns' } },
      { path: 'graph', name: ROUTES.graph, component: () => import('../pages/GraphPage.vue'), meta: { title: 'Graph' } },
      { path: 'systems/:name/fns/:fn', name: ROUTES.fn, component: () => import('../admin/views/FnView.vue'), meta: { title: 'Fn' } },
      { path: `models/:tab(${tabs(ModelsTab)})?`, name: ROUTES.models, component: () => import('../admin/views/ModelsView.vue'), meta: { title: 'Models' } },
      { path: `limits/:tab(${tabs(LimitsTab)})?`, name: ROUTES.limits, component: () => import('../admin/views/LimitsView.vue'), meta: { title: 'Budgets' } },
      { path: 'policies', name: ROUTES.policies, component: () => import('../admin/views/PoliciesView.vue'), meta: { title: 'Policies' } },
      { path: 'pro/:feature', name: ROUTES.proFeature, component: () => import('../pro/ProFeatureView.vue'), meta: { title: 'fnloom Pro' } },
      { path: 'people', name: ROUTES.people, component: () => import('../admin/views/PeopleView.vue'), meta: { title: 'People' } },
      { path: 'actor-settings', name: ROUTES.actorSettings, component: () => import('../admin/views/ActorSettingsView.vue'), meta: { title: 'Actor settings' } },
      { path: 'chat-settings', name: ROUTES.chatSettings, component: () => import('../admin/views/ChatSettingsView.vue'), meta: { title: 'Chat settings' } },
      { path: 'runs', name: ROUTES.runs, component: () => import('../admin/views/RunsView.vue'), meta: { title: 'Runs' } },
      { path: 'llm', name: ROUTES.llmCalls, component: () => import('../admin/views/LlmCallsView.vue'), meta: { title: 'LLM calls' } },
      { path: 'model-calls', name: ROUTES.modelCalls, component: () => import('../admin/views/ModelCallsView.vue'), meta: { title: 'Model calls' } },
      // one call by its address: the list with that call open
      { path: 'model-calls/:id', redirect: (to) => ({ name: ROUTES.modelCalls, query: { ...to.query, call: to.params['id'] } }) },
      { path: 'workers', name: ROUTES.adminWorkers, component: () => import('../admin/views/WorkersView.vue'), meta: { title: 'Workers' } },
      { path: 'events', name: ROUTES.adminEvents, component: () => import('../admin/views/EventsView.vue'), meta: { title: 'Events' } },
      { path: 'events/log', name: ROUTES.adminEventLog, component: () => import('../admin/views/EventLogView.vue'), meta: { title: 'Event log' } },
      { path: 'events/log/:id', name: ROUTES.adminEvent, component: () => import('../admin/views/EventView.vue'), meta: { title: 'Event' } },
      { path: 'events/listeners', name: ROUTES.adminEventListeners, component: () => import('../admin/views/EventListenersView.vue'), meta: { title: 'Listeners' } },
      { path: 'events/webhooks', name: ROUTES.adminWebhooks, component: () => import('../admin/views/WebhooksView.vue'), meta: { title: 'Webhooks' } },
      { path: 'events/settings', name: ROUTES.adminEventSettings, component: () => import('../admin/views/EventSettingsView.vue'), meta: { title: 'Events settings' } },
      { path: 'vault', name: ROUTES.adminVault, component: () => import('../admin/views/VaultView.vue'), meta: { title: 'Vault' } },
      { path: 'vault/:name', name: ROUTES.adminVaultEntry, component: () => import('../pages/VaultEntryPage.vue'), meta: { title: 'Vault' } },
      { path: 'mcps', name: ROUTES.mcps, component: () => import('../admin/views/McpsView.vue'), meta: { title: 'Hub MCP' } },
      { path: `mcps/:id/:tab(${tabs(McpTab)})?`, name: ROUTES.mcp, component: () => import('../admin/views/McpView.vue'), meta: { title: 'MCP' } },
      // a system's admin page (`area: 'admin'`): the host finds it among the live systems' pages, inside the admin nav
      { path: 's/:system/:page/:path(.*)*', name: ROUTES.adminSystemPage, component: () => import('../system-pages/SystemPageHost.vue'), meta: { title: 'Page' } },
      // the MCP servers and API services pages moved into the mcp and api systems' own admin pages; old links keep their tab and query
      { path: 'mcp-servers/:instance?/:tab?', redirect: (to) => ({ name: ROUTES.adminSystemPage, params: { system: 'mcp', page: 'servers', path: givenParts(to.params['instance'], to.params['tab']) }, query: to.query, hash: to.hash }) },
      { path: 'api-services/:service?/:tab?', redirect: (to) => ({ name: ROUTES.adminSystemPage, params: { system: 'api', page: 'services', path: givenParts(to.params['service'], to.params['tab']) }, query: to.query, hash: to.hash }) },
      // the resource browser moved to the top level
      { path: 'resources', redirect: (to) => ({ name: ROUTES.resources, query: to.query }) },
    ],
  },
  { path: '/guides', name: ROUTES.guides, component: () => import('../guide/GuidesPage.vue'), meta: { title: 'Guides' } },
  { path: `/guides/setup/:step(${tabs(GuideStepId)})?`, name: ROUTES.setupGuide, component: () => import('../guide/SetupGuidePage.vue'), meta: { title: 'Setup guide' } },
  { path: '/settings', redirect: links.settings() },
  { path: `/settings/:section(${tabs(SettingsSection)})`, name: ROUTES.settings, component: () => import('../pages/SettingsPage.vue'), meta: { title: 'Settings' } },
  { path: '/design', redirect: links.design() },
  { path: `/design/:section(${tabs(DesignSection)})`, name: ROUTES.design, component: () => import('../pages/DesignPage.vue'), meta: { public: true, title: 'Design' } },
  { path: '/:rest(.*)*', name: ROUTES.notFound, component: () => import('../pages/NotFoundPage.vue'), meta: { public: true, title: 'Not found' } },
];
