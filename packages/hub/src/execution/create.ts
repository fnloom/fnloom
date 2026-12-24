/**
 * Builds the execution module from the other modules' interfaces: the ledger and limits over the store, the
 * policies, the two queues, the run service with its three executors (systems, the hub's own fns, the agent loop),
 * the hub AI with its hooks, the gateway systems forward LLM calls through, the handler relay, and the link
 * endpoints it serves. `executionModule` is the same as a boot `ModuleFactory`.
 */
import type { ModelInfo, Providers } from '@aeye/ai';
import { plugin } from '@ayepi/plugin';
import { hubLinkSpec, Json, RunId, WORKERS_OPTION, ZDR_OPTION, type ActorId } from '@fnloom/core';
import { ActionMessages } from './action-messages.ts';
import { COLD_GPU_WAIT, ColdGpuModels, type GpuSetting } from '../models/cold-gpu.ts';
import { spec } from '@ayepi/core';
import type { ContentStore } from '../api/index.ts';
import type { HubServices, ModuleContext, ModuleFactory } from '../boot/index.ts';
import { AeyeLlm, createHubAi, HubAiHooks, modelLimiter, SwitchingLlm } from './ai.ts';
import { HubAgentLoop, type AgentLoopDeps } from './agent.ts';
import { HubFns, SystemExecutor } from './executors.ts';
import { HubLlmGateway } from './gateway.ts';
import { HandlerRelay } from './handlers.ts';
import { registerRunFns } from './hub-fns.ts';
import { InteractionRecorder } from './interactions.ts';
import { HubLedger } from './ledger.ts';
import { HubLimitResolver } from './limits.ts';
import { ChildRelay, executionLinkHandlers, type ExecutionLinkEndpoints, type LinkHandler } from './link-handlers.ts';
import { ModelResolver } from './models.ts';
import { RunDeciders } from './deciders.ts';
import { HubPolicyEngine } from './policies.ts';
import { StoredProviders, type ProviderSource, type SeedKeys } from './providers.ts';
import { JoinedProviderSource, offeredBy, SystemProviderSource } from '../models/remote.ts';
import type { ProviderService } from './index.ts';
import type { ExecutionDeps, ExecutionHandover, Intake, LlmEngine, RunHosts } from './ports.ts';
import type { EventBus } from '../bus.ts';
import { rows } from '../store/rows.ts';

/** How often waits on runs another hub may settle are checked against the store (ms). */
const WAITER_CHECK = 2_000;
import { ExecutionQueues, type QueuePorts } from './queues.ts';
import { envStallWait, stallWaitOf, storedModelWait } from './model-wait.ts';
import type { StallWait, StreamGuardOptions } from './stream-guard.ts';
import type { HubCallContext } from './scope.ts';
import { HubRunService } from './runs.ts';
import { LedgerSpend } from './spend.ts';
import { messageOf } from './errors.ts';
import { HUB_SYSTEM } from '../catalog/availability.ts';
import { ConversationMedia } from '../chat/shown.ts';
import type { ModelCallHooks } from './model-hooks.ts';
import type { ModelDefaults } from './model-defaults.ts';
import { QueueView } from './queue-view.ts';
import { ModelPools } from '../models/pools.ts';
import { loadKeptModels, ModelCatalog } from '../models/sync.ts';

/** The model data the hub AI is built with: a list, or the daily-updated catalog's list read at each build (`models/sync.ts`). */
export type ModelList = ModelInfo[] | (() => ModelInfo[]);

/**
 * How the module reaches models: the stored provider records (the hub), fixed providers for the hub AI (tests and
 * live checks), or (in tests) an engine built on the hooks.
 */
export type LlmSource =
  | { readonly stored: ProviderSource; readonly models?: ModelList }
  | { readonly providers: Providers; readonly models?: ModelList }
  | { readonly engine: (hooks: HubAiHooks) => LlmEngine };

/**
 * Whether the hub requires zero data retention now: the admin's `zdr` hub option (`zdr.ts`), off when unset or
 * unreadable.
 */
