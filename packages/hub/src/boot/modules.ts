/**
 * The one place the hub's modules are chosen: how the store opens, and the factory that builds each module from
 * `ModuleContext`. A factory returns its services, the lifecycle hooks it needs (`work`: start and stop queues;
 * `links`; `installed`) and the ayepi plugins it serves on the system link. Factories read other modules lazily
 * (inside their methods), so the order modules are written here doesn't matter.
 *
 * The catalog, link and index modules are one build (`buildSystems`): each of their factories returns its part of it.
 */
import { readLimitSettings, useLimitEnv } from '../execution/limit-settings.ts';
import type { Logger } from '@ayepi/log';
import { hubLinkSpec, instanceLabel, type ActorId, type FnDecl } from '@fnloom/core';
import { reject, spec } from '@ayepi/core';
import { plugin } from '@ayepi/plugin';
import type { Catalog } from '../catalog/index.ts';
import { createChat } from '../chat/chat.ts';
import { resourceFiles } from '../chat/files.ts';
import { executionModule, type ExecutionModule, type LlmSource } from '../execution/create.ts';
import { runIsOf } from '../execution/link-handlers.ts';
import { buildSystems, type HubSystems } from '../link/build.ts';
import { linkServicesPlugin, serviceCatalog } from '../link/services.ts';
import { linkReadsPlugin } from '../link/reads.ts';
import { chatInstanceReads } from '../resources/chat-instances.ts';
import { ownerRunsPlugin } from '../link/owner-runs.ts';
import { systemAuditPlugin } from '../link/system-audit.ts';
import { adminReadOperations, exploreOperations, personOperations, type AdminReadOperations, type ExploreOperations, type PersonOperations } from '../api/person-ops.ts';
import { registerPersonFns } from './person-fns.ts';
import { NodeStarter, type ProcessStarter } from '@fnloom/sdk/server';
import type { Installer } from '../link/process.ts';
import { openSqliteStore } from '../store/sqlite.ts';
import { allRows } from '../store/rows.ts';
import { adminOperations, type AdminOperations } from '../api/admin-ops.ts';
import { hubReads, type HubReads } from '../api/reads.ts';
import { registerMcpFns } from '../mcp/fns.ts';
import type { McpScope } from '../mcp/index.ts';
import { registerAdminFns } from './admin-fns.ts';
import { AdminArgSecrets } from './admin-secrets.ts';
import { registerReadFns } from './read-fns.ts';
import { calledFnResolver, registerHubFns, type HubFnDeps } from './hub-fns.ts';
import { registerChatFns } from './chat-fns.ts';
import { registerSubagentFns } from './subagent-fns.ts';
import { registerChatMessageFns } from './chat-message-fns.ts';
import { registerInstanceFns } from './instance-fns.ts';
import { notifyMeOf, registerNotifyMeFn } from './notify-me-fn.ts';
import { ChatMessageIndex } from '../chat/message-index.ts';
import { registerLlmFns } from './llm-fns.ts';
import { llmFnDepsOf } from '../api/web/llm-fns.ts';
import { registerPlanFns } from './plan-fns.ts';
import { startResearchWithPlans } from '../questions/research-start.ts';
import { planApprovalOf, registerPlanApproveFns } from './plan-approve-fns.ts';
import type { PlanApproval } from '../questions/approve.ts';
import { HUB_INFO } from './info.ts';
import { migrateOldVersions } from '../catalog/versions.ts';
import { hubManifest } from './hub-manifest.ts';
import { mentionSearchPlugin } from '../chat/mention-search.ts';
import type { HubModules, HubServices, ModuleContext, ModuleFactory } from './index.ts';
import { contextorModule } from '../contextor/create.ts';
import { registerContextorFns } from '../contextor/fns.ts';
import { mcpModule } from '../mcp/create.ts';
import { metricsModule } from '../metrics/create.ts';
import { models as knownModels } from '@aeye/models';
import { backfillToolCosts, repriceToolCosts } from '../execution/tool-costs.ts';
import { modelsModule } from '../models/create.ts';
import { resourcesModule } from '../resources/create.ts';
import { registerResourceFns } from '../resources/fns.ts';
import { accessModule } from '../access/create.ts';
import { PeopleRules } from '../access/people.ts';
import { dataModule } from '../data/create.ts';
import { vaultModule } from '../vault/create.ts';
import { registerVaultFns } from '../vault/fns.ts';
import { registerContextFns } from '../context-owners/fns.ts';
import { registerDataFns } from '../data/fns.ts';
import { describeDataQuery, registerDataQueryFns } from '../data/query/fns.ts';
import { registerEventFns } from './events-fns.ts';
import type { DataQueryService } from '../data/query/service.ts';
import { registerTableFns, tableServiceOf } from '../tables/fns.ts';
import type { TableService } from '../tables/index.ts';
import { migrateWidgets } from '../tables/migrate.ts';
import { dataStep, fnNamesStep, HUB_DATA_STEPS, runDataSteps } from '../store/data-steps.ts';
import { markDefaultAccounts } from '../connections/accounts.ts';
import { rebuildGroupTree } from '../store/context-tree.ts';
import { fillChangeGroups, fillFeedbackItems, fillSyncSpend } from '../store/column-fills.ts';
import { fillContextScope } from '../store/derived.ts';
import { fillFileOwners } from '../store/file-owners.ts';
import { connectionsModule } from '../connections/create.ts';
import { fnsModule } from '../fns/create.ts';
import { workersModule } from '../workers/create.ts';
import { taskZips } from '../workers/zips.ts';
import { eventsModule } from '../events/index.ts';
import { readPlanAgentDef, withPlanAgentDef } from '../questions/plan-agent-def.ts';
import { planResearchOf } from './plan-research.ts';
import type { HubStore } from '../store/index.ts';

