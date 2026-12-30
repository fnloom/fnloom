/**
 * Test doubles for the admin pages: records parsed through the hub's own schemas (so ids are the real branded types
 * and a schema change breaks the fixtures), fake admin callers answering from in-memory lists, live channels a test
 * pushes into, and the admin store built on them. The mock hub's admin data is made from the same builders.
 */
import { ActorId, CHAT_SUGGESTIONS_DEFAULT, effectiveModelWait, type ModelWaitView, DEFAULT_PROXY_TRUST, DEFAULT_SIGN_IN_LIMITS, ProxyTrust, RECORDS_QUERY_DEFAULTS, recordsQueryEffective, SignInLimits, type ChatSuggestionsView, type ModelsSyncView, type SignInAppView } from '@fnloom/core';
import {
  Actor, ActorSetting, AutoClassifier, FnRecord, ImportReport, ModelCategory, PairingRequest, Policy, PriorityRule, ResourceRecord, SystemView,
  InjectionView, InstanceName, QualifiedName, SystemName, type LlmInteraction, type SystemCounts, type UserEvent,
} from '@fnloom/core';
import { g, wireType } from '@fnloom/sdk';
import { fakeCaller } from '../../test/fakes.ts';
import { approval, fakeSender, llmCall, run, T0 } from '../../chat/test/fakes.ts';
import type { McpProbe, ProbeResult } from '../probe.ts';
import type { SystemLogEvents } from '../api.ts';
import { BudgetView, LlmSummary, OutputLine, ModelInfo, SettingView, SEARCH_DECISION_DEFAULT, StoreMove, StoreView, SUGGEST_DECISION_DEFAULT, SuggestDecision, type EmbedderView, type ImageEmbeddingView, type WorkersView } from '@fnloom/core';

/** The index's embedders, as a hub with a system offering a document and a query embedding model reads them. */
export const EMBEDDER_VIEW: EmbedderView = {
  value: { document: 'vectors/document', query: 'vectors/query' }, from: 'env', meaning: true, leftOut: [],
  options: [
    { embedder: 'vectors/document', name: 'Vectors (documents)', dimensions: 768, text: true, images: false, crossModal: false, providers: ['vectors/local'], space: 'vectors-768' },
    { embedder: 'vectors/query', name: 'Vectors (queries)', dimensions: 768, text: true, images: false, crossModal: false, providers: ['vectors/local'], space: 'vectors-768' },
  ],
  serving: { document: 'vectors/document', query: 'vectors/query' },
  pools: [{ embedder: 'vectors/document', members: [{ provider: 'vectors/local', state: 'up', done: 12, failed: 0, inFlight: 0, concurrency: 2, maxBatch: 32, throughput: 40 }], queued: { chat: 0, 'chat-work': 0, background: 0 } }],
};

/** Where pictures are embedded, as a hub with a text-only embedder and no image model reads it. */
export const IMAGE_VIEW: ImageEmbeddingView = {
  value: { use: 'text' }, text: 'vectors/document', options: [], state: { space: 'none', reason: 'vectors/document embeds text only: pick an image model.' },
};
import { AdminStore } from '../state/admin.ts';
import { fakeBuild2Api } from './build2.ts';
import { fakeReviewApi } from './review.ts';

export { T0 };

type Loose<T> = Partial<Record<keyof T, unknown>>;

/** The fs system's config type: the folders it may use. */
export const FS_CONFIG = wireType(g.obj({
  roots: g.field(g.list(g.obj({ path: g.text({ minLength: 1 }), name: g.text({ minLength: 1 }), writable: g.bool() }), { minLength: 1 }), { docs: 'The folders it may use.' }),
}));

/** A setting's type: which tables a group may read. */
export const ROW_RULES = wireType(g.obj({ tables: g.list(g.text({ minLength: 1 })), readOnly: g.bool() }));

/** A system's counts: none of anything but what is given. */
export function systemCounts(overrides: Partial<SystemCounts> = {}): SystemCounts {
  return { fns: 0, context: 0, types: 0, parts: 0, instances: 0, pending: 0, refusals: 0, ...overrides };
}

/** A store move, copying from with the system to the hub, half done. */
export function storeMove(overrides: Loose<StoreMove> = {}): StoreMove {
  return StoreMove.parse({
    move: 'move_0000000001', system: 'notes', instance: 'main', from: { placement: 'system' }, to: { placement: 'hub' }, phase: 'copying', runs: 'ask', running: [],
    progress: { step: 'copying', tables: { done: 2, total: 4 }, table: 'notes', rows: 1_200, bytes: { done: 0, total: 0 } }, startedAt: T0 - 30_000, by: 'act_ada', backups: [],
    ...overrides,
  });
}