export async function zdrRequired(store: ExecutionInput['store']): Promise<boolean> {
  const row = await store.table('hubOptions').get(ZDR_OPTION);
  return row?.key === ZDR_OPTION && row.value.required;
}

/**
 * The engine an `LlmSource` gives, how its providers are reloaded, and how to hear that they changed. The hub AI is
 * built requiring zero data retention while the admin's setting says so (read again on each reload, so changing the
 * setting reloads the providers).
 */
function engineOf(
  source: LlmSource, hooks: HubAiHooks, input: Pick<ExecutionInput, 'log' | 'settings' | 'store'>, pools: ModelPools, cold?: ColdGpuModels, guard?: Omit<StreamGuardOptions<HubCallContext>, 'blankRun'>,
): { engine: LlmEngine; providers: ProviderService; watch: (changed: () => void) => () => void } {
  const { log, settings } = input;
  const still = (): (() => void) => () => {};
  if ('engine' in source) return { engine: source.engine(hooks), providers: { reload: () => Promise.resolve() }, watch: still };
  const list = source.models;
  // read at each build: a newer daily model list rebuilds the AI through `providers.reload()`
  const models = (): { models?: ModelInfo[] } => list === undefined ? {} : { models: typeof list === 'function' ? list() : list };
  const zdr = { required: false };
  const initial = 'providers' in source ? source.providers : {};
  const engine = new SwitchingLlm((providers) => new AeyeLlm(createHubAi({ providers, hooks, log, zdr: zdr.required, pools, ...(cold === undefined ? {} : { cold }), ...models() }), { blankRun: settings.execution.FNLOOM_STREAM_BLANK_RUN, ...guard }), initial);
  pools.setProviders(initial);
  const readZdr = async (): Promise<void> => { zdr.required = await zdrRequired(input.store).catch(() => zdr.required); };
  // the model pools follow the providers the hub AI is built with (a member that left is no longer offered calls)
  const use = async (providers: Providers): Promise<void> => { await engine.use(providers); pools.setProviders(providers); };
  if (!('stored' in source)) {
    const fixed = 'providers' in source ? source.providers : {};
    return { engine, providers: { reload: async () => { await readZdr(); await use(fixed); } }, watch: still };
  }
  const { stored } = source;
  return { engine, providers: { reload: async () => { await readZdr(); await use(await stored.load()); } }, watch: (changed) => stored.watch?.(changed) ?? still() };
}

/** What the module is built from. */
export interface ExecutionInput extends ExecutionDeps, Pick<AgentLoopDeps, 'enrich' | 'planner' | 'media' | 'tokens'> {
  /** The ayepi ports the queues and rate limits run on (the store's, in production). */
  readonly ports: QueuePorts;
  readonly llm: LlmSource;
  /** The hub's actor: the hub's own work that serves no one is charged to it. */
  readonly hubActor?: ActorId | undefined;
  /** The model-call hooks extensions added (`model-hooks.ts`); only the built-ins when absent. */
  readonly modelHooks?: ModelCallHooks | undefined;
  /** Run ownership with whether a hub is alive (`updates/ownership.ts`); absent: one hub, as in tests. */
  readonly host?: (RunHosts & { alive(boot: string): Promise<boolean>; readonly lease: number }) | undefined;
  /** Started beside another hub (`FNLOOM_HANDOVER=standby`): no leasing and no restart recovery until `intake.activate()`. */
  readonly standby?: boolean | undefined;
  /** Events other hubs on the same data published (`bus/relay.ts`): their runs settling wake this hub's waits. */
  readonly remoteBus?: Pick<EventBus, 'subscribe'> | undefined;
  /** Extensions' default models per person (`model-defaults.ts`); none when absent. */
  readonly modelDefaults?: Pick<ModelDefaults, 'choose'> | undefined;
  /** The model data the hub AI is built with, kept fresh daily (`models/sync.ts`); the installed data when absent. */
  readonly modelCatalog?: ModelCatalog | undefined;
  /** Reads what a system uploaded for its LLM call (`LlmContentPart.ref`); absent, such a call is refused. */
  readonly content?: Pick<ContentStore, 'read'>;
}

/** The execution services every other module sees. */
type ExecutionServices = HubServices['execution'];