/** What the production modules can be given instead of their defaults (tests, the e2e hub). */
export interface ModuleSeams {
  /** How systems the hub installs are started (default: Node child processes with this process's env and Node flags). */
  readonly launcher?: ProcessStarter;
  /** How systems are installed from a folder, npm or git (default: npm and git on this machine). */
  readonly installer?: Installer;
  /** Where models come from (default: OpenRouter with `OPENROUTER_API_KEY`). */
  readonly llm?: (hub: HubServices) => LlmSource;
}

/**
 * Import the hub's own contract, with the hub fns extensions add, so its agent and fns resolve like any system's.
 * Refused entries fail the start.
 */
async function importHubContract(catalog: Catalog, log: Logger, added: readonly FnDecl[], store: HubStore): Promise<void> {
  // its fns in their API groups, so the catalog writes the hub's API index like any system's; its context files
  // (packages/hub/context/: the hub's features, injected into the chat agents) join its context; the plan agent with
  // an admin's settings laid over it (`questions/plan-agent-def.ts`), so a restart keeps them and makes no new version
  const report = await catalog.importManifest(withPlanAgentDef(await hubManifest(added), await readPlanAgentDef(store)));
  if (report.refused.length > 0) {
    throw new Error(`the hub's own contract was refused: ${report.refused.map((r) => `${r.name}: ${r.problems.join('; ')}`).join(' | ')}`);
  }
  log.info('catalog.hub.imported', { version: HUB_INFO.version });
}

/** The hub data query, once the data module built it. */
function dataQueryOf(hub: HubServices): DataQueryService | undefined {
  return hub.data.query;
}