/** A system as the admin pages get it. */
export function systemView(overrides: Loose<SystemView> = {}): SystemView {
  return SystemView.parse({
    name: 'fs', description: 'Files, folders and a shell on this computer.', status: 'connected', enabled: { functions: true, renderers: true },
    config: { value: { roots: [{ path: '/work', name: 'work', writable: true }] }, version: 2, setBy: 'act_ada', setAt: T0 - 3_600_000 },
    keyFingerprint: 'SHA256:9f2c41a0b7', version: '0.4.0', manifestHash: 'a1b2c3d4', pairedAt: T0 - 86_400_000, pairedBy: 'act_ada', lastSeenAt: T0 - 5_000,
    address: '127.0.0.1', actor: 'act_fs', counts: systemCounts({ fns: 12 }), instanceMode: 'many', needsConfig: false, configType: FS_CONFIG, instances: [], ...overrides,
  });
}

/** An installed system's record part. */
export function installed(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'fs', instance: 'main', source: { package: '@fnloom/system-fs', version: '0.4.0' }, dir: 'systems/fs', command: { run: 'node', args: ['server.js'], env: {} },
    version: '0.4.0', goodVersion: '0.4.0', autoStart: true, restart: { policy: 'on-failure', backoff: 1_000, maxPerHour: 5 }, status: 'running', pid: 4242,
    installedBy: 'act_ada', installedAt: T0 - 86_400_000, ...overrides,
  };
}

let nextPairing = 1;
/** A pairing request. */
export function pairing(overrides: Loose<PairingRequest> = {}): PairingRequest {
  const n = nextPairing++;
  return PairingRequest.parse({
    id: `par_${n}`, name: 'notes', keyFingerprint: 'SHA256:77aa01', publicKey: 'pk', version: '0.3.1', address: '192.168.1.20', method: 'code', code: '483912',
    status: 'pending', createdAt: T0 - 60_000, expiresAt: T0 + 9 * 60_000, ...overrides,
  });
}

/** A fn's record. */
export function fnRecord(overrides: Loose<FnRecord> = {}): FnRecord {
  return FnRecord.parse({
    name: 'fs/read_file', system: 'fs', version: 'v1', origin: 'contract', available: true, paused: false, disabled: false, updatedAt: T0,
    stats: { outcomes: { done: 137, 'invalid-input': 0, failed: 3, cancelled: 0 }, averageCost: 0, averageTime: 42, tokens: 0, lastRunAt: T0 - 30_000 },
    decl: {
      name: 'read_file', description: 'Read a file', kind: 'native', args: { name: 'obj', props: { path: { type: { name: 'text' } } } }, returns: { name: 'text' },
      deps: [], handlers: {}, progress: { type: 'none' }, operations: { cancel: true, pause: false, undo: false, background: false }, display: 'card', limits: {},
      visibility: 'both', tags: ['read'],
    },
    ...overrides,
  });
}

/** An output line. */
export function logLine(text: string, overrides: Loose<OutputLine> = {}): OutputLine {
  return OutputLine.parse({ at: T0, stream: 'stdout', text, ...overrides });
}

/** A person, group or other actor. */
export function actor(overrides: Record<string, unknown> = {}): Actor {
  return Actor.parse({ id: 'act_ada', kind: 'user', name: 'Ada Lovelace', email: 'ada@example.com', role: 'admin', about: '', createdAt: T0, disabled: false, ...overrides });
}

/** A budget with its spend. */
export function budget(overrides: Loose<BudgetView> = {}): BudgetView {
  return BudgetView.parse({ id: 'bgt_1', target: { scope: 'hub' }, period: { window: 86_400_000 }, maxCost: 5, onLimit: 'refuse', setBy: 'act_ada', spent: 1.25, ...overrides });
}

/** A priority rule. */
export function priorityRule(overrides: Loose<PriorityRule> = {}): PriorityRule {
  return PriorityRule.parse({ id: 'pri_1', target: { scope: 'hub' }, default: 'normal', setBy: 'act_ada', ...overrides });
}

/** A policy. */
export function policy(overrides: Loose<Policy> = {}): Policy {
  return Policy.parse({
    id: 'pol_1', description: 'Writing files asks first', subject: { everyone: true }, target: { fn: 'fs/*', tags: ['write'] },
    decision: { effect: 'ask', approver: { by: 'turn-user' } }, priority: 10, createdBy: 'act_ada', createdAt: T0, ...overrides,
  });
}

/** A model a provider offers. */
export function model(overrides: Loose<ModelInfo> = {}): ModelInfo {
  return ModelInfo.parse({ id: 'openai/gpt-oss-20b:free', provider: 'openrouter', name: 'GPT OSS 20B (free)', contextWindow: 131_072, pricing: { input: 0, output: 0 }, capabilities: ['chat', 'tools'], ...overrides });
}