/** The execution module: its services, the extras other modules wire in, and its start and stop. */
export interface ExecutionModule extends ExecutionServices {
  readonly runs: HubRunService;
  readonly agents: HubAgentLoop;
  readonly handlers: HandlerRelay;
  /** The hub's own native fns: other modules register theirs here (`hub/search_fns`, …). */
  readonly hubFns: HubFns;
  /** What is on the run and model-call queue: counts by type, run and chat, and the items queued or leased (`QueueView`). */
  readonly queueView: QueueView;
  /** The hub link endpoints execution serves, for the link server. */
  readonly linkHandlers: { [K in ExecutionLinkEndpoints]: LinkHandler<K> };
  /**
   * Start the queues, pick up agents that were waiting for tools and hub fn runs a stop cut short, relay child runs
   * to their callers, fold each settled run into its fn's metrics, post background tool runs' results to their
   * sessions as they finish, and send a system its unsettled runs again each time it is connected.
   */
  start(): Promise<void>;
  stop(): Promise<void>;
  readonly intake: Intake;
  readonly handover: ExecutionHandover;
}

/** Build the execution module. */
export function createExecution(input: ExecutionInput): ExecutionModule {
  const spend = new LedgerSpend(input.store);
  const ledger = new HubLedger(input, spend);
  const limits = new HubLimitResolver(input, spend);
  const policies = new HubPolicyEngine(input);
  const recorder = new InteractionRecorder(input);
  const queues: ExecutionQueues = new ExecutionQueues(input, input.ports, {
    run: (job, signal): Promise<void> => runs.execute(job, signal),
    llm: (job, signal): Promise<void> => agents.handle(job, signal),
  });
  const runs: HubRunService = new HubRunService({ ...input, policies, ledger, queues, limits });
  policies.decideWith(new RunDeciders({ store: input.store, runs, ledger }));
  // an approval answered with edited args is checked again as a new call by the run service
  policies.editWith(runs);
  const hooks = new HubAiHooks({
    ...input, ledger, recorder, costs: runs, calls: input.calls, modelLimit: modelLimiter(input.settings, input.ports.rate), hubActor: input.hubActor,
    hooks: input.modelHooks, bus: input.bus,
  });
  const pools = new ModelPools({
    log: input.log, clock: input.clock, backoff: { first: input.settings.execution.FNLOOM_MODEL_POOL_BACKOFF, most: input.settings.execution.FNLOOM_MODEL_POOL_BACKOFF_MOST },
    // a member backed off three times in a row is down (`hub/provider.down`), and recovered when it takes work again
    health: (pool, health) => {
      if (health.kind === 'down') input.bus.publish('provider.down', { provider: health.provider, pool, error: health.error, until: health.until });
      else input.bus.publish('provider.recovered', { provider: health.provider, pool, downFor: health.downFor });
    },
  });
  // models GPU pools serve (the admin's `workers` option, read again every few seconds): calls wait for a GPU worker
  let gpu: GpuSetting | undefined;
  const readGpu = async (): Promise<void> => {
    const row = await input.store.table('hubOptions').get(WORKERS_OPTION);
    const value = row?.key === WORKERS_OPTION ? row.value.gpu : undefined;
    gpu = value === undefined ? undefined : { models: value.models, waitMs: value.waitMs ?? COLD_GPU_WAIT, ...(value.fallback === undefined ? {} : { fallback: value.fallback }) };
  };
  void readGpu().catch(() => undefined);
  setInterval(() => { void readGpu().catch(() => undefined); }, 5_000).unref();
  const cold = new ColdGpuModels({
    setting: () => gpu, log: input.log, clock: input.clock,
    say: (run, message) => { void runs.progress(RunId.parse(run), { fraction: 0, message }).catch(() => undefined); },
  });
  // how long a chat model call may send nothing (the admin's `modelWait` option over the env vars, read again every few
  // seconds): the stream guard stops a quiet call and its step is tried again; meanwhile the run is told what it waits on
  let stall: StallWait = envStallWait(input.settings.execution);
  const readStall = async (): Promise<void> => { stall = stallWaitOf((await storedModelWait(input.store)).value, input.settings.execution); };
  void readStall().catch(() => undefined);
  setInterval(() => { void readStall().catch(() => undefined); }, 5_000).unref();
  const { engine, providers, watch: watchProviders } = engineOf(input.llm, hooks, input, pools, cold, {
    stall: () => stall,
    heldUp: (ctx) => ctx.call !== undefined && cold.waiting(ctx.call.run),
    say: (ctx, message) => { if (ctx.call !== undefined) void runs.progress(ctx.call.run, { fraction: 0, message }).catch(() => undefined); },
  });
  const models = new ModelResolver(input);
  const agents: HubAgentLoop = new HubAgentLoop({ ...input, runs, queues, llm: engine, models, waitNote: () => stall.note });
  const hubFns = new HubFns();
  registerRunFns(hubFns, runs);
  hubFns.progressTo((run, report) => runs.progress(run, report));
  runs.use('system', new SystemExecutor(input));
  runs.use('hub', hubFns);
  runs.use('agent', agents);
  const llm = new HubLlmGateway({ ...input, runs, queues, llm: engine, models });
  // outside actions' words (MCP tools), written by the Action messages role's model when an admin turns it on
  const actionMessages = new ActionMessages({
    store: input.store, clock: input.clock, log: input.log, catalog: input.catalog, llm: () => llm,
    argsSchema: async (fn) => Json.parse((await input.catalog.signature(fn)).argsJsonSchema),
    model: () => input.roles.resolve('action_messages'),
  });
  runs.wordWith(actionMessages);
  const handlers = new HandlerRelay({ ...input, runs });
  const relay = new ChildRelay(input);
  const stops: Array<() => void> = [];
  const host = input.host;
  const queueView = new QueueView(queues, host === undefined ? undefined : { boot: host.boot, of: async (run) => (await input.store.table('runs').get(run))?.host });
  /** Whether restart recovery ran (at start, or at activation for a standby hub). */
  let recovered = false;
  // a standby hub leases nothing until it is activated
  if (input.standby === true) queues.hold();
  /**
   * Several hubs on the same data: runs of a hub that went away (no word from it for a lease) are taken over, as a
   * start would: its waiting agent runs re-armed, its hub runs and the runs of systems connected here sent again.
   */
  const takeOver = async (): Promise<void> => {
    if (host === undefined || queues.held) return;
    const gone = new Map<string, boolean>();
    const isGone = async (boot: string): Promise<boolean> => {
      const known = gone.get(boot);
      if (known !== undefined) return known;
      const dead = !await host.alive(boot);
      gone.set(boot, dead);
      return dead;
    };
    const systems = new Set<string>();
    let waiting = false;
    for await (const run of rows(input.store.table('runs'), { where: { status: { in: ['running', 'queued', 'waiting'] } } })) {
      if (run.host === undefined || run.host === host.boot || !await isGone(run.host)) continue;
      if (run.status === 'waiting') waiting = true;
      else if (run.system === HUB_SYSTEM || input.link.connection(run.system) !== undefined) systems.add(run.system);
    }
    const foreign = (run: { readonly host?: string | undefined }): boolean => run.host !== undefined && run.host !== host.boot && gone.get(run.host) === true;
    if (waiting) await agents.recover(foreign);
    for (const system of systems) await runs.resend(system, foreign);
  };

  const modelCatalog = input.modelCatalog ?? new ModelCatalog();
  return {
    runs, agents, llm, limits, ledger, policies, handlers, hubFns, providers, compaction: agents.compaction, actionMessages,
    modelCatalog,
    models,
    queueView,
    pools: { list: () => pools.list(), queueDepth: () => queueView.byModel(), inFlight: () => queueView.inFlightByModel() },
    linkHandlers: executionLinkHandlers({ ...input, runs, gateway: llm, handlers }),
    async start() {
      // the index's embedders hear that the hub AI now has a system's provider (they wait for it before embedding)
      const reload = async (): Promise<void> => { await providers.reload(); input.bus.publish('capabilities.changed', {}); };
      // the daily model list the store keeps goes in before the first build, so the hub AI is built once with it
      await loadKeptModels(input.store, modelCatalog, input.log).catch((error: unknown) => { input.log.warn('models.sync.kept-copy-failed', { error: messageOf(error) }); });
      await reload();
      stops.push(watchProviders(() => {
        void reload().catch((error: unknown) => { input.log.error('providers.reload-failed', { error: messageOf(error) }); });
      }));
      // rows queued before tags (a 0.9.0 data folder) get theirs, and their priority, before any is leased
      await queues.upgrade().catch((error: unknown) => { input.log.warn('queues.upgrade-failed', { error: messageOf(error) }); });
      queues.start();
      stops.push(runs.onSettled((run) => {
        void input.metrics.settled(run).catch((error: unknown) => { input.log.error('fn.metrics.failed', { run: run.id, fn: run.fn, error: messageOf(error) }); });
      }), runs.onSettled((run, settled) => {
        void agents.reportBack(run, settled).catch((error: unknown) => { input.log.error('agent.report-back-failed', { run: run.id, error: messageOf(error) }); });
      }));
      stops.push(relay.start(), input.bus.subscribe('system.status', ({ system, status }) => {
        // a standby hub sends nothing again until it is activated (the hub it stands beside still runs them)
        if (status !== 'connected' || !recovered) return;
        void runs.resend(system).catch((error: unknown) => { input.log.error('run.resend-failed', { system, error: messageOf(error) }); });
      }));
      if (input.standby === true) {
        input.log.info('execution.standby', {});
      } else {
        await recover();
      }
      input.log.info('execution.started', {});
    },
    async stop() {
      for (const stop of stops.splice(0)) stop();
      runs.drain();
      await queues.stop();
      input.log.info('execution.stopped', {});
    },
    handover: {
      awaitingHere: () => agents.awaitingHere(),
      handOver: (run, to) => agents.handOver(run, to),
      adopt: (run) => agents.adopt(run),
      takeOver: async () => {
        if (!recovered) return;
        await takeOver();
        await agents.adoptOwn();
      },
    },
    intake: {
      hold: () => { queues.hold(); },
      resume: () => { queues.resume(); },
      held: () => queues.held,
      activate: async () => {
        queues.resume();
        if (!recovered) await recover();
      },
    },
  };

  /**
   * Restart recovery: re-arm waiting agent runs, send the hub's own runs again, watch deadlines, and (several hubs) wake
   * waits on other hubs' runs and take over a gone hub's runs. At start, or for a standby hub when it is activated (the
   * hub it stood beside has drained), never before: a standby hub must not pick up runs another hub still runs.
   */
  async function recover(): Promise<void> {
    if (recovered) return;
    recovered = true;
    await agents.recover();
    await runs.resend(HUB_SYSTEM);
    await runs.watchDeadlines();
    if (host !== undefined) {
      // a run this hub waits on may settle on another hub: its event wakes the wait, and a slow poll backs it up
      if (input.remoteBus !== undefined) {
        stops.push(input.remoteBus.subscribe('run.update', ({ run }) => { void runs.checkWaiter(run).catch(() => undefined); }));
      }
      const waiters = setInterval(() => { void runs.checkWaiters().catch((error: unknown) => { input.log.warn('run.waiters.check-failed', { error: messageOf(error) }); }); }, WAITER_CHECK);
      waiters.unref();
      const sweep = setInterval(() => { void takeOver().catch((error: unknown) => { input.log.warn('run.take-over.failed', { error: messageOf(error) }); }); }, host.lease);
      sweep.unref();
      stops.push(() => { clearInterval(waiters); clearInterval(sweep); });
    }
    input.log.info('execution.recovered', {});
  }
}