/** The catalog, link and index factories over one shared `buildSystems`, built the first time any of them is asked for. */
function systemsModules(seams: ModuleSeams): Pick<HubModules, 'catalog' | 'link' | 'index'> {
  const builds = new WeakMap<ModuleContext, HubSystems>();
  const systemsOf = (context: ModuleContext): HubSystems => {
    const known = builds.get(context);
    if (known !== undefined) { return known; }
    const { hub } = context;
    const built = buildSystems({
      // a saved hub data query is described by the data module, once it is up
      recordsKind: () => {
        let query: ReturnType<typeof dataQueryOf>;
        try { query = dataQueryOf(hub); } catch { return undefined; }
        return query === undefined ? undefined : (payload) => describeDataQuery(query, payload);
      },
      store: hub.store, bus: hub.bus, remoteBus: context.remoteBus, log: hub.log, clock: hub.clock, peers: context.peers, tokens: context.systemTokens,
      settings: {
        hub: hub.settings.hubEnv, link: hub.settings.linkEnv, packaging: hub.settings.packagingEnv, model: hub.settings.modelEnv, index: hub.settings.indexEnv,
        search: hub.settings.storeEnv, review: hub.settings.reviewEnv, logs: hub.settings.logEnv,
      },
      mask: context.vaultGuard === undefined ? undefined : (text) => context.vaultGuard?.maskText(text, 'system.output') ?? text,
      launcher: seams.launcher ?? new NodeStarter({ baseEnv: process.env, nodeArgs: process.execArgv, outputTail: hub.settings.linkEnv.FNLOOM_PROCESS_OUTPUT_TAIL }),
      ...(seams.installer === undefined ? {} : { installer: seams.installer }),
      content: () => hub.api.content,
      secrets: () => hub.api.secrets,
      has: (capability) => hub.capabilities.has(capability),
      // the index embeds through the hub's AI, so its calls are priced and recorded with every other embed
      ai: () => hub.execution.llm,
      // plan item 7: fns that need a model role (`hub/ctx_crawl` needs `decide`) are off while it has no model
      roleSet: (role) => hub.models.roles.isSet(role),
      // a fn whose needs clash with the vault's entries (another type) is refused at its save
      vaultNeeds: (needs) => hub.vault.needProblems(needs),
      // a store move waits for the instance's running runs, and cancels them when the admin says so
      runs: () => ({
        running: async (ref) => (await allRows(hub.store.table('runs'), { where: { status: 'running', system: ref.system } }))
          .filter((run) => run.instance === ref.instance).map((run) => run.id),
        cancel: (run, by) => hub.execution.runs.cancel(run, by),
      }),
      // package zips and data exports are packed and unpacked by the hub's workers (in the hub when none answers)
      zips: () => taskZips(() => hub.workers.tasks),
      // big texts are cut into sections by the hub's workers too (here when they are small, or none answers)
      sectionTasks: { tasks: () => hub.workers.tasks, minChars: hub.settings.workersEnv.FNLOOM_WORKER_MIN_BYTES },
    });
    builds.set(context, built);
    return built;
  };
  return {
    catalog: (context) => {
      const { catalog } = systemsOf(context);
      // the hub's own contract (its chat agent, its fns, mentions and types) is in the catalog like any system's
      // build 5's fn versions and build 7's type versions move into the one history table before anything imports, and
      // build 8's hub widgets become the widgets system's
      const up = async (): Promise<void> => {
        const { store, log, clock } = context.hub;
        // each runs once and is recorded in `_hub` (`store/data-steps.ts`), so later starts don't rescan the tables
        await runDataSteps(store, log, [
          dataStep(HUB_DATA_STEPS.fnVersions, () => migrateOldVersions(store, log)),
          dataStep(HUB_DATA_STEPS.widgets, () => migrateWidgets(store, log)),
          // the one fn name: stored tool calls and renamed fns, before anything reads them
          fnNamesStep(store, log),
          // the context-group tree for groups stored before it (every write keeps it after)
          dataStep(HUB_DATA_STEPS.contextGroupTree, () => rebuildGroupTree(store)),
          // what changes, votes and syncs kept only inside JSON, copied to the columns and rows the database filters by
          dataStep(HUB_DATA_STEPS.changeGroups, () => fillChangeGroups(store)),
          dataStep(HUB_DATA_STEPS.feedbackItems, () => fillFeedbackItems(store)),
          dataStep(HUB_DATA_STEPS.syncSpend, () => fillSyncSpend(store)),
          dataStep(HUB_DATA_STEPS.contextScope, () => fillContextScope(store)),
          // files kept before they had owners: whose each is, and what shared things already use of them
          dataStep(HUB_DATA_STEPS.fileOwners, () => fillFileOwners(store, clock)),
          // cost and tokens by tool for chat calls recorded before they were kept, split at the models' known prices
          dataStep(HUB_DATA_STEPS.toolCosts, () => backfillToolCosts(store, log, (model) => knownModels.find((one) => one.id === model)?.pricing.text)),
          // shares kept while a free or priceless model's call was split at a dollar a token, split again
          dataStep(HUB_DATA_STEPS.toolCostsRepriced, () => repriceToolCosts(store, log, (model) => knownModels.find((one) => one.id === model)?.pricing.text)),
          // several accounts per person: the connections stored before it get their default account
          dataStep(HUB_DATA_STEPS.defaultAccounts, () => markDefaultAccounts(store)),
        ], { version: HUB_INFO.version, clock });
        await catalog.indexStoredFns();
        await importHubContract(catalog, context.hub.log, context.extensionFns?.decls() ?? [], context.hub.store);
        // a role set or cleared turns the fns that need it on or off
        context.hub.bus.subscribe('model.role.changed', ({ role }) => {
          catalog.refreshRoles([role]).catch((error: unknown) => { context.hub.log.error('catalog.roles.refresh.failed', { role }, error); });
        });
      };
      return { services: catalog, hooks: { work: { up } } };
    },
    link: (context) => {
      const { hub } = context;
      const systems = systemsOf(context);
      const { connections, pairing, config, supervisor, admin, resources, output, packages, router, autoPairs, lifecycle, grants, gate, stores, moves, storeBackups } = systems;
      return {
        services: { connections, pairing, config, supervisor, admin, resources, output, packages, instances: router, autoPairs, tokens: context.systemTokens, lifecycle, grants, gate, stores, moves, storeBackups },
        hooks: {
          // build 1's single-instance rows move onto instances before any system can connect
          work: {
            up: async () => {
              await runDataSteps(hub.store, hub.log, [
                dataStep(HUB_DATA_STEPS.legacyInstances, () => systems.migrateData()),
                // a claude config's pasted hub MCP becomes the MCP it names (its secret kept for one release)
                dataStep(HUB_DATA_STEPS.claudeHubMcp, () => systems.migrateClaudeMcp()),
                // then the pasted secrets no config references any more are removed
                dataStep(HUB_DATA_STEPS.claudeHubMcpSecrets, () => systems.dropClaudeMcpSecrets()),
              ], { version: HUB_INFO.version, clock: hub.clock });
              await systems.reconcile();
            },
          },
          links: { up: () => { systems.start(); return Promise.resolve(); }, pre: () => systems.stop() },
        },
        linkPlugins: [systems.plugin, systems.storesPlugin, linkServicesPlugin({
          store: () => hub.store, catalog: () => serviceCatalog(hub.catalog), content: () => hub.api.content, state: () => hub.chat.state, turns: () => hub.chat.turns,
          maxUpload: hub.settings.httpEnv.FNLOOM_MAX_UPLOAD, uploadTtl: hub.settings.httpEnv.FNLOOM_PRESIGN_TTL,
          maxUploads: hub.settings.linkEnv.FNLOOM_LINK_MAX_UPLOADS, clock: hub.clock,
          access: (actor) => hub.access.scope(actor), bus: () => hub.bus,
        }), ownerRunsPlugin({
          // a system's runs of its own kinds' fns, started as their owners, and its notices to people (`runs` grant)
          store: () => hub.store, catalog: () => hub.catalog, runs: () => hub.execution.runs, limits: () => hub.execution.limits,
          notifications: () => hub.chat.notifications, sharing: () => hub.access, bus: () => hub.bus, clock: hub.clock, log: hub.log,
          // its notices to people it names follow each person's own notification choice (`notify` grant)
          notifyMe: () => notifyMeOf(hub),
          // on a hub for one person, only its owner is told: the people it keeps can't sign in
          people: () => new PeopleRules({ store: hub.store, capabilities: hub.capabilities }),
        }), systemAuditPlugin({
          // the hub's capabilities, and a system's entries for the audit log when it keeps them (`audit.systems`, `audit` grant)
          store: () => hub.store, capabilities: () => hub.capabilities, bus: () => hub.bus, clock: hub.clock, log: hub.log,
        }), linkReadsPlugin({
          store: () => hub.store, access: (actor) => hub.access.scope(actor), router: () => hub.link.resources, reader: () => hub.resources.reader, pairing: () => hub.link.pairing,
          forms: () => hub.resources.forms, content: () => hub.api.content, uses: () => hub.resources.uses,
          inChat: chatInstanceReads({ store: () => hub.store, roots: () => hub.link.resources.roots() }),
        })],
      };
    },
    index: (context) => {
      const { embedders, indexer, search, suggest, images, choices } = systemsOf(context).index;
      return { services: { embedders, indexer, search, suggest, images, choices } };
    },
  };
}