/** A model category. */
export function category(overrides: Loose<ModelCategory> = {}): ModelCategory {
  return ModelCategory.parse({ id: 'mct_1', name: 'fast', description: 'Quick answers', models: ['openai/gpt-oss-20b:free'], ...overrides });
}

/** A declared actor setting. */
export function settingView(overrides: Loose<SettingView> = {}): SettingView {
  return SettingView.parse({
    setting: 'db/rows', system: 'db',
    decl: { name: 'rows', description: 'Which tables a group may read', type: ROW_RULES, appliesTo: ['group', 'user'], merge: 'most-restrictive', editableBy: ['self', 'fns'] },
    ...overrides,
  });
}

/** A setting's value on an actor. */
export function settingValue(overrides: Loose<ActorSetting> = {}): ActorSetting {
  return ActorSetting.parse({ setting: 'db/rows', actor: 'act_eng', value: { tables: ['orders'], readOnly: true }, setBy: 'act_ada', updatedAt: T0, ...overrides });
}

/** A resource the hub knows. */
export function resourceRecord(overrides: Loose<ResourceRecord> = {}): ResourceRecord {
  return ResourceRecord.parse({
    uri: 'fs://work/docs/harness.md', system: 'fs', stat: { uri: 'fs://work/docs/harness.md', name: 'harness.md', type: 'file', format: 'markdown', size: 41_200, version: '3' },
    links: [], seenAt: T0, ...overrides,
  });
}

/** An LLM call in a list. */
export function llmSummary(overrides: Loose<LlmInteraction> = {}): LlmSummary {
  return LlmSummary.parse({ ...llmCall(overrides), request: undefined, response: undefined });
}

/** What is injected into the hub's chat agents: an item in, one at its summary, one waiting for review, a hook's note. */
export function fakeInjections(): InjectionView[] {
  const view = (agent: string, context: string, order: number, extra: Record<string, unknown> = {}): InjectionView => InjectionView.parse({
    agent, context, source: { type: 'context' }, system: context.split('/')[0], via: 'hub/chat*', title: context, detail: 'full',
    text: `**${context}** says: call \`input__get_input\` for a form.`, tokens: 120, order, on: true, ...extra,
  });
  return [
    view('hub/chat', 'hub/memory', 20),
    view('hub/chat', 'input/asking', 40),
    view('hub/chat', 'crm/deals', 100, { leftOut: { why: 'pending', reason: 'waiting for an admin to review it' } }),
    view('hub/chat', 'fs/git', 100, { source: { type: 'hook', hook: 'fs/git' }, via: 'hub/chat', title: 'The <fs_git> block', tokens: 30 }),
    view('hub/chat_small', 'input/asking', 40, { detail: 'summary', tokens: 20 }),
  ];
}

/** The fake admin callers. */
/** The Workers page: the switch on, two local workers (one busy), a hold of the loop while converting a sheet. */
export function workersView(over: Partial<WorkersView> = {}): WorkersView {
  const window = { p50: 4, p99: 12, max: 2_100, from: T0, ms: 60_000 };
  return {
    value: { enabled: true }, mode: 'auto', local: 2,
    workers: [
      { id: 'local-1', name: 'local-1', placement: 'local', pid: 101, version: '0.9.0', current: true, state: 'busy', task: 'hub/convert', running: 1, slots: 1, pools: ['cpu'], labels: [], done: 3, failed: 0, memoryMb: 180, connectedAt: T0, lastSeenAt: T0 },
      { id: 'local-2', name: 'local-2', placement: 'local', pid: 102, version: '0.9.0', current: true, state: 'idle', running: 0, slots: 1, pools: ['cpu'], labels: [], done: 5, failed: 1, memoryMb: 120, connectedAt: T0, lastSeenAt: T0 },
      { id: 'desk', name: 'Desk GPU', placement: 'remote', pid: 4242, version: '0.9.0', current: true, state: 'idle', running: 0, slots: 2, pools: ['cpu'], labels: [], address: '192.0.2.10', host: 'desk', cpus: 16, done: 12, failed: 0, memoryMb: 300, connectedAt: T0, lastSeenAt: T0 },
    ],
    tasks: { queued: 1, running: 1, onWorkers: 8, inHub: 2, failed: 1, cancelled: 0, retried: 1, refused: 0, resumed: 0 },
    loop: { minute: window, hour: window, held: [{ at: T0, ms: 2_100, during: ['hub/convert'] }], threshold: 100 },
    pools: [{ name: 'cpu', queued: 1, oldestWaitMs: 1_500, inFlight: 1, workers: 3, slots: 4, used: 1, paused: false }],
    replicas: [],
    dead: [{ id: 'dead-1', task: 'hub/convert', label: 'budget.xlsx', pool: 'cpu', error: 'This couldn’t be done: running hub/convert ended its worker 2 times.', kind: 'Poison', at: T0, attempts: 2, retryable: true }],
    remote: {
      on: true,
      tokens: [{ id: 'wjt_desk-gpu-token', name: 'Desk GPU', pool: 'cpu', labels: [], reusable: false, createdBy: ActorId.parse('act_admin'), createdAt: T0, usedAt: T0, fromSettings: false }],
      workers: [{ id: 'rw_desk-gpu-worker', name: 'Desk GPU', pool: 'cpu', labels: [], fingerprint: '0123456789abcdef', token: 'wjt_desk-gpu-token', workerId: 'desk', joinedAt: T0, connected: true }],
    },
    ...over,
  };
}