/** The slice of the hub link execution serves: the same endpoint objects, so its types are the spec's. */
export const EXECUTION_LINK_SPEC = spec({
  endpoints: {
    call: hubLinkSpec.endpoints.call,
    handle: hubLinkSpec.endpoints.handle,
    control: hubLinkSpec.endpoints.control,
    progress: hubLinkSpec.endpoints.progress,
    allow: hubLinkSpec.endpoints.allow,
    undoWith: hubLinkSpec.endpoints.undoWith,
    updateResult: hubLinkSpec.endpoints.updateResult,
    llm: hubLinkSpec.endpoints.llm,
    propose: hubLinkSpec.endpoints.propose,
  },
});

/** The providers connected systems bring, over their links. */
function systemProviders(hub: HubServices): SystemProviderSource {
  return new SystemProviderSource({ link: hub.link.connections, catalog: hub.catalog, bus: hub.bus, log: hub.log, offered: offeredBy(hub.link.lifecycle) });
}

/** People's ChatGPT plans, read from the models module when asked (it and execution each use the other). */
function chatgptPlans(hub: HubServices): ProviderSource {
  return { load: () => hub.models.chatgpt.load(), watch: (changed) => hub.models.chatgpt.watch(changed) };
}

/**
 * The hub's providers: its stored records, keys revealed from the api module's vault (reached lazily), seeded once
 * from the bootstrap API keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` or `GOOGLE_API_KEY`,
 * `OPENROUTER_API_KEY`).
 */