/** The slice of the hub link chat serves: a system's question to the decision model (`decide`). */
export const DECIDE_LINK_SPEC = spec({ endpoints: { decide: hubLinkSpec.endpoints.decide } });

/** The chat module over the other modules' services. */
const chatModule: ModuleFactory<'chat'> = ({ hub, hubActor }) => {
  const { settings } = hub;
  const chat = createChat({
    settings: { chat: settings.chatEnv, queue: settings.queueEnv, model: settings.modelEnv },
    log: hub.log, clock: hub.clock, bus: hub.bus, store: hub.store, catalog: hub.catalog, link: hub.link.connections,
    runs: hub.execution.runs, agents: hub.execution.agents, limits: hub.execution.limits,
    search: hub.index.search, suggest: hub.index.suggest, llm: hub.execution.llm, push: hub.api.push, hubActor, access: { scope: (actor) => hub.access.scope(actor) },
    // the models module is read when a decision is made, never while chat is built
    decider: { model: (choice) => hub.models.decider.model(choice), ask: (request) => hub.models.decider.ask(request) },
    // chat suggestions ask the Chat suggestions role's model when a turn ends
    roles: { resolve: (role) => hub.models.roles.resolve(role) },
    // and only while the turn's limits have something left
    ledger: { remaining: (limits, who) => hub.execution.ledger.remaining(limits, who) },
    // a sent message's files become hub resources the model reads in one call (`chat/files.ts`)
    files: resourceFiles(() => hub.resources, () => hub.api.content),
    // sharing a chat shares the files it uses (`resources/uses.ts`)
    uses: () => hub.resources.uses,
    // each streaming answer masks vault values through its own stream mask (the vault module is read when a message begins)
    vault: { get guard() { return hub.vault.guard; } },
    // the contextor's flexible budget for the message, so context a chooser loads into it is sized to the room left
    promptRoom: async ({ session, text, actor }) => {
      const { budget } = await hub.contextor.planner.preview(session, text, actor);
      return budget.window - budget.output - budget.reasoning - budget.margin - budget.fixed;
    },
  });
  // a compacted chat's exchanges in the index, for `hub/chat_search` (`chat/message-index.ts`)
  const messages = new ChatMessageIndex({ store: hub.store, bus: hub.bus, log: hub.log, indexer: () => hub.index.indexer });
  let stop: (() => void) | undefined;
  let stopMessages: (() => void) | undefined;
  return {
    services: chat,
    hooks: { work: { up: () => { stop = chat.start(); stopMessages = messages.start(); return Promise.resolve(); }, pre: () => { stop?.(); stopMessages?.(); return Promise.resolve(); } } },
    linkPlugins: [plugin({ name: 'decide', spec: DECIDE_LINK_SPEC }).handlers(() => ({
      decide: async ({ data, link }) => {
        // the call is charged to the run, so it must be one of the asking instance's
        const run = await hub.store.table('runs').get(data.run);
        if (run === undefined || !runIsOf(run, link)) { throw reject(403, 'NOT_YOUR_RUN', `run ${data.run} is not ${instanceLabel(link)}'s`); }
        return chat.suggestions.forSystem(data);
      },
    })), mentionSearchPlugin({
      requests: () => chat.mentionRequests, store: () => hub.store, search: () => hub.index.search, catalog: () => hub.catalog, access: (actor) => hub.access.scope(actor),
    })],
  };
};