/** The daily model list as a hub that never pulled one shows it. */
const syncView: ModelsSyncView = { enabled: true, envOff: false, source: 'https://fnloom.com/api/models/v1', using: 'installed', models: 3, deprecated: 0, stale: true, syncing: false };

export function fakeAdminApi() {
  return {
    systems: fakeCaller<'systems'>(() => Promise.resolve([systemView(), systemView({ name: 'notes', status: 'needs-config', needsConfig: true, config: undefined })])),
    system: fakeCaller<'system'>(({ system }) => Promise.resolve(systemView({ name: system }))),
    pairings: fakeCaller<'pairings'>(() => Promise.resolve([pairing()])),
    approvePairing: fakeCaller<'approvePairing'>(() => Promise.resolve({})),
    createPairingToken: fakeCaller<'createPairingToken'>(({ expiresIn }) => Promise.resolve({ token: 'ptk-secret-123', expiresAt: T0 + expiresIn })),
    configureSystem: fakeCaller<'configureSystem'>(() => Promise.resolve({ version: 3 })),
    configAction: fakeCaller<'configAction'>(() => Promise.resolve({ result: null })),
    enableSystem: fakeCaller<'enableSystem'>(({ functions, renderers, context }) => Promise.resolve({ enabled: { functions: functions ?? true, renderers: renderers ?? true, context: context ?? true } })),
    switchItem: fakeCaller<'switchItem'>(({ on }) => Promise.resolve({ on })),
    removeSystem: fakeCaller<'removeSystem'>(() => Promise.resolve({ fnsUnavailable: 12 })),
    addInstance: fakeCaller<'addInstance'>(({ system, instance }) => Promise.resolve({ system: SystemName.parse(system), instance: InstanceName.parse(instance) })),
    readFn: fakeCaller<'readFn'>(() => Promise.resolve(null)),
    installSystem: fakeCaller<'installSystem'>(() => Promise.resolve({ name: systemName('weather') })),
    systemStore: fakeCaller<'systemStore'>(({ system, instance }) => Promise.resolve(StoreView.parse({
      system, instance: instance ?? 'main', decl: { description: 'Its own notes.' }, placement: { placement: 'system' }, holding: false,
      status: { state: 'ready', engine: 'sqlite', at: T0, migrations: { applied: [{ id: '001-notes', checksum: 'a', at: T0 }], pending: [] } },
      measure: { bytes: 8192, tables: [{ name: 'notes', rows: 3 }], at: T0 },
    }))),
    systemStoreMove: fakeCaller<'systemStoreMove'>(({ system, instance, to }) => Promise.resolve(storeMove({ system, instance: instance ?? 'main', to: to.placement === 'external' ? { placement: 'external', engine: to.engine, schema: to.schema } : to }))),
    systemStoreMoveState: fakeCaller<'systemStoreMoveState'>(() => Promise.resolve({})),
    systemStoreMoveAnswer: fakeCaller<'systemStoreMoveAnswer'>(({ system, answer }) => Promise.resolve(storeMove({ system, phase: answer === 'cancel' ? 'copying' : 'waiting' }))),
    systemStoreBackups: fakeCaller<'systemStoreBackups'>(() => Promise.resolve([])),
    systemStoreBackupDelete: fakeCaller<'systemStoreBackupDelete'>(() => Promise.resolve({ deleted: true })),
    startSystem: fakeCaller<'startSystem'>(() => Promise.resolve({ ok: true })),
    stopSystem: fakeCaller<'stopSystem'>(() => Promise.resolve({ ok: true })),
    restartSystem: fakeCaller<'restartSystem'>(() => Promise.resolve({ ok: true })),
    upgradeSystem: fakeCaller<'upgradeSystem'>(({ version }) => Promise.resolve({ from: '0.4.0', to: version ?? '0.5.0' })),
    reimport: fakeCaller<'reimport'>(() => Promise.resolve(ImportReport.parse({ added: ['fs/stat'], updated: [], removed: [], refused: [] }))),
    systemFns: fakeCaller<'systemFns'>(() => Promise.resolve([fnRecord(), fnRecord({ name: 'fs/write_file', available: { unavailable: 'disabled', detail: 'Turned off by an admin' } })])),
    systemParts: fakeCaller<'systemParts'>(() => Promise.resolve({ parts: [], more: {} })),
    exploreRoots: fakeCaller<'exploreRoots'>(() => Promise.resolve([])),
    systemLogs: fakeCaller<'systemLogs'>(() => Promise.resolve([logLine('listening on 4401'), logLine('warning: slow disk', { stream: 'stderr' })])),
    providers: fakeCaller<'providers'>(() => Promise.resolve([
      { id: model().provider, provider: 'openrouter' as const, models: 1, settings: { provider: 'openrouter' as const, apiKey: 'a1b2' } },
      { id: 'aws', provider: 'aws' as const, models: 4, settings: { provider: 'aws' as const, region: 'us-east-1', auth: { kind: 'apiKey' as const, apiKey: 'z9y8' }, zdrAccount: true } },
    ])),
    configureProvider: fakeCaller<'configureProvider'>(() => Promise.resolve({ models: 42 })),
    testProvider: fakeCaller<'testProvider'>(() => Promise.resolve({ ok: true, models: 42, message: 'It works: OpenRouter answered and offers 42 models.' })),
    models: fakeCaller<'models'>(() => Promise.resolve([model()])),
    modelCategories: fakeCaller<'modelCategories'>(() => Promise.resolve([category()])),
    setModelCategory: fakeCaller<'setModelCategory'>(() => Promise.resolve({ id: 'mct_2' })),
    budgets: fakeCaller<'budgets'>(() => Promise.resolve([budget()])),
    hubWork: fakeCaller<'hubWork'>(() => Promise.resolve({ day: [{ purpose: 'search', cost: 0.01, calls: 3 }], month: [{ purpose: 'search', cost: 0.2, calls: 40 }, { purpose: 'index', cost: 0.05, calls: 9 }] })),
    setBudget: fakeCaller<'setBudget'>(() => Promise.resolve({ id: 'bgt_2' })),
    priorityRules: fakeCaller<'priorityRules'>(() => Promise.resolve([priorityRule()])),
    setPriority: fakeCaller<'setPriority'>(() => Promise.resolve({ id: 'pri_2' })),
    resolveLimits: fakeCaller<'resolveLimits'>(() => Promise.resolve({
      priority: 'normal' as const, priorityFrom: { default: 'hub' as const }, turn: { cost: 0.5, time: 600_000 }, budgets: [{ rule: budget().id, scope: { scope: 'hub' as const }, remaining: 3.75 }], limitedBy: budget().id,
    })),
    policies: fakeCaller<'policies'>(() => Promise.resolve([policy()])),
    setPolicy: fakeCaller<'setPolicy'>(() => Promise.resolve({ id: 'pol_2' })),
    removeRule: fakeCaller<'removeRule'>(() => Promise.resolve({ ok: true })),
    actors: fakeCaller<'actors'>(() => Promise.resolve([actor(), actor({ id: 'act_eng', kind: 'group', name: 'Engineering', about: 'The builders', email: undefined, role: undefined })])),
    actorSettings: fakeCaller<'actorSettings'>(() => Promise.resolve({ declared: [settingView()], values: [settingValue()] })),
    setActorSetting: fakeCaller<'setActorSetting'>(() => Promise.resolve({ ok: true })),
    fns: fakeCaller<'fns'>(() => Promise.resolve({ items: [] })),
    modelList: fakeCaller<'modelList'>(() => Promise.resolve({ items: [{ ...model(), roles: [] }] })),
    autoPairs: fakeCaller<'autoPairs'>(() => Promise.resolve([])),
    revokeAutoPair: fakeCaller<'revokeAutoPair'>(() => Promise.resolve({ ok: true })),
    suggestDecision: fakeCaller<'suggestDecision'>(() => Promise.resolve({ value: SUGGEST_DECISION_DEFAULT })),
    setSuggestDecision: fakeCaller<'setSuggestDecision'>((value) => Promise.resolve({ value: SuggestDecision.parse(value) })),
    searchDecisions: fakeCaller<'searchDecisions'>(() => Promise.resolve({ fn: { value: SEARCH_DECISION_DEFAULT }, context: { value: SEARCH_DECISION_DEFAULT } })),
    injections: fakeCaller<'injections'>((of = {}) => Promise.resolve({ injections: fakeInjections().filter((view) => (of.agent === undefined || view.agent === of.agent) && (of.context === undefined || view.context === of.context)), targets: of.context === undefined ? [] : [{ target: 'hub/chat*', agents: [QualifiedName.parse('hub/chat'), QualifiedName.parse('hub/chat_small')] }] })),
    setInjection: fakeCaller<'setInjection'>((body) => { const view = fakeInjections().find((item) => item.agent === body.agent && item.context === body.context); if (view === undefined) { return Promise.reject(new Error('not injected')); } const on = body.on ?? view.on; return Promise.resolve(InjectionView.parse({ ...view, on, ...(typeof body.order === 'number' ? { order: body.order } : {}), ...(on ? {} : { leftOut: { why: 'off', reason: 'switched off for this agent by an admin' } }), switched: { by: 'act_admin', at: T0 } })); }),
    setSearchDecision: fakeCaller<'setSearchDecision'>((body) => Promise.resolve({ fn: { value: body.item === 'fn' ? body.value : SEARCH_DECISION_DEFAULT }, context: { value: body.item === 'context' ? body.value : SEARCH_DECISION_DEFAULT } })),
    autoClassifier: fakeCaller<'autoClassifier'>(() => Promise.resolve({ value: AutoClassifier.parse({}) })),
    setAutoClassifier: fakeCaller<'setAutoClassifier'>((value) => Promise.resolve({ value: AutoClassifier.parse(value) })),
    zdr: fakeCaller<'zdr'>(() => Promise.resolve({ value: { required: false }, problems: [] })),
    setZdr: fakeCaller<'setZdr'>((value) => Promise.resolve({ value, problems: [] })),
    modelsSync: fakeCaller<'modelsSync'>(() => Promise.resolve(syncView)),
    setModelsSync: fakeCaller<'setModelsSync'>((value) => Promise.resolve({ ...syncView, enabled: value.enabled })),
    updateModels: fakeCaller<'updateModels'>(() => Promise.resolve({ ...syncView, lastSuccessAt: T0 })),
    workers: fakeCaller<'workers'>(() => Promise.resolve(workersView())),
    setWorkers: fakeCaller<'setWorkers'>((value) => Promise.resolve(workersView({ value }))),
    pauseWorkerPool: fakeCaller<'pauseWorkerPool'>(({ pool, paused }) => Promise.resolve(workersView({
      value: { enabled: true, paused: paused ? [pool] : [] }, pools: [{ name: pool, queued: 1, oldestWaitMs: 1_500, inFlight: 1, workers: 3, slots: 4, used: 1, paused }],
    }))),
    retryWorkerTask: fakeCaller<'retryWorkerTask'>(() => Promise.resolve(workersView({ dead: [] }))),
    dropWorkerTask: fakeCaller<'dropWorkerTask'>(() => Promise.resolve(workersView({ dead: [] }))),
    addWorkerToken: fakeCaller<'addWorkerToken'>((input) => Promise.resolve({
      token: 'fwj_secret-token', command: 'npx fnloom worker --hub https://hub.example:4300 --join fwj_secret-token',
      view: { id: 'wjt_made-token-1', name: input.name, pool: input.pool ?? 'cpu', labels: [], reusable: input.reusable ?? false, createdBy: ActorId.parse('act_admin'), createdAt: T0, fromSettings: false },
    })),
    revokeWorkerToken: fakeCaller<'revokeWorkerToken'>(() => Promise.resolve(workersView())),
    removeRemoteWorker: fakeCaller<'removeRemoteWorker'>(() => Promise.resolve(workersView())),
    setSystemReplicas: fakeCaller<'setSystemReplicas'>(({ system, instance, count }) => Promise.resolve(workersView({ replicas: [{ system, instance: instance ?? 'main', count }] }))),
    imageEmbedding: fakeCaller<'imageEmbedding'>(() => Promise.resolve(IMAGE_VIEW)),
    setImageEmbedding: fakeCaller<'setImageEmbedding'>((value) => Promise.resolve({ ...IMAGE_VIEW, value })),
    embedder: fakeCaller<'embedder'>(() => Promise.resolve(EMBEDDER_VIEW)),
    modelPools: fakeCaller<'modelPools'>(() => Promise.resolve([])),
    setEmbedder: fakeCaller<'setEmbedder'>((value) => Promise.resolve({ ...EMBEDDER_VIEW, value, from: 'setting' as const })),
    previewSuggestions: fakeCaller<'previewSuggestions'>(() => Promise.resolve({ by: 'score' as const, threshold: 0.5, items: [] })),
    runs: fakeCaller<'runs'>(() => Promise.resolve({ items: [run({ id: 'run_a' }), run({ id: 'run_b', status: 'failed' })] })),
    llmCalls: fakeCaller<'llmCalls'>(() => Promise.resolve({ items: [llmSummary({ id: 'llm_a' })] })),
    query: fakeCaller<'query'>(() => Promise.resolve({ items: [], sort: [], total: 0 })),
    resources: fakeCaller<'resources'>(() => Promise.resolve({ items: [resourceRecord()] })),
    pairing: fakeCaller<'pairing'>(({ pairing: id }) => Promise.resolve(pairing({ id, description: 'Files on Ada’s laptop', instance: 'laptop', configType: FS_CONFIG }))),
    ...fakeBuild2Api(),
    ...fakeReviewApi(),
    // the password sign-in's limits and the proxies in front of the hub
    signInLimits: fakeCaller<'signInLimits'>(() => Promise.resolve({ limits: DEFAULT_SIGN_IN_LIMITS, proxy: DEFAULT_PROXY_TRUST })),
    setSignInLimits: fakeCaller<'setSignInLimits'>((limits) => Promise.resolve(SignInLimits.parse(limits))),
    setProxyTrust: fakeCaller<'setProxyTrust'>((trust) => Promise.resolve(ProxyTrust.parse(trust))),
    // the hub data query's limits
    recordsQuerySettings: fakeCaller<'recordsQuerySettings'>(() => Promise.resolve({ value: {}, effective: { ...RECORDS_QUERY_DEFAULTS }, defaults: { ...RECORDS_QUERY_DEFAULTS } })),
    setRecordsQuerySettings: fakeCaller<'setRecordsQuerySettings'>(({ value }) => Promise.resolve({ value, effective: recordsQueryEffective(value), defaults: { ...RECORDS_QUERY_DEFAULTS } })),
    // how sign-ins to providers are made
    ...fakeSignInAppsApi(),
    ...fakeChatSuggestionsApi(),
    ...fakeModelWaitApi(),
  };
}

