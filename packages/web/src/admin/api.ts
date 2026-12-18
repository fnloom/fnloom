/**
 * The admin pages' callers, made once from the one hub client: systems and pairing, providers and models, budgets and
 * priorities, policies, actors and their settings, the runs, LLM calls and resources browsers, model roles and limits,
 * every model call, fn metrics, hub MCPs, and pairing pages, a fleet's instances, packages and data exports. Stores receive
 * only the callers they use (`Pick<AdminApi, …>`), so tests hand them fakes. Admin lists are read fresh (no cache):
 * an admin page should show what is true now. Live system output comes through `SystemLogEvents`.
 */
import type { SystemName } from '@fnloom/core';
import type { Hub } from '../api/client.ts';
import type { OutputLine } from '@fnloom/core';

/**
 * The admin callers, in parts (systems; Admin › Workers; and everything else), each named by its own type: written out
 * as one, the type is past what the compiler will serialize.
 */
export interface AdminApi extends ReturnType<typeof systemCallers>, ReturnType<typeof hubCallers>, ReturnType<typeof workersApi> {}

/** Make the admin callers. */
export function adminApi(hub: Hub): AdminApi {
  return { ...systemCallers(hub), ...hubCallers(hub), ...workersApi(hub) };
}

/** The systems' callers: pairing, review, switches, storage, starting and stopping, and what each added. */
function systemCallers(hub: Hub) {
  return {
    systems: hub.caller('systems', { dedupe: true }),
    system: hub.caller('system', { dedupe: true }),
    pairings: hub.caller('pairings', { dedupe: true }),
    approvePairing: hub.caller('approvePairing'),
    createPairingToken: hub.caller('createPairingToken'),
    configureSystem: hub.caller('configureSystem'),
    /** One of the actions a system's config component may send (list folders, test a connection), answered at once. */
    configAction: hub.caller('configAction'),
    enableSystem: hub.caller('enableSystem'),
    /** One fn or context item of a system on or off by itself. */
    switchItem: hub.caller('switchItem'),
    /** Any other item of a system (a type, root, kind, command, component, ...) on or off by itself. */
    switchPart: hub.caller('switchPart'),
    // build 7: review and go live, test calls while installed, and the refusals the hub logged
    systemReview: hub.caller('systemReview', { dedupe: true }),
    goLive: hub.caller('goLive'),
    approveReview: hub.caller('approveReview'),
    rejectReview: hub.caller('rejectReview'),
    /** Approve some pending changes and decline others; the rest keep waiting. */
    decideReview: hub.caller('decideReview'),
    testCall: hub.caller('testCall'),
    refusals: hub.caller('refusals', { lastOnly: true }),
    removeSystem: hub.caller('removeSystem'),
    installSystem: hub.caller('installSystem'),
    /** One instance's store, for the Storage panel. */
    systemStore: hub.caller('systemStore'),
    /** Moving a store, answering a move waiting on runs, and its backups. */
    systemStoreMove: hub.caller('systemStoreMove'),
    systemStoreMoveState: hub.caller('systemStoreMoveState'),
    systemStoreMoveAnswer: hub.caller('systemStoreMoveAnswer'),
    systemStoreBackups: hub.caller('systemStoreBackups'),
    systemStoreBackupDelete: hub.caller('systemStoreBackupDelete'),
    startSystem: hub.caller('startSystem'),
    stopSystem: hub.caller('stopSystem'),
    restartSystem: hub.caller('restartSystem'),
    upgradeSystem: hub.caller('upgradeSystem'),
    reimport: hub.caller('reimport'),
    systemFns: hub.caller('systemFns', { dedupe: true }),
    systemLogs: hub.caller('systemLogs', { dedupe: true }),
    /** What a system added beyond its fns, context and types (kinds, commands, providers, components, examples, …). */
    systemParts: hub.caller('systemParts', { dedupe: true }),
    /** A system's resource roots (its main instance's, live). */
    exploreRoots: hub.caller('exploreRoots', { dedupe: true }),
  };
}