function storedProviders(hub: HubServices, owner: ActorId): StoredProviders {
  const env = hub.settings.modelEnv;
  const given = {
    openai: env.OPENAI_API_KEY, anthropic: env.ANTHROPIC_API_KEY, google: env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY, openrouter: env.OPENROUTER_API_KEY,
  };
  const keys: SeedKeys = Object.fromEntries(Object.entries(given).filter((entry): entry is [string, string] => entry[1] !== undefined));
  return new StoredProviders({
    store: hub.store, log: hub.log, clock: () => hub.clock(),
    secrets: { store: (input) => hub.api.secrets.store(input), reveal: (id) => hub.api.secrets.reveal(id) },
    seed: { keys, owner }, ollamaCap: hub.settings.contextorEnv.FNLOOM_OLLAMA_DEFAULT_CTX,
  });
}

/** The prompt planner the agent loop calls, as a delegate that looks the contextor module up on each call. */
export function contextorPorts(hub: Pick<HubServices, 'contextor'>): Pick<ExecutionInput, 'planner' | 'tokens'> {
  return {
    tokens: { forModel: (model) => hub.contextor.tokens.forModel(model) },
    planner: {
      plan: (input) => hub.contextor.planner.plan(input),
      draft: (input) => hub.contextor.planner.draft(input),
      interpret: (call, prompt) => hub.contextor.planner.interpret(call, prompt),
      // a fn's tool for a call of it by name the prompt didn't send (dynamic tool calling)
      calledTool: (prompt, fn) => hub.contextor.planner.calledTool?.(prompt, fn) ?? Promise.resolve(undefined),
      exposed: (exposures, to) => hub.contextor.planner.exposed(exposures, to),
      names: (to) => hub.contextor.planner.names(to),
      writeArgs: (to, calls) => hub.contextor.planner.writeArgs(to, calls),
      settled: (input) => hub.contextor.planner.settled(input),
      room: (agent, model) => hub.contextor.planner.room?.(agent, model) ?? Promise.resolve(Number.POSITIVE_INFINITY),
    },
  };
}