/** Fake chat suggestions callers: off until set; setting it keeps it. */
export function fakeChatSuggestionsApi() {
  let view: ChatSuggestionsView = { value: CHAT_SUGGESTIONS_DEFAULT };
  return {
    chatSuggestions: fakeCaller<'chatSuggestions'>(() => Promise.resolve(view)),
    setChatSuggestions: fakeCaller<'setChatSuggestions'>(({ value }) => { view = { value, setBy: ActorId.parse('act_admin'), updatedAt: 1 }; return Promise.resolve(view); }),
  };
}

/** Fake model wait callers: the defaults until set; setting it keeps it. */
export function fakeModelWaitApi() {
  const defaults = { firstToken: 120, gap: 120, retries: 1, note: 15 };
  let view: ModelWaitView = { value: {}, effective: defaults, defaults };
  return {
    modelWait: fakeCaller<'modelWait'>(() => Promise.resolve(view)),
    setModelWait: fakeCaller<'setModelWait'>(({ value }) => { view = { value, effective: effectiveModelWait(value, defaults), defaults, setBy: ActorId.parse('act_admin'), updatedAt: 1 }; return Promise.resolve(view); }),
  };
}

/** A provider's sign-in setting as Settings shows it: Google through fnloom.com, with one connection made that way. */
export function signInApp(change: Partial<SignInAppView> = {}): SignInAppView {
  return {
    provider: 'google', label: 'Google', use: 'fnloom', fnloom: { available: true }, redirect: 'https://hub.example.com/connect/callback',
    instructions: 'Make an OAuth client in the Google Cloud console (a web application) and add the redirect URL.', needs: [{ what: 'Google Calendar', scopes: ['calendar'] }], connections: 1,
    ...change,
  };
}