/** Every other admin caller: providers and models, budgets, policies, actors, runs, MCPs, fleets and the hub's settings. */
function hubCallers(hub: Hub) {
  return {
    providers: hub.caller('providers', { dedupe: true }),
    configureProvider: hub.caller('configureProvider'),
    testProvider: hub.caller('testProvider'),
    models: hub.caller('models', { dedupe: true }),
    modelCategories: hub.caller('modelCategories', { dedupe: true }),
    setModelCategory: hub.caller('setModelCategory'),
    budgets: hub.caller('budgets', { dedupe: true }),
    hubWork: hub.caller('hubWork', { dedupe: true }),
    setBudget: hub.caller('setBudget'),
    priorityRules: hub.caller('priorityRules', { dedupe: true }),
    setPriority: hub.caller('setPriority'),
    resolveLimits: hub.caller('resolveLimits', { lastOnly: true }),
    policies: hub.caller('policies', { dedupe: true }),
    setPolicy: hub.caller('setPolicy'),
    removeRule: hub.caller('removeRule'),
    actors: hub.caller('actors', { dedupe: true }),
    actorSettings: hub.caller('actorSettings', { dedupe: true }),
    setActorSetting: hub.caller('setActorSetting'),
    runs: hub.caller('runs', { lastOnly: true }),
    /** Every fn of every system with its stats (the fns catalogue). */
    fns: hub.caller('fns', { lastOnly: true }),
    modelList: hub.caller('modelList', { lastOnly: true }),
    llmCalls: hub.caller('llmCalls', { lastOnly: true }),
    /** Any list by the query standard (a fleet instance's types). */
    query: hub.caller('query'),
    resources: hub.caller('resources', { lastOnly: true }),
    // model roles and limits
    modelRoles: hub.caller('modelRoles', { dedupe: true }),
    setModelRole: hub.caller('setModelRole'),
    /** The model pools: models served by two or more instances, each instance with its calls and state (read fresh). */
    modelPools: hub.caller('modelPools', { lastOnly: true }),
    clearModelRole: hub.caller('clearModelRole'),
    modelLimits: hub.caller('modelLimits', { dedupe: true }),
    setModelLimits: hub.caller('setModelLimits'),
    // every model call, and fn metrics
    modelCalls: hub.caller('modelCalls', { lastOnly: true }),
    modelCall: hub.caller('modelCall', { dedupe: true }),
    fnMetrics: hub.caller('fnMetrics', { dedupe: true }),
    fnMetricsDays: hub.caller('fnMetricsDays', { dedupe: true }),
    // hub MCPs
    mcps: hub.caller('mcps', { dedupe: true }),
    mcp: hub.caller('mcp', { dedupe: true }),
    createMcp: hub.caller('createMcp'),
    updateMcp: hub.caller('updateMcp'),
    rotateMcpSecret: hub.caller('rotateMcpSecret'),
    deleteMcp: hub.caller('deleteMcp'),
    /** The live preview of draft rules: only the latest draft's answer counts. */
    previewMcp: hub.caller('previewMcp', { lastOnly: true }),
    mcpSessions: hub.caller('mcpSessions', { dedupe: true }),
    mcpSecrets: hub.caller('mcpSecrets', { dedupe: true }),
    createMcpSecret: hub.caller('createMcpSecret'),
    revokeMcpSecret: hub.caller('revokeMcpSecret'),
    /** What connected systems add to a registry: Admin › Hub MCP reads the ready-made MCPs (`hub/mcp-presets`). */
    contributions: hub.caller('contributions', { dedupe: true }),
    // pairing pages, fleets, packages and data
    pairing: hub.caller('pairing', { dedupe: true }),
    instances: hub.caller('instances', { dedupe: true }),
    describeInstance: hub.caller('describeInstance'),
    /** Turn one instance off for the whole hub, or on again ("Off (by an admin)"). */
    switchInstance: hub.caller('switchInstance'),
    installPackage: hub.caller('installPackage'),
    removeInstance: hub.caller('removeInstance'),
    /** Build 9: a new instance of a bundled fleet system (an MCP server, an API service). */
    addInstance: hub.caller('addInstance'),
    /** A read fn run quietly as the admin (an MCP server's status). */
    readFn: hub.caller('readFn'),
    exportSystemData: hub.caller('exportSystemData'),
    // auto pair: the secrets that let instances re-pair, and revoking one
    autoPairs: hub.caller('autoPairs', { dedupe: true }),
    revokeAutoPair: hub.caller('revokeAutoPair'),
    // the decision model for suggestions
    suggestDecision: hub.caller('suggestDecision', { dedupe: true }),
    setSuggestDecision: hub.caller('setSuggestDecision'),
    previewSuggestions: hub.caller('previewSuggestions', { lastOnly: true }),
    // who filters search hits, for fns and for context
    searchDecisions: hub.caller('searchDecisions', { dedupe: true }),
    setSearchDecision: hub.caller('setSearchDecision'),
    /** What is injected into an agent, or one item in every agent it reaches (read fresh). */
    injections: hub.caller('injections', { lastOnly: true }),
    /** One injected item on or off, or another order, for one agent. */
    setInjection: hub.caller('setInjection'),
    // the model a chat in auto mode asks about calls that write or delete
    autoClassifier: hub.caller('autoClassifier', { dedupe: true }),
    setAutoClassifier: hub.caller('setAutoClassifier'),
    zdr: hub.caller('zdr', { dedupe: true }),
    setZdr: hub.caller('setZdr'),
    modelsSync: hub.caller('modelsSync', { dedupe: true }),
    setModelsSync: hub.caller('setModelsSync'),
    updateModels: hub.caller('updateModels'),
    // where the index embeds pictures: off, the text model's space, or a model of their own
    imageEmbedding: hub.caller('imageEmbedding', { dedupe: true }),
    setImageEmbedding: hub.caller('setImageEmbedding'),
    // the index's document and query embedders, the spaces and the pools
    embedder: hub.caller('embedder', { dedupe: true }),
    setEmbedder: hub.caller('setEmbedder'),
    upload: hub.caller('upload'),
    uploaded: hub.caller('uploaded'),
    // how many password sign-ins the hub takes, and the proxies in front of it
    signInLimits: hub.caller('signInLimits', { dedupe: true }),
    setSignInLimits: hub.caller('setSignInLimits'),
    recordsQuerySettings: hub.caller('recordsQuerySettings', { dedupe: true }),
    setRecordsQuerySettings: hub.caller('setRecordsQuerySettings'),
    setProxyTrust: hub.caller('setProxyTrust'),
    // how sign-ins to Google, Microsoft, GitHub and the rest are made: through fnloom.com, or the hub's own app
    signInApps: hub.caller('signInApps', { dedupe: true }),
    setSignInApp: hub.caller('setSignInApp'),
    clearSignInApp: hub.caller('clearSignInApp'),
    checkSignInApp: hub.caller('checkSignInApp'),
    // chat suggestions after an agent's turn: on or off, how many, how much of the conversation the model reads
    chatSuggestions: hub.caller('chatSuggestions', { dedupe: true }),
    setChatSuggestions: hub.caller('setChatSuggestions'),
    modelWait: hub.caller('modelWait', { dedupe: true }),
    setModelWait: hub.caller('setModelWait'),
  };
}

/**
 * Admin › Workers' callers: the switch, the pools, dead letters, join tokens and the event loop.
 */
export function workersApi(hub: Hub) {
  return {
    workers: hub.caller('workers', { lastOnly: true }),
    setWorkers: hub.caller('setWorkers'),
    pauseWorkerPool: hub.caller('pauseWorkerPool'),
    retryWorkerTask: hub.caller('retryWorkerTask'),
    dropWorkerTask: hub.caller('dropWorkerTask'),
    addWorkerToken: hub.caller('addWorkerToken'),
    revokeWorkerToken: hub.caller('revokeWorkerToken'),
    removeRemoteWorker: hub.caller('removeRemoteWorker'),
    setSystemReplicas: hub.caller('setSystemReplicas'),
  };
}

/** Listen to one installed system's new output lines; returns the function that stops listening. */
export type SystemLogEvents = (system: SystemName, listener: (line: OutputLine) => void) => () => void;

/** A system's live output, from the `systemLog` channel. */
export function systemLogEvents(hub: Hub): SystemLogEvents {
  return (system, listener) => hub.on('systemLog', { system }, listener);
}