/** The chat services execution uses. */
export type ChatPorts = Pick<ExecutionInput, 'presence' | 'turns' | 'enrich' | 'approvers'>;

/**
 * The chat services execution uses, as delegates that look chat up on each call, so building execution never builds
 * chat (chat, in turn, uses execution).
 */
export function chatPorts(hub: Pick<HubServices, 'chat'>): ChatPorts {
  return {
    presence: { active: (session) => hub.chat.sessions.active(session) },
    turns: {
      begin: (input) => hub.chat.turns.begin(input),
      stream: (message, delta) => { hub.chat.turns.stream(message, delta); },
      finish: (message, parts, status) => hub.chat.turns.finish(message, parts, status),
      settle: (turn, status) => hub.chat.turns.settle(turn, status),
      track: (message, calls) => hub.chat.turns.track(message, calls),
      suggested: (message, record) => hub.chat.turns.suggested(message, record),
      followUp: (input) => hub.chat.turns.followUp(input),
      prep: (turn) => hub.chat.turns.prep?.(turn),
    },
    enrich: { render: (message, examples) => hub.chat.enrich.render(message, examples) },
    approvers: { approvers: (approver, turnUser) => hub.chat.approvers.approvers(approver, turnUser) },
  };
}

/** The metrics services execution feeds, as delegates that look the metrics module up on each call. */
export function metricsPorts(hub: Pick<HubServices, 'metrics'>): Pick<ExecutionInput, 'calls' | 'metrics'> {
  return {
    calls: { begin: (site, queuedAt) => hub.metrics.calls.begin(site, queuedAt), get: (id) => hub.metrics.calls.get(id), list: (query) => hub.metrics.calls.list(query) },
    metrics: { settled: (run) => hub.metrics.fns.settled(run) },
  };
}