/** Fake sign-in app callers over Google, GitHub, Microsoft and Zendesk: setting an own app uses it, clearing goes back to fnloom.com. */
export function fakeSignInAppsApi() {
  let apps: SignInAppView[] = [
    signInApp(),
    signInApp({ provider: 'github', label: 'GitHub', use: 'none', fnloom: { available: false, why: 'fnloom.com can’t sign in with the scopes GitHub needs here.' }, needs: [{ what: 'GitHub sources', scopes: ['repo'] }], connections: 0 }),
    signInApp({ provider: 'microsoft', label: 'Microsoft', needs: [{ what: 'Outlook Calendar', scopes: ['Calendars.ReadWrite'] }], connections: 0 }),
    signInApp({ provider: 'zendesk', label: 'Zendesk', use: 'none', fnloom: { available: false, why: 'Zendesk sign-in goes through your company\'s own Zendesk app.' }, needs: [{ what: 'Zendesk sources', scopes: ['read'] }], connections: 0 }),
  ];
  return {
    signInApps: fakeCaller<'signInApps'>(() => Promise.resolve(apps)),
    setSignInApp: fakeCaller<'setSignInApp'>((input) => {
      apps = apps.map((one) => (one.provider === input.provider ? { ...one, use: 'own' as const, own: { clientId: input.clientId, from: 'admin' as const, ...(input.baseUrl === undefined ? {} : { baseUrl: input.baseUrl }), ...(input.tenant === undefined ? {} : { tenant: input.tenant }) } } : one));
      return Promise.resolve(apps);
    }),
    // the provider knows the id `good-id` with the secret `good-secret` (or the saved app, when no secret is given)
    checkSignInApp: fakeCaller<'checkSignInApp'>((input) => Promise.resolve(
      input.clientSecret === undefined || (input.clientId === 'good-id' && input.clientSecret === 'good-secret')
        ? { provider: input.provider, result: 'ok' as const, message: 'It knows this app and its secret.', detail: 'invalid_grant: Malformed auth code.' }
        : { provider: input.provider, result: 'bad-client' as const, message: 'It doesn’t accept this client id and secret: check both.', detail: 'invalid_client: The OAuth client was not found.' },
    )),
    clearSignInApp: fakeCaller<'clearSignInApp'>(({ provider }) => {
      apps = apps.map((one) => (one.provider === provider ? (({ own: _gone, ...kept }) => ({ ...kept, use: kept.fnloom.available ? 'fnloom' as const : 'none' as const }))(one) : one));
      return Promise.resolve(apps);
    }),
  };
}