/**
 * Implement the hub contract on execution's `HubFns`: the hub's own fns, the admin and read fns, each module's
 * (mcp, resources, contextor), and the hub fns extensions add (`extensionFns`). Every native fn the contract declares is implemented here (a boot test checks it);
 * services are read when a fn runs, never while registering.
 */
export function registerHubContract(
  module: {
    readonly hubFns: ExecutionModule['hubFns']; readonly handlers: Pick<ExecutionModule['handlers'], 'askPerson'>;
    readonly runs?: Pick<ExecutionModule['runs'], 'sealArgsWith' | 'get' | 'wait' | 'cancel' | 'progress' | 'stream' | 'start' | 'onSettled'>;
    /** The agent loop: a fn its model calls by name without loading it is resolved with hub/fns_load's checks (`calledFnResolver`). */
    readonly agents?: Pick<ExecutionModule['agents'], 'resolveCalledWith'>;
  },
  hub: HubServices,
  extensionFns?: ModuleContext['extensionFns'],
): void {
  // what the hub MCP a run's caller acts as exposes, so fns that reach resources and context keep to its rules
  const mcpScope = async (caller: ActorId): Promise<McpScope | undefined> => {
    const mcp = (await hub.store.table('mcps').find({ where: { actor: caller }, limit: 1 })).items[0];
    return mcp === undefined ? undefined : hub.mcp.scopes.scope(mcp.id);
  };
  const hubFnDeps: HubFnDeps = {
    store: () => hub.store, catalog: () => hub.catalog, search: () => hub.index.search, sessions: () => hub.chat.sessions, handlers: () => module.handlers,
    access: (actor) => hub.access.scope(actor), sharing: () => hub.access, fns: () => hub.fns, facts: () => hub.fns.facts, views: () => hub.contextor.views, mcpScope, decider: () => hub.models.decider, insight: () => hub.resources.insight, searchLoadMax: hub.settings.fnsEnv.FNLOOM_SEARCH_LOAD_MAX,
  };
  registerHubFns(module.hubFns, hubFnDeps);
  // dynamic tool calling: a fn a chat's model calls by name is checked and loaded as hub/fns_load would
  module.agents?.resolveCalledWith(calledFnResolver(hubFnDeps));
  // a compacted chat's own messages: search them and read around a hit (`hub/chat_search`, `hub/chat_read`)
  registerChatFns(module.hubFns, { store: () => hub.store, search: () => hub.index.search });
  // saved llm fns: making, checking and removing them, and the agent that writes one (`hub/make_llm`)
  registerLlmFns(module.hubFns, llmFnDepsOf(hub));
  // subagents: a run hands a piece of work to a fresh chat agent of its own (`hub/subagent`)
  // the defaults and ceilings the subagent fn's instructions state: the env vars' defaults, and the stored settings
  // read once now (old built-in ceilings rewritten to none), and again on each read and save
  useLimitEnv({
    turn: { time: hub.settings.queueEnv.FNLOOM_TURN_TIME, cost: hub.settings.queueEnv.FNLOOM_TURN_COST },
    subagent: { time: hub.settings.executionEnv.FNLOOM_SUBAGENT_TIME, cost: hub.settings.executionEnv.FNLOOM_SUBAGENT_COST },
  });
  setTimeout(() => { void Promise.resolve().then(() => readLimitSettings(hub.store)).catch(() => undefined); }, 0);
  registerSubagentFns(module.hubFns, {
    store: () => hub.store, catalog: () => hub.catalog, access: (actor) => hub.access.scope(actor), subagents: () => hub.chat.subagents, models: () => hub.execution.llm.models(),
    bus: () => hub.bus, maxDepth: () => hub.settings.executionEnv.FNLOOM_SUBAGENT_MAX_DEPTH, mcpScope, ledger: () => hub.execution.ledger, clock: () => hub.clock(), notify: (input) => hub.chat.notifications.notify(input),
    runs: () => {
      if (module.runs === undefined) throw new Error('hub/subagent needs the run service');
      return module.runs;
    },
  });
  // a fleet's instances in a chat: the person picks on a card which the chat uses (`hub/chat_instances`)
  registerInstanceFns(module.hubFns, { store: () => hub.store, sessions: () => hub.chat.sessions });
  // chats messaging chats: the person's chats with their status, and a message into one (`hub/chats_list`, `hub/chat_send`)
  registerChatMessageFns(module.hubFns, {
    store: () => hub.store, turns: () => hub.chat.turns, clock: () => hub.clock(), chainMax: () => hub.settings.chatEnv.FNLOOM_CHAT_SEND_CHAIN_MAX,
    idleUntick: () => hub.settings.chatEnv.FNLOOM_CHAT_SEND_IDLE_UNTICK,
  });
  // a chat's agent notifies the chat's people: Inbox, devices, buttons and replies back into the chat (`hub/notify_me`)
  registerNotifyMeFn(module.hubFns, () => notifyMeOf(hub));
  let ops: AdminOperations | undefined;
  registerAdminFns(module.hubFns, () => (ops ??= adminOperations(hub)));
  // the secrets the admin fns' args carry (a system's config, a provider's keys) are stored sealed on their runs
  module.runs?.sealArgsWith(new AdminArgSecrets(hub));
  let reads: HubReads | undefined;
  registerReadFns(module.hubFns, () => (reads ??= hubReads(hub)));
  let person: PersonOperations | undefined;
  let explore: ExploreOperations | undefined;
  let adminReads: AdminReadOperations | undefined;
  registerPersonFns(module.hubFns, {
    person: () => (person ??= personOperations(hub)), explore: () => (explore ??= exploreOperations(hub)), adminReads: () => (adminReads ??= adminReadOperations(hub)),
  });
  registerPlanFns(module.hubFns, () => hub.resources.questions.plans, () => hub.resources.questions.staging, { research: () => planResearchOf(hub), store: () => hub.store }, () => hub.resources.questions.knobs);
  // a plan made with `research` starts its research once it is written (its card asks the person first)
  if (module.runs !== undefined) startResearchWithPlans({ runs: module.runs, plans: () => hub.resources.questions.plans, log: () => hub.log });
  registerDataFns(module.hubFns, { data: () => hub.data, access: (actor) => hub.access.scope(actor) });
  // the hub data query (`hub/records_*`): types, queries written in words and saved as `hub/data.<name>`, their runs
  registerDataQueryFns(module.hubFns, {
    query: () => { const query = hub.data.query; if (query === undefined) throw new Error('the hub data query is not built'); return query; },
    access: (actor) => hub.access.scope(actor), catalog: () => hub.catalog, sharing: () => hub.access, store: () => hub.store, fns: () => hub.fns,
    gateway: () => hub.execution.llm, attach: async (run, part) => { await hub.chat.turns.attach(run, part); }, data: () => hub.data,
  });
  // hub events for the agents and systems that react to them (`hub/events_catalog`, `hub/event_type`, `hub/event_get`)
  registerEventFns(module.hubFns, { events: () => hub.events, store: () => hub.store, access: (actor) => hub.access.scope(actor), manyPeople: () => hub.capabilities.has('people.manage') });
  registerVaultFns(module.hubFns, { vault: () => hub.vault });
  // context owners and groups, proposals, history, the sweep and Review, as the run's person and with the run
  registerContextFns(module.hubFns, () => hub.resources);
  let tables: TableService | undefined;
  registerTableFns(module.hubFns, () => (tables ??= tableServiceOf(hub)));
  // approving a plan's staged context: its stale sources are read again as the person (`hub/plan_approve`)
  let approval: PlanApproval | undefined;
  registerPlanApproveFns(module.hubFns, { approval: () => (approval ??= planApprovalOf(hub)), tables: () => (tables ??= tableServiceOf(hub)), services: () => hub });
  registerMcpFns(module.hubFns, { tokens: () => hub.mcp.tokens, settings: hub.settings.mcpEnv });
  registerResourceFns(module.hubFns, { resources: () => hub.resources, store: () => hub.store, llm: () => hub.execution.llm, mcpScope, access: (actor) => hub.access.scope(actor) });
  registerContextorFns(module.hubFns, {
    store: () => hub.store, catalog: () => hub.catalog, search: () => hub.index.search, sessions: () => hub.chat.sessions,
    contextor: () => hub.contextor, views: () => hub.contextor.views, mcpScope, access: (actor) => hub.access.scope(actor),
    writer: (run) => hub.contextor.planner.writerForRun(run),
  });
  // the hub fns extensions add, beside the hub's own (their names never clash: the load refuses that)
  extensionFns?.register(module.hubFns, hub);
}