/** The execution module as a boot module factory. Other modules are reached lazily (`chatPorts`). */
export function executionModule(options: {
  /** Where models come from; defaults to OpenRouter with the key in the model env slice. */
  readonly llm?: (hub: HubServices) => LlmSource;
  /**
   * Implement the hub fns other modules provide, on the module's `HubFns` (called once it is built), with the hub fns
   * extensions add (`ModuleContext.extensionFns`).
   */
  readonly hubFns?: (module: ExecutionModule, hub: HubServices, extensionFns: ModuleContext['extensionFns']) => void;
} = {}): ModuleFactory<'execution'> {
  return ({ hub, hubActor, modelHooks, modelDefaults, jobQueue, extensionFns, hubHost, remoteBus }) => {
    // the model data, with the daily-pulled list over the installed one once the models module loads it
    const modelCatalog = new ModelCatalog();
    const settings = { queue: hub.settings.queueEnv, model: hub.settings.modelEnv, execution: hub.settings.executionEnv };
    const module = createExecution({
      settings,
      hubActor,
      modelHooks,
      modelDefaults,
      modelCatalog,
      log: hub.log,
      clock: () => hub.clock(),
      store: hub.store,
      bus: hub.bus,
      catalog: hub.catalog,
      link: hub.link.connections,
      instances: hub.link.instances,
      config: hub.link.config,
      roles: { resolve: (role) => hub.models.roles.resolve(role) },
      access: { scope: (actor) => hub.access.scope(actor) },
      connections: { forRun: (connection, actor) => hub.connections.forRun(connection, actor), unconnected: (record, args) => hub.connections.unconnected(record, args) },
      // read when a run needs it: the vault module is built after this one
      vault: {
        get guard() { return hub.vault.guard; },
        unavailable: (fn, person) => hub.vault.unavailable(fn, person),
        callProblem: (args, person, fn) => hub.vault.callProblem(args, person, fn),
      },
      ...chatPorts(hub),
      ...contextorPorts(hub),
      ...metricsPorts(hub),
      // images and shown resources as each call's model takes them, read through the resources module when a call is made
      media: new ConversationMedia({ content: () => hub.resources.content, models: () => hub.execution.llm.models(), maxChars: hub.settings.resourcesEnv.FNLOOM_READ_CHARS }),
      // what a system uploaded for its LLM call, read when the call is made
      content: { read: (ref, offset, length) => hub.api.content.read(ref, offset, length) },
      // the job queue backend's ports (`FNLOOM_QUEUE`), the store's own by default
      ports: jobQueue ?? hub.store.ports,
      llm: options.llm?.(hub) ?? { stored: new JoinedProviderSource([storedProviders(hub, hubActor), systemProviders(hub), chatgptPlans(hub)]), models: () => modelCatalog.list() },
      // several hubs on the same data: runs carry this hub's boot, and recovery takes only its own or a gone hub's
      host: hubHost,
      standby: hub.settings.updatesEnv.FNLOOM_HANDOVER === 'standby',
      remoteBus,
    });
    options.hubFns?.(module, hub, extensionFns);
    return {
      services: module,
      hooks: { work: { up: () => module.start(), pre: () => module.stop() } },
      linkPlugins: [plugin({ name: 'execution', spec: EXECUTION_LINK_SPEC }).handlers(() => module.linkHandlers)],
    };
  };
}