/** The fake admin callers. */
export type FakeAdminApi = ReturnType<typeof fakeAdminApi>;

function systemName(name: string): SystemName {
  return systemView({ name }).name;
}

/** A channel a test pushes into. */
function channel<E>(): { subscribe: (listener: (event: E) => void) => () => void; push(event: E): void; readonly size: number } {
  const listeners = new Set<(event: E) => void>();
  return {
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    push: (event) => { for (const listener of listeners) { listener(event); } },
    get size() { return listeners.size; },
  };
}

/** A probe that finds two tools, or refuses a secret that isn't `hmcp_good`; it keeps what it was asked. */
export function fakeProbe(): McpProbe & { readonly asked: { url: string; secret: string }[] } {
  const asked: { url: string; secret: string }[] = [];
  return {
    asked,
    tools: (url, secret) => {
      asked.push({ url, secret });
      const found: ProbeResult = { server: { name: 'harness', version: '0.0.0' }, tools: [{ name: 'fs_read', description: 'Read a file' }, { name: 'fs_search', description: 'Search the files' }] };
      return secret.startsWith('hmcp_') ? Promise.resolve(found) : Promise.reject(new Error('The MCP refused that secret.'));
    },
  };
}

/** The chat callers the admin store uses (runs, model calls, undo, resources, types, approvals), each a fake. */
function adminChatApi() {
  return {
    run: fakeCaller<'run'>(({ run: id }) => Promise.resolve(run({ id }))),
    llmCall: fakeCaller<'llmCall'>(({ id }) => Promise.resolve(llmCall({ id }))),
    background: fakeCaller<'background'>(() => Promise.resolve({ accepted: true })),
    undoTurn: fakeCaller<'undoTurn'>(({ turn }) => Promise.resolve({ turn, undone: [], failed: [], notUndoable: [] })),
    resource: fakeCaller<'resource'>(({ uri }) => Promise.resolve({ stat: { uri, name: 'harness.md', type: 'file' as const, format: 'markdown', version: '1' }, text: { inline: '# Harness' } })),
    types: fakeCaller<'types'>(({ names }) => Promise.resolve({ types: [], missing: names })),
    approvals: fakeCaller<'approvals'>(() => Promise.resolve([])),
    approve: fakeCaller<'approve'>(({ approval: id, approve }) => Promise.resolve(approval({ id, status: approve ? 'approved' : 'denied' }))),
  };
}
type FakeAdminChatApi = ReturnType<typeof adminChatApi>;

/** The admin store on fakes, with its channels. */
export function fakeAdmin(options: { api?: FakeAdminApi; chat?: Partial<FakeAdminChatApi> } = {}) {
  const api = options.api ?? fakeAdminApi();
  const chatApi = { ...adminChatApi(), ...options.chat };
  const user = channel<UserEvent>();
  const logs = channel<{ system: SystemName; line: OutputLine }>();
  const systemLogs: SystemLogEvents = (system, listener) => logs.subscribe((event) => { if (event.system === system) { listener(event.line); } });
  const sender = fakeSender();
  const probe = fakeProbe();
  const admin = new AdminStore({ api, chat: chatApi, userEvents: user.subscribe, systemLogs, sender, probe });
  return { admin, api, chatApi, user, logs, sender, probe };
}
