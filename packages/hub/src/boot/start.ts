/**
 * `startHub`: the hub process from settings to a listening port, and back down. The order, as `@ayepi/updown`
 * components (each stops after everything that depends on it):
 *
 *   log → store → plugins (web API and link plugins installed) → work (modules' queues)
 *       → http (the port) → links (system connections) → installed (systems the hub runs)
 *
 * Stopping drains in reverse: installed systems are asked to stop, connections are told the hub is shutting down,
 * the port stops taking requests, queues stop, plugins are uninstalled, the store closes, and the log flushes last.
 */
import { PeopleRules } from '../access/people.ts';
import { join, resolve } from 'node:path';
import { verifyJwt } from '@ayepi/auth/server';
import { peers, server, spec, type AnySpec, type Server } from '@ayepi/core';
import { mountFiles } from '@ayepi/files/server';
import type { Logger } from '@ayepi/log';
import { createPluginHost } from '@ayepi/plugin';
import { updown, type Component } from '@ayepi/updown';
import { carriedFile, extensionSystems } from '../extensions/systems.ts';
import { mintId, readOnlyCapabilities, SystemName, systemLinkSpec, type ActorId, type CapabilityName, type SystemActor } from '@fnloom/core';
import { ModelCallHooks } from '../execution/model-hooks.ts';
import { ModelDefaults } from '../execution/model-defaults.ts';
import { installSource } from '../api/admin-ops.ts';
import { KeySignIns } from '../api/key-sign-ins.ts';
import { McpSignIns } from '../mcp/sign-ins.ts';
import { contextOf, extensionParts, extensionViews, ExtensionBundleRoute, LICENSE_CHECK, noExtensions, openJobQueue, replacedModules, storeFactory } from '../extensions/host.ts';
import type { HubExtension } from '../extensions/index.ts';
import { ExtensionHubFns, NO_EXTENSION_HUB_FNS } from '../extensions/hub-fns.ts';
import { JobScheduler } from '../jobs/index.ts';

/** How often due context sources are looked for (ms). */
const SOURCES_TICK = 60_000;
import { classifyEnvelope } from '../execution/queue-tags.ts';
import { BusRelay } from '../bus/relay.ts';
import { crossHubEvents, relaySees } from '../api/events.ts';
import type { HubServices } from './index.ts';
import { HubMeta } from '../store/hub-meta.ts';
import { backupBeforeMigrate } from '../updates/backup.ts';
import { licenseEnding } from '../events/native.ts';
import { HubHost, NamedLeases } from '../updates/ownership.ts';
import { hubUiInfo } from '../updates/version.ts';
import { UpdateService } from '../updates/service.ts';
import { HubDrain } from '../updates/drain.ts';
import { Handover } from '../updates/handover.ts';
import { HubFns } from '../execution/executors.ts';
import { HUB_READ_ENDPOINTS, hub as sdkHub } from '@fnloom/sdk';
import type { UpdatePolicy } from '../updates/policy.ts';
import { HubAlive } from '../updates/ownership.ts';
import { systemFacts } from '../updates/system-facts.ts';
import { runDataSteps, updateDataSteps } from '../store/data-steps.ts';
import { QueueView } from '../execution/queue-view.ts';
import { AGENT_KIND } from '../execution/index.ts';
import { machineZone, setHubPlace } from '../execution/time.ts';
import { retentionJob } from '../execution/retention.ts';
import { existsSync, readFileSync } from 'node:fs';
import { Marketplace, publicMarketplaceSource } from '../marketplace/index.ts';
import { MarketplaceInstaller } from '../marketplace/install.ts';
import { agentNames } from '../catalog/injections.ts';
import { createTelemetry } from '../telemetry/index.ts';
import { instrumentHub, observeHttp, observeJob } from '../telemetry/instrument.ts';
import { traceHub } from '../telemetry/spans.ts';
import { hubFnNames, hubManifest } from './hub-manifest.ts';
import { ACCESS_TOKEN, announceSetup, SETUP_FILE, sweepAuthSessions } from '../api/auth.ts';
import { FILES_PATH, HttpFront } from '../api/http.ts';
import { generateVapidKeys, webPushSender, type PushSender } from '../api/push.ts';
import { SandboxPageRoute } from '../api/sandbox-page.ts';
import { AuthorityRoute, ClientBuildRoute, WebAppRoute } from '../api/serve.ts';
import { ConnectCallbackRoute } from '../api/connect.ts';
import { WebhookRoute } from '../api/webhooks.ts';
import { DevSignInRoute, devSignInSwitch } from '../api/dev-sign-in.ts';
import { NamedContentFiles } from '../api/files.ts';
import { openContentFiles } from '../resources/storage.ts';
import { allRows, firstRow } from '../store/rows.ts';
import { webPlugins } from '../api/web/index.ts';
import { MemoryEventBus } from '../bus/memory.ts';
import { HUB_SYSTEM } from '../catalog/availability.ts';
import { JwtSystemTokens } from '../link/tokens.ts';
import type { HubStore } from '../store/index.ts';
import { parseHubSettings, type HubSettings } from './env.ts';
import { HUB_INFO, HUB_PACKAGE_DIR } from './info.ts';
import { readHubIdentity } from './identity.ts';
import { HubBackups } from '../backup/service.ts';
import { backupPathsOf } from '../backup/paths.ts';
import { applyHubTimeZone } from './time-zone.ts';
import { loadKeys, randomSecret, type KeyMaker } from './keys.ts';
import { makeLogger } from './log.ts';
import { VaultGuard } from '../vault/guard.ts';
import { guardedStore } from '../vault/store.ts';
import { apiServices, assemble, type BaseServices } from './services.ts';
import { COMPONENTS, type ComponentName, type ModuleBuild, type RunningHub, type StageHooks, type StartOptions } from './index.ts';

/** How often expired sign-ins are swept away. */
const AUTH_SWEEP_EVERY = 3_600_000;
/** The signals that stop the hub (`SIGBREAK` is Ctrl+Break on Windows). */
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const;
/** How often the https certificate is checked against this computer's addresses. */
const TLS_RECHECK = 60_000;

/** What `startHub` can be given beyond `StartOptions`, for tests. */
export interface StartSeams {
  readonly keyMaker?: KeyMaker;
  readonly pushSender?: PushSender;
  /** Tests only: behave as a hub from before hosts (0.8.2): no boot on its runs, never says it is alive. */
  readonly preHost?: boolean;
}