/** The hub's production modules. */
export function hubModules(seams: ModuleSeams = {}): HubModules {
  return {
    store: openSqliteStore,
    ...systemsModules(seams),
    execution: executionModule({
      ...(seams.llm === undefined ? {} : { llm: seams.llm }),
      hubFns: registerHubContract,
    }),
    chat: chatModule,
    ...BUILD_2_MODULES,
    ...BUILD_4_MODULES,
    ...BUILD_5_MODULES,
    ...BUILD_8_MODULES,
  };
}

/** Build 2's modules, each its lane's factory (`<module>/create.ts`). */
export const BUILD_2_MODULES = {
  contextor: contextorModule,
  resources: resourcesModule,
  mcp: mcpModule,
  metrics: metricsModule,
  models: modelsModule,
} as const satisfies Pick<HubModules, 'contextor' | 'resources' | 'mcp' | 'metrics' | 'models'>;

/** Build 4's modules: visibility and per-person connections. */
export const BUILD_4_MODULES = {
  access: accessModule,
  connections: connectionsModule,
} as const satisfies Pick<HubModules, 'access' | 'connections'>;

/** Build 8's modules: the data system. */
export const BUILD_8_MODULES = {
  data: dataModule,
  // the Vault (2026-12-01): named, typed values any fn can need, admins protect
  vault: vaultModule,
  // the hub's heavy work on the launcher's workers, and the event loop's numbers (2026-12)
  workers: workersModule,
  // hub events: the ordered log, its catalog and switches, durable consumers and retention (2026-12)
  events: eventsModule,
} as const satisfies Pick<HubModules, 'data' | 'vault' | 'workers' | 'events'>;

/** Build 5's modules: fns search, examples, facts, the chat fn mode, browser logs. */
export const BUILD_5_MODULES = {
  fns: fnsModule,
} as const satisfies Pick<HubModules, 'fns'>;