/** The hub's own actor, made on first start. */
export async function ensureHubActor(store: HubStore, clock: () => number, name: string): Promise<ActorId> {
  const hub = HUB_SYSTEM;
  const found = await firstRow(store.table('actors'), { where: { kind: 'system' } }, (actor) => actor.kind === 'system' && actor.system === hub);
  if (found !== undefined) { return found.id; }
  const actor: SystemActor = { id: mintId('actor'), kind: 'system', system: hub, name, about: 'The hub itself.', createdAt: clock(), disabled: false };
  await store.table('actors').insert(actor);
  return actor.id;
}

/** The web build folder: the setting, or `packages/web/dist` beside the hub package. */
export function webDist(settings: HubSettings): string {
  return settings.httpEnv.FNLOOM_WEB_DIST === '' ? join(HUB_PACKAGE_DIR, '..', 'web', 'dist') : settings.httpEnv.FNLOOM_WEB_DIST;
}

/** An empty ayepi server that plugins are installed into. */
function emptyServer(options: Parameters<typeof server>[2]): Server<AnySpec> {
  return server(spec({ endpoints: {} }), [], options);
}

/** The hooks every module gave for one lifecycle component, run in module order (and reverse to stop). */
function moduleHooks(builds: ReadonlyArray<ModuleBuild<unknown>>, stage: 'work' | 'links' | 'installed'): Required<StageHooks> {
  const hooks = builds.flatMap((build) => (build.hooks?.[stage] === undefined ? [] : [build.hooks[stage]]));
  return {
    up: async () => { for (const hook of hooks) { await hook.up?.(); } },
    pre: async () => { for (const hook of [...hooks].reverse()) { await hook.pre?.(); } },
    post: async () => { for (const hook of [...hooks].reverse()) { await hook.post?.(); } },
  };
}

/** When an access token expires (ms since the epoch), or undefined when it isn't one of the hub's. */
export function accessTokenExpiry(token: string, secret: string): number | undefined {
  try {
    const { exp } = verifyJwt(token, { secret, ...ACCESS_TOKEN });
    return exp === undefined ? undefined : exp * 1000;
  } catch {
    return undefined;
  }
}

/** Start a hub. */
export async function startHub(options: StartOptions & StartSeams): Promise<RunningHub> {
  const settings = options.settings ?? parseHubSettings();
  const clock = options.clock ?? Date.now;
  const extensions = options.extensions ?? noExtensions();
  // what modules and extensions read: never the loader's object, which can check licenses again
  const capabilities = readOnlyCapabilities(extensions.capabilities);
  const has = (name: CapabilityName): boolean => capabilities.has(name);
  const points = <T>(pick: (extension: HubExtension) => readonly T[] | undefined): T[] => extensions.loaded.flatMap(({ extension }) => [...(pick(extension) ?? [])]);
  // the vault's guard, before the logger and the store: both mask with it from the moment the vault loads its values
  const vaultGuard = new VaultGuard({ minLength: settings.vaultEnv.FNLOOM_VAULT_MIN_NEEDLE });
  const log: Logger = options.log ?? makeLogger(settings, clock, vaultGuard, points((e) => e.telemetry?.logTransports).map((make) => make(settings)));
  const restoreConsole = options.log === undefined ? log.interceptConsole() : () => undefined;
  const bus = new MemoryEventBus((event, error) => { log.error('bus.listener.failed', { event }, error); });
  const modules = replacedModules(options.modules, extensions.loaded, log);
  // the zone for people the hub knows no zone for yet, and for work with no person behind it
  const hubPlace = setHubPlace({ timeZone: settings.hubEnv.FNLOOM_TIME_ZONE === '' ? machineZone() : settings.hubEnv.FNLOOM_TIME_ZONE });
  if (settings.hubEnv.FNLOOM_TIME_ZONE !== '' && hubPlace.timeZone !== settings.hubEnv.FNLOOM_TIME_ZONE) log.warn('hub.time-zone.unknown', { given: settings.hubEnv.FNLOOM_TIME_ZONE, using: hubPlace.timeZone });

  // a database that exists before this start is copied before a new version's migrations change it
  const dbFile = settings.hubEnv.FNLOOM_DB_FILE;
  const existed = settings.extensionsEnv.FNLOOM_STORE !== 'sqlite' || (dbFile !== ':memory:' && dbFile !== '' && existsSync(dbFile));
  const opened = await storeFactory(settings, modules, points((e) => e.storeDrivers), has)({
    // vector tables are sized by the embedder's declaration once the index knows it (`vectors.ensure`)
    file: settings.hubEnv.FNLOOM_DB_FILE, now: clock, log,
    tuning: settings.storeEnv,
    // the extensions' own tables, made and upgraded by `migrate` with the hub's
    tables: points((e) => e.tables),
  });
  const store = guardedStore(opened, vaultGuard);
  /** Once the lifecycle starts, stopping it closes the store and the log. */
  let lifecycleOwns = false;
  try {
    // `_hub`: refuse data a newer hub wrote that this one can't read; copy the database when the version changed
    const meta = store.meta === undefined ? undefined : new HubMeta(store.meta, { version: HUB_INFO.version, clock, log });
    await meta?.assertReadable();
    if (existed && settings.updatesEnv.FNLOOM_BACKUPS && meta !== undefined) {
      const { FNLOOM_BACKUP_KEEP: keep, FNLOOM_BACKUP_DAYS: days } = settings.updatesEnv;
      await backupBeforeMigrate({
        backup: store.backup === undefined ? undefined : (file) => store.backup?.(file) ?? Promise.resolve(false),
        dir: join(settings.hubEnv.FNLOOM_DATA, 'backups'), from: await meta.lastVersion(), to: HUB_INFO.version, keep, days, clock, log,
      });
    }
    await store.migrate();
    await meta?.recordStart();
    const keys = await loadKeys(settings, options.keyMaker ?? { secret: randomSecret, vapid: generateVapidKeys });
    const identity = await readHubIdentity(store, settings.hubEnv.FNLOOM_NAME, HUB_INFO.version);
    // an admin's zone (Settings › Hub) wins over FNLOOM_TIME_ZONE and the machine's
    await applyHubTimeZone(store, settings.hubEnv.FNLOOM_TIME_ZONE);
    const hubActor = await ensureHubActor(store, clock, identity.name);

    // the API docs take the name the hub started with
    // request bodies are capped as they are read: JSON at FNLOOM_MAX_BODY (as big as a browser socket's message), a
    // multipart form at FNLOOM_MAX_UPLOAD; streamed uploads (`/_files`) check their own size
    const web = emptyServer({ maxBody: settings.httpEnv.FNLOOM_MAX_BODY, maxForm: settings.httpEnv.FNLOOM_MAX_UPLOAD, docs: settings.httpEnv.FNLOOM_DOCS ? { info: { title: identity.name, version: identity.version } } : false, shed: {
      thresholdMs: settings.httpEnv.FNLOOM_SHED_THRESHOLD, sustainedMs: settings.httpEnv.FNLOOM_SHED_SUSTAINED, recoverMs: settings.httpEnv.FNLOOM_SHED_RECOVER,
      response: () => Response.json({ error: { code: 'OVERLOADED', message: 'the hub is busy; try again shortly' } }, { status: 503, headers: { 'retry-after': '1' } }),
    } });
    const systems = peers(systemLinkSpec);
    // a newer SDK's call with a top-level key this hub doesn't know loses the key instead of being refused (link protocol 2)
    const link = emptyServer({ peers: systems, unknownKeys: 'strip' });
    // raw content and forms: files by default, the hub's database with FNLOOM_CONTENT_AT=database
    // or a files store an extension adds (`HubExtension.filesStores`)
    const contentFiles = openContentFiles({
      at: settings.resourcesEnv.FNLOOM_CONTENT_AT, dir: settings.hubEnv.FNLOOM_FILES_DIR, database: settings.hubEnv.FNLOOM_DB_FILE, store: settings.extensionsEnv.FNLOOM_STORE,
      busyTimeout: settings.storeEnv.FNLOOM_DB_BUSY_TIMEOUT, clock, onError: (error, op, key) => { log.warn('files.failed', { op, key }, error); },
    }, points((e) => e.filesStores), has);
    // the job queue backend (`FNLOOM_QUEUE`): the store's own ports, or an extension's, with the vault's guard in front
    const jobQueue = await openJobQueue({ settings, store, log }, points((e) => e.queueBackends), has, vaultGuard);
    // this hub among the hubs on the same data (an update beside the old version, replicas): runs carry its boot, its
    // live events reach the others' windows, and named leases keep one-at-a-time work to one hub
    const standby = settings.updatesEnv.FNLOOM_HANDOVER === 'standby';
    const hubHost = new HubHost({ kv: store.ports.work.store, version: HUB_INFO.version, lease: settings.updatesEnv.FNLOOM_HUB_LEASE, clock, log, standby });
    const leases = new NamedLeases(jobQueue.ports.work.store, hubHost.boot, settings.updatesEnv.FNLOOM_HUB_LEASE);
    // alone, nothing is written for other processes; with another hub on the data, the pub/sub is shared and events cross
    let otherHubs = 0;
    // set once the hub's services exist: a hub that went away has its runs taken over at once
    const peersChanged: { on?: (others: readonly string[]) => void } = {};
    const stopPeers = hubHost.onPeers((others) => {
      otherHubs = others.length;
      peersChanged.on?.(others);
      store.ports.shareProcesses?.(otherHubs > 0);
      if (jobQueue.ports !== store.ports) jobQueue.ports.shareProcesses?.(otherHubs > 0);
    });
    const relay = new BusRelay({ bus, pubsub: store.ports.bus, boot: hubHost.boot, events: crossHubEvents(), log, active: () => otherHubs > 0 });
    const telemetry = createTelemetry();
    const modelHooks = new ModelCallHooks();
    const modelDefaults = new ModelDefaults(log);
    const files = new NamedContentFiles(contentFiles.files);
    const mounted = mountFiles(web, files, { secret: keys.filesSecret, basePath: FILES_PATH, expiresIn: Math.round(settings.httpEnv.FNLOOM_PRESIGN_TTL / 1000), now: clock });

    const base: BaseServices = { settings, log, clock, bus, store, capabilities, telemetry };
    // a fn's numbers and a context item's change reach only those who may see it (`api/events.ts`), once the hub is built
    const assembled: { hub?: HubServices } = {};
    const api = apiServices(base, {
      keys, files, guard: vaultGuard, sees: () => (assembled.hub === undefined ? undefined : relaySees(assembled.hub)), eventsBus: relay.merged, presign: mounted.presign, pushSender: options.pushSender ?? webPushSender({ ...keys.vapid, subject: settings.pushEnv.FNLOOM_VAPID_SUBJECT }),
      identityProviders: extensions.loaded.flatMap((one) => (one.extension.identityProviders ?? []).map((make) => ({ make, settings: one.settings }))),
    });
    // the hub fns extensions add (`HubExtension.hubFns`), checked again against the hub's own names; a fn whose
    // capability is off now is left out of the hub's contract
    const extensionFns = extensions.loaded.some((one) => (one.extension.hubFns ?? []).length > 0)
      ? new ExtensionHubFns(extensions.loaded, capabilities, await hubFnNames())
      : NO_EXTENSION_HUB_FNS;
    for (const off of extensionFns.off()) log.info('extension.hub-fn.off', off);
    const { hub, builds, context } = assemble(base, api, modules, {
      peers: systems, hubActor, systemTokens: new JwtSystemTokens({ secret: keys.jwtSecret, ttl: settings.authEnv.FNLOOM_ACCESS_TTL }), vaultGuard,
      modelHooks, modelDefaults, ...(jobQueue.ports === store.ports ? {} : { jobQueue: jobQueue.ports }), extensionFns,
      ...(options.preHost === true ? {} : { hubHost }), ...(relay.on ? { remoteBus: relay.remote } : {}),
    });
    assembled.hub = hub;
    // what each extension adds once the hub's services exist (their factories read services lazily)
    const added = extensionParts(extensions.loaded, hub);
    for (const hook of added.modelCallHooks) modelHooks.add(hook);
    for (const one of added.modelDefaults) modelDefaults.add(one);
    // people connecting outside apps to hub MCPs as themselves (an extension's OAuth), read on every MCP request
    hub.mcp.endpoints.useSignIns(new McpSignIns(added.mcpSignIns, has));
    const built = [...builds(), ...extensions.loaded.flatMap((one) => Object.entries(one.extension.modules ?? {}).map(([name, make]) => {
      log.info('extension.module.built', { extension: one.extension.name, module: name });
      return make({ ...context, ...contextOf(one, hub) });
    }))];
    const stopAudit = added.audit.map((subscribe) => subscribe(bus));
    const hubFns = new Set((await hubManifest(extensionFns.decls())).fns.map((fn) => `${HUB_SYSTEM}/${fn.name}`));
    const stopInstruments = instrumentHub(telemetry, {
      bus, queue: () => jobQueue.ports.work.queue, clock, version: HUB_INFO.version, hubFns,
      loop: () => hub.workers.loop.view().minute,
      consumers: async () => (await store.table('eventConsumers').find({ limit: 1000, unread: { filter: [], gaps: [], poisoned: [] } })).items,
      ...(store.size === undefined ? {} : { dbBytes: () => store.size?.() ?? Promise.resolve(undefined) }),
    });
    // spans of turns, runs and model calls, made only while an exporter listens (`telemetry/spans.ts`)
    const stopTraces = traceHub(telemetry.spans, { bus, store: () => store, clock, failed: (error) => { log.debug('telemetry.span.failed', {}, error); } });
    const marketplaceKeys = settings.extensionsEnv.FNLOOM_MARKETPLACE_KEYS.split(',').map((key) => key.trim()).filter((key) => key !== '');
    const marketplace = new Marketplace([publicMarketplaceSource({ url: settings.extensionsEnv.FNLOOM_MARKETPLACE_URL, keys: marketplaceKeys, clock }), ...added.marketplaceSources], has);
    const marketplaceInstaller = new MarketplaceInstaller({
      marketplace, log, maxUnpacked: settings.packagingEnv.FNLOOM_PACKAGE_MAX,
      runsOn: settings.hubEnv.FNLOOM_RUNS_ON, hubUrl: settings.packagingEnv.FNLOOM_PUBLIC_URL ?? settings.hubEnv.FNLOOM_URL,
      put: (bytes, mime) => hub.api.content.put(bytes, mime),
      installZip: (input) => hub.link.packages.installZip(input),
      // a paid system an extension package carries: the one install of carried systems (`installSystem` with `{ carried }`)
      installCarried: async ({ system, instance, by }) => {
        const installed = await hub.link.supervisor.install({ source: await installSource(hub, { carried: system }), ...(instance === undefined ? {} : { instance }), by });
        return { name: installed.name, version: installed.version };
      },
      installedVersion: async (ref) => (await hub.store.table('instances').get(ref))?.installed?.version,
      // the listings' installed instances (the ones the hub runs) and whether the system runs one or many
      installs: async (system) => {
        const [rows, record] = await Promise.all([allRows(hub.store.table('instances'), { where: { system } }), hub.store.table('systems').get(system)]);
        return { instances: rows.flatMap((row) => (row.installed === undefined ? [] : [{ instance: row.instance, version: row.installed.version }])), mode: record?.instances };
      },
      // the review: the paired instance it would take over, and what its contract changes over the one the hub has
      instance: (ref) => hub.store.table('instances').get(ref),
      manifest: (name) => hub.catalog.manifest(name),
      agents: () => agentNames(hub.store),
      // a paid listing's details: the files of the copy an installed extension package carries
      carriedFile: (system, path) => carriedFile(system, path),
    });
    // scheduled jobs on the job queue's ports: each occurrence fires on one hub of those sharing the data
    const jobsQueue = jobQueue.ports.queue('jobs');
    // firings queued before tags (a 0.9.0 data folder) get theirs (`type:hub.job`, `job:<name>`)
    await jobsQueue.adoptUntagged?.(classifyEnvelope).catch((error: unknown) => { log.warn('jobs.upgrade-failed', {}, error); });
    const jobs = new JobScheduler(log, {
      ports: { queue: jobsQueue, store: jobQueue.ports.work.store, pubsub: jobQueue.ports.work.pubsub }, leases, clock,
      // a job that threw three firings in a row: `hub/job.failed`
      failing: (report) => { bus.publish('job.failed', { ...report }); },
      ran: observeJob(telemetry),
    });
    // the rolling handover: runs handed between hubs, systems this hub runs as processes, and the old hub's drain
    const handover = new Handover({
      boot: hubHost.boot, log, pubsub: store.ports.bus, kv: jobQueue.ports.work.store, execution: hub.execution.handover,
      supervisor: hub.link.supervisor, others: () => hubHost.others(),
    });
    peersChanged.on = (others) => { handover.peers(others); };
    /** Taking work: a hub asked to hold (a stop, or another hub taking over) claims no firings and leases nothing new. */
    const intake = {
      hold: (): void => { jobs.hold(); hub.execution.intake.hold(); hub.workers.intake.hold(); },
      resume: (): void => { jobs.resume(); hub.execution.intake.resume(); hub.workers.intake.resume(); },
      held: (): boolean => jobs.held || hub.execution.intake.held() || hub.workers.intake.held(),
      // a standby hub becomes the active one: it adopts runs from before hosts and runs restart recovery now
      activate: async (): Promise<void> => {
        hubHost.activate();
        jobs.resume();
        hub.workers.intake.resume();
        await hub.execution.intake.activate();
        // systems this hub runs as processes: each as the hub it stood beside releases it, the rest once it has gone
        if (standby) await handover.startSystems();
        log.info('hub.activated', {});
      },
    };
    // updates: finding new versions, checking them, and this hub's end of the update control channel
    const { updatesEnv } = settings;
    // set once the HTTP front exists (it is made after the services)
    const late: { front?: HttpFront } = {};
    const drain = new HubDrain({
      log, clock,
      front: {
        setDraining: (on) => { late.front?.setDraining(on); },
        closeBrowsers: (code, reason) => late.front?.closeBrowsers(code, reason) ?? 0,
        browserCount: () => late.front?.browserCount() ?? 0,
      },
      intake: { hold: () => { intake.hold(); }, resume: () => { intake.resume(); } },
      links: () => hub.link.connections.connected().map((connection) => ({
        system: connection.system, instance: connection.instance,
        close: (code, reason) => { late.front?.closeLink(connection.peer.conn, code, reason); },
      })),
      running: async () => (await allRows(store.table('runs'), { where: { status: 'running', host: hubHost.boot } })).map((run) => ({
        id: run.id, system: run.system, fn: run.fn, startedAt: run.startedAt, agent: run.kind === AGENT_KIND,
      })),
      modelCalls: async () => {
        const execution: object = hub.execution;
        return 'queueView' in execution && execution.queueView instanceof QueueView ? (await execution.queueView.summary()).byType['llm'] ?? 0 : 0;
      },
      jobs: () => jobs.running,
      handover: hub.execution.handover,
      announce: (run, to) => handover.announce(run, to),
      supervised: {
        has: (system, instance) => handover.supervises(system, instance),
        stop: (system, instance) => handover.stopSystem(system, instance),
        release: (system, instance) => handover.release(system, instance),
      },
      cancelRun: (run, by) => hub.execution.runs.cancel(run, by),
    });
    // an organization's update policy (an extension's, while `updates.policy` is on), made once, on first use
    const policyMakers = extensions.loaded.filter((one) => one.extension.updatePolicy !== undefined);
    if (policyMakers.length > 1) log.warn('extension.update-policy.many', { using: policyMakers.at(-1)?.extension.name });
    let madePolicy: UpdatePolicy | undefined;
    const updatePolicy = (): UpdatePolicy | undefined => {
      const maker = policyMakers.at(-1);
      if (maker === undefined || !capabilities.has('updates.policy')) return undefined;
      madePolicy ??= maker.extension.updatePolicy?.(contextOf(maker, hub), { decide: (id, decision) => updates.decide(id, decision) });
      return madePolicy;
    };
    // when a person last did something in an open window (presence), for automatic installs' "when I'm not using it"
    let lastPresence = 0;
    const stopPresence = bus.subscribe('presence', ({ presence }) => { if (presence.focused) lastPresence = Math.max(lastPresence, presence.lastActiveAt); });
    const updates = new UpdateService({
      store, log, clock, data: settings.hubEnv.FNLOOM_DATA, version: HUB_INFO.version, boot: hubHost.boot, intake,
      settings: {
        baseUrl: updatesEnv.FNLOOM_UPDATES_URL, keysFile: updatesEnv.FNLOOM_UPDATES_KEYS, checkEvery: updatesEnv.FNLOOM_UPDATE_CHECK_EVERY, drainSoft: updatesEnv.FNLOOM_UPDATE_DRAIN,
        holdFor: updatesEnv.FNLOOM_UPDATE_HOLD, controlPath: updatesEnv.FNLOOM_CONTROL_PATH, launcher: updatesEnv.FNLOOM_LAUNCHER_CONTROL,
        ...(updatesEnv.FNLOOM_PLATFORM === 'kubernetes' ? { platform: 'kubernetes' as const } : {}),
        // a cluster's control port, with mutual TLS: only when its port and all three certificate files are set
        controlPort: updatesEnv.FNLOOM_CONTROL_PORT > 0 && updatesEnv.FNLOOM_CONTROL_TLS_CERT !== '' && updatesEnv.FNLOOM_CONTROL_TLS_KEY !== '' && updatesEnv.FNLOOM_CONTROL_TLS_CA !== ''
          ? { port: updatesEnv.FNLOOM_CONTROL_PORT, host: updatesEnv.FNLOOM_CONTROL_HOST, tls: { cert: readFileSync(updatesEnv.FNLOOM_CONTROL_TLS_CERT, 'utf8'), key: readFileSync(updatesEnv.FNLOOM_CONTROL_TLS_KEY, 'utf8'), ca: readFileSync(updatesEnv.FNLOOM_CONTROL_TLS_CA, 'utf8') } }
          : undefined,
        probation: updatesEnv.FNLOOM_UPDATE_PROBATION,
      },
      handover: {
        frontDoor: updatesEnv.FNLOOM_PROXY_HEADER, drain, hubActor,
        standby: () => hubHost.standby,
        activate: () => intake.activate(),
      },
      notify: (input) => hub.chat.notifications.notify(input),
      bus,
      checkType: (type, value) => hub.catalog.check(HUB_SYSTEM, type, value),
      cancelRun: (run, by) => hub.execution.runs.cancel(run, by),
      // the queue view, when execution has one (the update panel's model calls)
      queue: async () => {
        const execution: object = hub.execution;
        return 'queueView' in execution && execution.queueView instanceof QueueView ? execution.queueView.summary() : { leased: 0, byType: {} };
      },
      backup: store.backup === undefined ? undefined : (file) => store.backup?.(file) ?? Promise.resolve(false),
      steps: { list: () => updateDataSteps(store, log), run: (steps) => runDataSteps(store, log, steps, { version: HUB_INFO.version, clock }) },
      instances: async () => {
        const kv = store.ports.work.store;
        const boots = [hubHost.boot, ...await hubHost.others()];
        const alive = await Promise.all(boots.map(async (boot) => {
          const text = await kv.get(`hub:alive:${boot}`).catch(() => undefined);
          const parsed = typeof text === 'string' ? HubAlive.safeParse(JSON.parse(text)) : undefined;
          return parsed?.success === true ? [{ boot, version: parsed.data.version }] : boot === hubHost.boot ? [{ boot, version: HUB_INFO.version }] : [];
        }));
        return alive.flat();
      },
      systems: {
        list: async () => (await hub.link.supervisor.list()).map((system) => ({ name: system.name, version: system.version })),
        stop: (name) => hub.link.supervisor.stop(SystemName.parse(name), 'upgrade'),
        update: (name, version) => hub.link.supervisor.upgrade(SystemName.parse(name), version),
      },
      policy: updatePolicy,
      usage: async () => {
        const now = clock();
        // a person's run started in the last 2 minutes and still going, or an answer being written, is someone using it
        const running = await hub.store.table('runs').find({ where: { status: 'running' }, limit: 200 });
        const people = new Set((await hub.store.table('actors').find({ where: { kind: 'user' }, limit: 1000 })).items.map((actor) => actor.id));
        const personRun = running.items.some((run) => people.has(run.caller) && now - run.createdAt < 120_000);
        const execution: object = hub.execution;
        const calls = 'queueView' in execution && execution.queueView instanceof QueueView ? (await execution.queueView.summary()).byType['llm'] ?? 0 : 0;
        return { idle: now - lastPresence >= 600_000 && !personRun && calls === 0, active: now - lastPresence < 120_000 || personRun };
      },
      facts: async () => {
        const facts = await meta?.facts();
        const systems = await hub.store.table('systems').find({ limit: 500 });
        return {
          hub: {
            version: HUB_INFO.version, ...(facts?.schema === undefined ? {} : { epoch: facts.schema.epoch }), steps: (facts?.steps ?? []).map((step) => step.id),
            driver: settings.extensionsEnv.FNLOOM_STORE, node: process.versions.node, platform: process.platform, arch: process.arch, launcher: false,
            deployment: updatesEnv.FNLOOM_PLATFORM === 'kubernetes' ? 'kubernetes' : 'machine',
          },
          systems: await (async () => {
            // what each system called on the hub in the last 30 days, its install, and the folder of one fnloom ships
            const installed = new Map((await hub.link.supervisor.list()).map((one) => [one.name, one]));
            const since = clock() - 30 * 86_400_000;
            const recent = (await hub.store.table('runs').find({ where: { createdAt: { gt: since } }, order: [['createdAt', 'desc']], limit: 5_000 })).items;
            return systems.items.map((system) => {
              const calls = recent.filter((run) => run.caller === system.actor && run.fn.startsWith('hub/')).map((run) => run.fn);
              const bundled = join(HUB_PACKAGE_DIR, '..', '..', 'systems', system.name);
              const one = installed.get(system.name);
              return systemFacts({
                name: system.name, version: system.version, connected: system.status === 'connected', calls,
                ...(one === undefined ? {} : { installed: { source: one.source, dir: one.dir } }),
                ...(existsSync(join(bundled, 'system.json')) ? { bundledDir: bundled } : {}),
              });
            });
          })(),
          extensions: extensions.loaded.map((one) => ({ name: one.extension.name, version: one.extension.version })),
        };
      },
    });
    // whole-hub backups (Settings › Updates › Backups, `fnloom backup`): made in the background while the hub runs
    const backups = new HubBackups({
      paths: backupPathsOf(settings), dir: resolve(updatesEnv.FNLOOM_BACKUP_DIR === '' ? join(settings.hubEnv.FNLOOM_DATA, 'backups') : updatesEnv.FNLOOM_BACKUP_DIR),
      keep: updatesEnv.FNLOOM_HUB_BACKUP_KEEP, version: HUB_INFO.version, hubName: () => identity.name,
      database: store.backup === undefined ? undefined : (file) => store.backup?.(file) ?? Promise.resolve(false),
      clock, log, bus,
    });
    // the chat fns about updates (`hub/update_status`, `hub/update_notes`) read what Settings › Updates reads
    {
      const execution: object = hub.execution;
      if ('hubFns' in execution && execution.hubFns instanceof HubFns) {
        execution.hubFns.register(sdkHub.fns.update_status, async (_args, ctx) => updates.status(ctx.request.run.user.role === 'admin'));
        execution.hubFns.register(sdkHub.fns.update_notes, (args) => Promise.resolve(updates.notes(HUB_READ_ENDPOINTS.update_notes.cfg.body.parse(args))));
      }
    }
    jobs.add({ name: 'update.check', every: updatesEnv.FNLOOM_UPDATE_CHECK_EVERY, run: () => updates.check() });
    // automatic installs (and approved ones waiting for their window), and clean-ups an update left for later
    jobs.add({ name: 'update.auto', every: 60_000, run: () => updates.autoTick() });
    jobs.add({ name: 'update.later', every: 300_000, run: () => updates.runLater() });
    // a standby hub (started beside another) takes no work until it is activated
    if (standby) { intake.hold(); log.info('hub.standby', {}); }
    let stopRelay: (() => void) | undefined;
    jobs.add({
      name: 'content.uploads.sweep', every: settings.httpEnv.FNLOOM_PRESIGN_TTL,
      run: async () => {
        try {
          const removed = await api.content.sweep();
          if (removed > 0) { log.info('content.uploads.swept', { removed }); }
        } catch (error) {
          log.warn('content.uploads.sweep.failed', {}, error);
        }
      },
    });
    // sign-ins that can never be refreshed again, gone in bounded steps
    jobs.add({
      name: 'auth.sessions.sweep', every: AUTH_SWEEP_EVERY,
      run: async () => {
        try {
          const removed = await sweepAuthSessions(store, clock(), settings.authEnv.FNLOOM_REFRESH_TTL);
          if (removed > 0) { log.info('auth.sessions.swept', { removed }); }
        } catch (error) {
          log.warn('auth.sessions.sweep.failed', {}, error);
        }
      },
    });
    const people = new PeopleRules({ store, capabilities });
    /** The licenses extensions' own settings hold (each wins over the one entered in Settings › License). */
    const settingLicenses = (): string[] => extensions.loaded.flatMap((one) => {
      const token = one.extension.license?.token(one.settings);
      return token === undefined || token.trim() === '' ? [] : [token];
    });
    /** 30, 7 and 1 days before the entered license or its updates end, the admins hear it once each (`hub/license.expiring`). */
    const tellLicenseEnding = async (): Promise<void> => {
      try {
        const license = (await extensions.license?.view())?.license;
        if (license === undefined || license.state !== 'good') return;
        for (const ending of licenseEnding(license, clock())) {
          const told = await jobQueue.ports.work.store.setIfNotExists(`events:license:${ending.what}:${String(ending.endsAt)}:${String(ending.days)}`, '1', 45 * 86_400_000);
          if (told) bus.publish('license.expiring', ending);
        }
      } catch (error) {
        log.warn('license.ending.failed', {}, error);
      }
    };
    /** Check the licenses again (with the issuer's list of licenses taken back, when due or `force`d), and follow what changed. */
    const recheck = async (force = false): Promise<void> => {
      await extensions.license?.checkRevocations(force, settingLicenses());
      await tellLicenseEnding();
      const before = capabilities.list().join(',');
      await extensions.refresh?.(clock());
      if (capabilities.list().join(',') === before) return;
      // what this hub may do changed: browsers read it again, and a hub back to one person ends its other sign-ins
      bus.publish('capabilities.changed', {});
      const ended = await people.endKeptSessions(bus);
      if (ended > 0) log.warn('people.sessions.ended', { ended, reason: 'one person' });
    };
    if (extensions.refresh !== undefined) {
      jobs.add({ name: 'license.check', every: LICENSE_CHECK, run: () => recheck() });
    }
    extensions.license?.attach({
      running: () => extensions.loaded.map((one) => ({ name: one.extension.name, version: one.extension.version })),
      fromSettings: () => settingLicenses().length > 0,
      canRestart: () => updates.canRestart(),
    });
    // context sources: every minute, the due ones sync (or their browser is told), once across hubs
    jobs.add({
      name: 'context.sources.sync', every: SOURCES_TICK,
      run: async () => {
        try {
          const due = await hub.resources.sources.tick();
          if (due > 0) log.info('context.sources.due', { due });
        } catch (error) {
          log.warn('context.sources.tick.failed', {}, error);
        }
      },
    });
    for (const kind of added.sourceKinds) hub.resources.sources.kinds.add(kind);
    // the systems extension packages carry (the paid source systems), added like bundled ones
    for (const one of extensions.loaded) extensionSystems.add(one.extension.systems ?? []);
    for (const job of added.jobs) jobs.add(job);
    // hub events: retention, once across the hubs on the data
    for (const job of hub.events.jobs()) jobs.add(job);
    // model call bodies past their keep time, and what deleted chats left, once across the hubs on the data
    jobs.add(retentionJob({ store, clock, log, keepDays: () => settings.executionEnv.FNLOOM_MODEL_CALLS_KEEP }));

    const { FNLOOM_ADMIN_EMAIL: email, FNLOOM_ADMIN_PASSWORD: password } = settings.authEnv;
    // the admin `fnloom start` makes is on this machine, so they get its time zone
    if (email !== undefined && password !== undefined && await api.auth.bootstrap({ email, password, timeZone: hubPlace.timeZone })) {
      log.info('auth.admin.bootstrapped', { email });
    }
    await announceSetup(api.auth, { file: join(settings.hubEnv.FNLOOM_DATA, SETUP_FILE), hubUrl: settings.hubEnv.FNLOOM_URL, log });
    // a one-person hub that has other people keeps them (only the owner signs in); the admin's banner says so too
    if (await people.keepOwnerOn()) log.warn('people.owner.turned-on', { note: 'The hub is for one person, and its owner was turned off: they are turned back on.' });
    const kept = await people.notice();
    if (kept !== undefined) log.warn('people.one-person', { note: kept.text });
    const endedAtStart = await people.endKeptSessions(bus);
    if (endedAtStart > 0) log.info('people.sessions.ended', { ended: endedAtStart, reason: 'one person' });

    const lc = updown<ComponentName>({
      signals: options.signals === true ? SIGNALS : false, exit: options.signals === true, timeout: settings.httpEnv.FNLOOM_SHUTDOWN_TIMEOUT,
      onError: (error, phase, component) => { log.error('lifecycle.failed', { phase, component }, error); },
    });
    // dev sign-in links (`api/dev-sign-in.ts`): only when asked for, and never on a hub that looks like a real install
    const devLinks = devSignInSwitch({
      asked: settings.authEnv.FNLOOM_DEV_LOGIN_LINKS === true, runsOn: settings.hubEnv.FNLOOM_RUNS_ON, nodeEnv: settings.authEnv.NODE_ENV, released: HUB_INFO.released,
    });
    if (devLinks.on) log.warn('auth.dev-sign-in.on', { note: 'Dev sign-in links are on (FNLOOM_DEV_LOGIN_LINKS): a link from npm run dev:link signs a person in without their password. Development only.' });
    else if (devLinks.refused !== undefined) log.error('auth.dev-sign-in.refused', { note: `FNLOOM_DEV_LOGIN_LINKS is set, but dev sign-in links stay OFF: ${devLinks.refused}. They are for development hubs only.` });
    const devSignIn = devLinks.on ? [new DevSignInRoute({ data: settings.hubEnv.FNLOOM_DATA, store, auth: api.auth, clock, log })] : [];
    // https on the port follows the admin's switch, read before the first connection
    await api.https.load();
    const front = new HttpFront({
      web, link, mcp: { fetch: (request) => hub.mcp.endpoints.handle(request) }, heartbeat: settings.httpEnv.FNLOOM_WS_HEARTBEAT,
      health: {
        live: () => lc.isLive(), ready: () => lc.isReady(),
        // what an update checks before it sends people to this hub (`/readyz?handover=1`)
        gate: async () => {
          const items: Array<{ id: string; ok: boolean; detail?: string }> = [{ id: 'started', ok: lc.isReady() }];
          const schema = await meta?.facts().catch(() => undefined);
          items.push({ id: 'data', ok: meta === undefined || schema !== undefined, ...(schema?.schema === undefined ? {} : { detail: `epoch ${String(schema.schema.epoch)}` }) });
          const read = await store.table('sessions').find({ limit: 3 }).then(() => true, () => false);
          items.push({ id: 'reads', ok: read });
          // the web app it was told to serve is there (a hub run from source without a build serves none, as before)
          const web = existsSync(join(webDist(settings), 'index.html'));
          items.push({ id: 'web', ok: web || settings.httpEnv.FNLOOM_WEB_DIST === '', ...(web ? {} : { detail: 'no web app build' }) });
          return { ready: items.every((item) => item.ok), items };
        },
      },
      proxyHeader: updatesEnv.FNLOOM_PROXY_HEADER, proxyKey: updatesEnv.FNLOOM_PROXY_KEY,
      tokenMargin: settings.httpEnv.FNLOOM_WS_TOKEN_MARGIN, clock, log,
      maxMessage: { browser: settings.httpEnv.FNLOOM_WS_MAX_MESSAGE, link: settings.linkEnv.FNLOOM_MAX_FRAME }, linkGate: hub.link.gate,
      // remote workers' sockets, and the pools' depth for an autoscaler
      upgrades: hub.workers.upgrades,
      files: [
        hub.workers.route,
        new ConnectCallbackRoute(() => hub.connections), new WebhookRoute(() => hub.events.webhooks), ...api.signIns.routes(), ...devSignIn, new ClientBuildRoute({ content: api.content, lifecycle: () => hub.link.lifecycle }),
        new AuthorityRoute(() => api.https.authority(), api.https.host), new SandboxPageRoute(), new ExtensionBundleRoute(extensions.loaded), ...added.routes,
        new WebAppRoute(webDist(settings), api.identity, settings.hubEnv.FNLOOM_URL, updatesEnv.FNLOOM_WEB_PREVIOUS),
      ],
      observe: observeHttp(telemetry),
      tls: api.https,
      tokenExpiry: (token) => accessTokenExpiry(token, keys.jwtSecret),
      // which hub this is, for the web app; a window too old for this hub reloads instead of half-working
      ui: hubUiInfo(HUB_INFO.version, webDist(settings)),
    });
    late.front = front;
    telemetry.registry.collect(() => { telemetry.metrics.browsersConnected.set({}, front.browserCount()); });
    const onError = (error: unknown, phase: string, plugin: string): void => { log.warn('plugin.teardown.failed', { phase, plugin }, error); };
    const webHost = createPluginHost(web, { onError });
    const linkHost = createPluginHost(link, { onError });
    // behind the launcher's front door the hub listens on its own port; FNLOOM_PORT stays the public one
    let port = options.port ?? updatesEnv.FNLOOM_LISTEN_PORT ?? settings.hubEnv.FNLOOM_PORT;
    let certCheck: NodeJS.Timeout | undefined;
    let firstCheck: NodeJS.Timeout | undefined;
    let licenseCheck: NodeJS.Timeout | undefined;
    const work = moduleHooks(built, 'work');
    const links = moduleHooks(built, 'links');
    const installed = moduleHooks(built, 'installed');

    const components: readonly Component<ComponentName>[] = [
      { name: COMPONENTS.log, post: async () => { restoreConsole(); if (options.log === undefined) { await log.close(); } } },
      {
        name: COMPONENTS.store, deps: [COMPONENTS.log],
        post: async () => {
          stopRelay?.();
          stopPeers();
          stopPresence();
          await hubHost.stop();
          for (const stop of stopAudit) stop();
          stopInstruments();
          stopTraces();
          contentFiles.close();
          await jobQueue.close?.();
          await store.close();
        },
      },
      {
        name: COMPONENTS.plugins, deps: [COMPONENTS.store],
        up: async () => {
          const views = (): ReturnType<typeof extensionViews> => extensionViews(extensions.loaded, capabilities);
          for (const plugin of webPlugins(hub, { secret: keys.jwtSecret, sockets: { close: (conn) => { web.ws.close(conn); }, end: (conn, code, reason) => { front.closeBrowser(conn, code, reason); } }, extensions: views, keySignIns: new KeySignIns(added.keySignIns, has), updates: () => updates, backups: () => backups, ...(extensions.license === undefined ? {} : { hubLicense: { license: extensions.license, recheck, updates } }), marketplace: () => marketplaceInstaller })) { await webHost.install(plugin); }
          // extensions' web API slices, merged into the same spec (and its docs)
          for (const plugin of added.apiSlices) { await webHost.install(plugin); }
          for (const plugin of built.flatMap((m) => m.linkPlugins ?? [])) { await linkHost.install(plugin); }
        },
        post: async () => {
          await linkHost.shutdown();
          await webHost.shutdown();
        },
      },
      { name: COMPONENTS.work, deps: [COMPONENTS.plugins], ...work },
      {
        name: COMPONENTS.http, deps: [COMPONENTS.work],
        up: async () => {
          port = await front.listen(port, settings.hubEnv.FNLOOM_HOST);
          if (options.preHost !== true) await hubHost.start(port);
          stopRelay = relay.start();
          handover.start();
          jobs.start();
          await updates.start();
          // the first check a little after the start, then the job's schedule
          firstCheck = setTimeout(() => { void updates.check(); }, 120_000);
          firstCheck.unref();
          // the licenses (and the list of licenses taken back, when due) a little after the start, then the job's schedule
          licenseCheck = setTimeout(() => { void recheck().catch((error: unknown) => { log.warn('license.check.failed', {}, error); }); }, 30_000);
          licenseCheck.unref();
          for (const exporter of added.exporters) { await exporter.start(telemetry); }
          api.https.listening(port);
          // a new Wi-Fi or Tailscale address needs a certificate that names it
          certCheck = setInterval(() => { front.refreshTls(); }, TLS_RECHECK);
          certCheck.unref();
          log.info('hub.listening', { port, host: settings.hubEnv.FNLOOM_HOST, version: HUB_INFO.version, https: api.https.enabled() ? api.https.source : 'off' });
        },
        pre: async () => {
          // jobs that finish on hold get most of the shutdown time to finish; the rest go back to the queue
          await jobs.stop(Math.floor(settings.httpEnv.FNLOOM_SHUTDOWN_TIMEOUT * 2 / 3));
          for (const exporter of added.exporters) {
            try { await exporter.stop?.(); } catch (error) { log.warn('telemetry.exporter.stop.failed', { exporter: exporter.name }, error); }
          }
          clearInterval(certCheck);
          clearTimeout(firstCheck);
          clearTimeout(licenseCheck);
          await updates.stop();
          drain.stop();
          handover.stop();
          front.stopAccepting();
        },
        post: () => front.close(),
      },
      {
        name: COMPONENTS.links, deps: [COMPONENTS.http], up: links.up, post: links.post,
        pre: async () => {
          await hub.link.connections.stopAll('shutdown', settings.linkEnv.FNLOOM_STOP_TIMEOUT);
          await links.pre();
        },
      },
      {
        name: COMPONENTS.installed, deps: [COMPONENTS.links], post: installed.post,
        // a standby hub starts none of the systems it runs as processes: the hub it stands beside runs them (`activate`)
        up: async () => { if (!standby) await hub.link.supervisor.startAll(); await installed.up(); },
        // stopping starts by taking no new work: no job firings, no leases on runs or model calls
        pre: async () => { intake.hold(); await installed.pre(); await hub.link.supervisor.stopAll('shutdown'); },
      },
    ];
    for (const component of components) { lc.register(component); }
    lifecycleOwns = true;
    // say this hub is running before its work starts, so another hub never takes its runs as a gone hub's
    if (options.preHost !== true) await hubHost.start();
    // a parent's holds sent while the hub started apply before any work starts
    options.onIntake?.(intake);
    try {
      await lc.up();
    } catch (error) {
      await lc.down();
      throw error;
    }
    const running: RunningHub = {
      services: hub,
      extensions: { loaded: extensions.loaded, jobs, marketplace, modelHooks, modelDefaults },
      boot: hubHost.boot,
      intake,
      get port() { return port; },
      get url() { return `http://127.0.0.1:${port}`; },
      stop: async () => {
        log.info('hub.stopping', {});
        await lc.down();
      },
    };
    return running;
  } catch (error) {
    if (!lifecycleOwns) {
      await store.close().catch(() => undefined);
      restoreConsole();
      if (options.log === undefined) { await log.close().catch(() => undefined); }
    }
    throw error;
  }
}

