/**
 * `LinkHost`: runs a system against a hub over the WebSocket link.
 *
 * On every connection the system says hello (name, its instance, this process start, its public key and its manifest
 * hash). A name the hub has never seen starts pairing: the system logs the code and link and waits for the hub's
 * `paired` call, then says hello again. A known name signs the hub's challenge. Once welcomed, it sends its manifest
 * if the hub's copy is stale (uploading its client renderers first), takes its config, and runs its lifecycle events:
 * `installed` on the first start, `upgraded` on a new version, `started` on every connect with a valid config. Until
 * a valid config is set it waits as `needs-config`.
 *
 * A dropped link reconnects with backoff; runs keep going, and their outcomes wait in the journal for the hub to ask
 * again. Stopping runs `stopping`, lets runs finish within the deadline, cancels the rest, and closes the link.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { ApiError } from '@ayepi/core';
import { updown, type UpDown } from '@ayepi/updown';
import type { Logger } from '@ayepi/log';
import {
  LINK_PROTOCOL, LINK_PROTOCOLS, LinkLimits, MACHINE_NAME_MAX, QUERY_FEATURE, SYSTEM_EVENT_TYPES, qualify, splitName,
  type ImportReport, type InstanceName, type LogLine, type PairingId, type ProviderModelDecl, type QualifiedName, type StopReason, type TypeDecl, type Welcome,
  type FleetInstance, type FnExamplesPage, type FnExamplesQuery, type FnSearchPage, type FnSearchQuery, FnExamplesPatch, HostRefusal, InstanceConnect, PairingGrantRequest, type PairingGrant,
} from '@fnloom/core';
import type { z } from 'zod';
import type { Log, SystemPlace } from '../ctx.ts';
import { fleets, fnSearch } from './asks.ts';
import { wireType } from '../gin.ts';
import { checkExamples, contractHash } from '../manifest.ts';
import type { FnDef, FnTypes } from '../fn.ts';
import type { FnImpl } from '../impl.ts';
import { withRefText, type AnyFnRef, type FnRef, type ProviderRef } from '../refs.ts';
import { configTypeOf, type ConfigOf, type ContractShape, type SystemContract, type SystemImpl } from '../system.ts';
import { isPlainOffMachine } from './address.ts';
import { readClientBundle, uploadClientBundle, type ClientBundle } from './assets.ts';
import { HubContent, LocalContent } from './content.ts';
import { placeFolders, SYSTEM_ENV, sdkEnv, type SdkEnv } from './env.ts';
import { NodeFiles } from './files.ts';
import type { KeyStore, RunningStatus, RunningSystem, ServeOptions, SystemHost } from './index.ts';
import { FileJournal, type OutcomeJournal } from './journal.ts';
import { FileKeyStore } from './keys.ts';
import { hubClient, linkUrl, WsLinkTransport, type HubAccess, type HubLink, type LinkSocket, type LinkTransport } from './link.ts';
import { OfflineLines, ScopedLog, systemLogger } from './log.ts';
import { STATUS_LOG } from './supervise.ts';
import { ManifestState } from './manifest-state.ts';
import { McpFace } from './mcp.ts';
import { pairingDisplayFor, type PairingDisplay, type PairingShown } from './pairing.ts';
import { NodeProcess, type ProcessControl } from './process.ts';
import type { RunEnvironment } from './run.ts';
import { SystemEvents } from './events.ts';
import { manifestForHub, patchForHub, previewForHub } from './hub-compat.ts';
import { RunRegistry } from './runs.ts';
import { ConfigStore, SystemRuntime } from './runtime.ts';
import { implTable, runtimeFnImpl, SystemTable, type ImplTable, type RuntimeLifecycle, type SystemPatch } from './table.ts';
import type { StoreDb } from '../store.ts';
import { hubAiOf, type HarnessAi } from './llm.ts';
import { ContextFolderError, formatContextProblem, readContextFolder, watchContextFolder } from './context-files.ts';
import { Deferred, messageOf, withTimeout } from './wire.ts';
import { StoreKeeper } from './store/keeper.ts';
import { StoreMover } from './store/move.ts';
import { StartGate } from './start-gate.ts';
import { SDK_VERSION } from '../sdk-version.ts';
import type { StoreConnection } from './store/engines.ts';

/** The system stopped; nothing more goes to the hub. */
export class SystemStopped extends Error {
  override readonly name = 'SystemStopped';
}

/** The hello's `machine`: this machine's host name, cut to what the hub keeps; none when it can't be read. */
export function machineName(read: () => string = hostname): { machine?: string } {
  try {
    const name = read().trim().slice(0, MACHINE_NAME_MAX);
    return name === '' ? {} : { machine: name };
  } catch {
    return {};
  }
}

/** How long after a pairing request runs out the system asks for a new one (so the hub has marked it expired). */
const PAIRING_RENEW_AFTER = 1_000;

/** The seams `LinkHost` runs on. Every one has a real default; tests replace them. */
export interface LinkHostDeps {
  /** Opens the socket to the hub. Default: a real WebSocket with backoff and heartbeat. */
  readonly transport?: LinkTransport;
  /** The key store for a state folder. Default: `key.json` in it. */
  readonly keys?: (state: string) => KeyStore;
  /** The outcome journal for a state folder. Default: `journal.jsonl` in it. */
  readonly journal?: (state: string, size: number) => OutcomeJournal;
  readonly process?: ProcessControl;
  readonly now?: () => number;
  /** Stop on SIGINT / SIGTERM / SIGBREAK. Default true. */
  readonly signals?: boolean;
  /** The SDK tunables. Default: `sdkEnv`, read from the environment. */
  readonly env?: SdkEnv;
  /** The process logger. Default: console, plus the hub while connected. */
  readonly logger?: (sink: (line: LogLine) => void) => Logger;
  /** Shows a pending pairing. Default: a QR code on a terminal (`FNLOOM_PAIRING_QR`), else a log line. */
  readonly pairing?: PairingDisplay;
  /** Makes the instance's data and cache folders before the system starts. Default: `mkdir -p` each. */
  readonly folders?: (dirs: readonly string[]) => Promise<void>;
  /** Refuse a contract with a static fn that has no example (`checkExamples`). Default true; a test hub's fixtures may skip it. */
  readonly requireExamples?: boolean;
  /**
   * Opens the store with the system (the `system` placement): a test's store in memory (`openMemoryStore`) or in a
   * folder of its own (`localStoreConnect(dir)`). Default: SQLite in `<data>/store/store.db`. A store on the hub or in
   * an external database always opens on the real engines, so a move between placements works the same in a test.
   */
  readonly storeConnect?: () => Promise<StoreConnection>;
}

/** A link host and the process log it serves with. */
export interface LoggedHost {
  readonly host: LinkHost;
  /** The system's process log, with `system` on every line. */
  readonly log: Log;
}

/**
 * A `LinkHost` and the process log it will use, made before `serve` so the parts a system builds ahead of it (HTTP
 * clients, watchers) log through the same `@ayepi/log` logger: structured, sanitized lines on the console at once,
 * and to the hub while connected. Pass `host` to `serve`.
 */
export function loggedHost(name: string, deps: Omit<LinkHostDeps, 'logger'> = {}, output: 'stdout' | 'stderr' = 'stdout'): LoggedHost {
  const env = deps.env ?? sdkEnv.parse();
  let toHub: (line: LogLine) => void;
  // lines logged before `serve` has a host wait here, then go to it, which keeps them until the hub is reached
  const early = new OfflineLines(env.FNLOOM_LOG_OFFLINE, deps.now);
  toHub = (line) => { early.keep(line); };
  const logger = systemLogger({ level: env.FNLOOM_LOG_LEVEL, json: env.FNLOOM_LOG_JSON, sink: (line) => { toHub(line); }, console: output, mark: env.FNLOOM_LOG_MARK });
  const host = new LinkHost({
    ...deps, env,
    logger: (sink) => {
      toHub = sink;
      for (const line of early.take()) { sink(line); }
      return logger;
    },
  });
  return { host, log: new ScopedLog(logger, { system: name }) };
}

/** Runs systems over the WebSocket link. */
export class LinkHost implements SystemHost {
  readonly #deps: LinkHostDeps;

  constructor(deps: LinkHostDeps = {}) {
    this.#deps = deps;
  }

  async start<N extends string, C extends ContractShape, Db extends StoreDb = StoreDb>(contract: SystemContract<N, C>, impl: SystemImpl<C, Db>, options: ServeOptions): Promise<RunningSystem<N>> {
    if (this.#deps.requireExamples ?? true) { checkExamples(contract); }
    const system = new LinkedSystem<N, C>(contract, implTable(impl), options, this.#deps);
    await system.start();
    return system;
  }
}

/** The version in the `package.json` of the current folder, if there is one. */
async function packageVersion(): Promise<string | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(process.cwd(), 'package.json'), 'utf8'));
    return typeof parsed === 'object' && parsed !== null && 'version' in parsed && typeof parsed.version === 'string' ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

/** Make folders (and their parents) that don't exist yet. */
async function makeFolders(dirs: readonly string[]): Promise<void> {
  await Promise.all(dirs.map((dir) => mkdir(dir, { recursive: true })));
}

/** One system, connected (or connecting) to the hub. */
class LinkedSystem<N extends string, C extends ContractShape> implements RunningSystem<N> {
  readonly name: N;
  readonly #contract: SystemContract<N, C>;
  readonly #options: ServeOptions;
  /** The hub's link URL, read off `options.hub` (which may be the hub's http(s) address). */
  readonly #link: string;
  /** Whether the plain-link warning for the auto-pair secret was logged (once per process). */
  #warnedPlain = false;
  readonly #deps: LinkHostDeps;
  readonly #env: SdkEnv;
  readonly #logger: Logger;
  readonly #log: ScopedLog;
  /** Log lines waiting for the hub to be reached. */
  readonly #offline: OfflineLines;
  /** This process start, so the hub tells a restart from a reconnect. */
  readonly #boot = randomUUID();
  /** The instance this is: asked for from `FNLOOM_INSTANCE`, then the name the hub's welcome gives it. */
  #instance: InstanceName;
  #pairingDisplay: PairingDisplay | undefined;
  readonly #stop = new AbortController();
  readonly #statusListeners = new Set<(status: RunningStatus) => void>();
  readonly #table: SystemTable;
  readonly #config: ConfigStore<ConfigOf<C>>;
  readonly #keys: KeyStore;
  readonly #journal: OutcomeJournal;
  readonly #process: ProcessControl;
  readonly #content: LocalContent;
  readonly #lifecycle: RuntimeLifecycle;
  #status: RunningStatus = 'connecting';
  #version = '0.0.0';
  #pairingToken: string | undefined;
  #manifest: ManifestState | undefined;
  #runs: RunRegistry | undefined;
  #runtime: SystemRuntime<C> | undefined;
  #socket: LinkSocket | undefined;
  #hub: HubLink | undefined;
  #bundle: ClientBundle | undefined;
  /** Limits from the SDK tunables until the hub's welcome sets its own. */
  #limits: LinkLimits;
  /** Resolves with the hub once the current connection is welcomed; replaced on every disconnect. */
  #welcomed = new Deferred<HubLink>();
  /** The system's hub events (`ctx.emit`, `on` handlers), made at start. */
  #events: SystemEvents | undefined;
  /** The features the hub named in its last welcome (none before one): what is sent to it fits them (`hub-compat.ts`). */
  #hubFeatures: readonly string[] = [];
  #ready = new Deferred<void>();
  #connection = 0;
  #pendingStart: Welcome['start'] | undefined;
  #stopping: Promise<void> | undefined;
  #lifecycleRunner: UpDown | undefined;
  #unreachable: ReturnType<typeof setTimeout> | undefined;
  /** Says hello again when the pending pairing request runs out. */
  #pairingRenewal: ReturnType<typeof setTimeout> | undefined;
  #mcp: McpFace | undefined;
  /** Stops watching the context folder, when it is watched. */
  #unwatchContext: (() => void) | undefined;
  /** How people connect to this instance, as last said; sent again on every welcome. */
  #instanceConnect: InstanceConnect | undefined;
  /** The system's store, for a contract that declares one: opened and migrated on each welcome before anything runs. */
  #store: StoreKeeper | undefined;
  /** For a system with a `started` lifecycle: holds the hub's calls from each handshake until it has finished. */
  readonly #startGate: StartGate | undefined;
  /** The start the gate waits on now (`StartGate.arm`). */
  #startToken = 0;

  constructor(contract: SystemContract<N, C>, table: ImplTable, options: ServeOptions, deps: LinkHostDeps) {
    this.name = contract.name;
    this.#contract = contract;
    this.#options = options;
    this.#link = linkUrl(options.hub);
    this.#deps = deps;
    this.#env = deps.env ?? sdkEnv.parse();
    this.#limits = LinkLimits.parse({ maxFrame: this.#env.FNLOOM_LINK_MAX_FRAME, maxChunk: this.#env.FNLOOM_LINK_MAX_CHUNK, heartbeat: this.#env.FNLOOM_LINK_HEARTBEAT });
    this.#pairingToken = options.pairingToken;
    this.#instance = this.#env[SYSTEM_ENV.instance];
    this.#offline = new OfflineLines(this.#env.FNLOOM_LOG_OFFLINE, deps.now);
    const sink = (line: LogLine): void => {
      const hub = this.#now();
      if (hub === undefined) { this.#offline.keep(line); } else { this.#sendLine(hub, line); }
    };
    this.#logger = deps.logger?.(sink) ?? systemLogger({
      level: this.#env.FNLOOM_LOG_LEVEL,
      json: this.#env.FNLOOM_LOG_JSON,
      sink,
      console: options.mcp !== undefined && 'stdio' in options.mcp ? 'stderr' : 'stdout',
      mark: this.#env.FNLOOM_LOG_MARK,
    });
    this.#log = new ScopedLog(this.#logger, { system: contract.name });
    this.#table = new SystemTable(contract, table);
    this.#lifecycle = table.lifecycle ?? {};
    // calls that run the system's code wait for `started` to finish: only a system that has one
    this.#startGate = this.#lifecycle.started === undefined ? undefined : new StartGate({ system: contract.name, hold: this.#env.FNLOOM_STORE_HOLD });
    this.#config =new ConfigStore(configTypeOf(contract.defs), this.#env.FNLOOM_CONFIG_VERSIONS);
    this.#keys = deps.keys?.(options.state) ?? new FileKeyStore(options.state);
    this.#journal = deps.journal?.(options.state, this.#env.FNLOOM_JOURNAL_SIZE) ?? new FileJournal(options.state, this.#env.FNLOOM_JOURNAL_SIZE);
    this.#process = deps.process ?? new NodeProcess({ supervised: this.#env.FNLOOM_SUPERVISED, restartCode: this.#env.FNLOOM_RESTART_CODE });
    this.#content = new LocalContent(this.#env.FNLOOM_CONTENT_CACHE);
    if (contract.defs.store !== undefined && options.store === undefined) {
      throw new Error(`${contract.name} declares a store, so serve needs its migrations: serve(contract, impl, { ..., store: { migrations } }).`);
    }
    if (contract.defs.store === undefined && options.store !== undefined) {
      throw new Error(`${contract.name} was given store migrations but its contract declares no store: add store({ description }) to it with .with({ store }).`);
    }
  }

  get status(): RunningStatus { return this.#status; }

  onStatus(listener: (status: RunningStatus) => void): () => void {
    this.#statusListeners.add(listener);
    return () => { this.#statusListeners.delete(listener); };
  }

  ready(): Promise<void> {
    return this.#ready.promise;
  }

  /** Connect, and keep connecting. Resolves once the first connection attempt has started. */
  async start(): Promise<void> {
    this.#version = this.#options.version ?? await packageVersion() ?? '0.0.0';
    await this.#loadContext();
    const events = SYSTEM_EVENT_TYPES.filter((type) => this.#table.impl.events?.[type] !== undefined);
    if (this.#options.client !== undefined) { this.#bundle = await readClientBundle(this.#options.client); }
    const place = await this.#place();
    this.#manifest = new ManifestState(this.#table, {
      version: this.#version,
      events,
      recordChanges: this.#table.impl.onRecordChanged !== undefined,
      resources: this.#table.impl.resources !== undefined,
      ...(this.#bundle === undefined ? {} : { client: this.#bundle.assets }),
    }, () => place.instance);
    const hubAccess = this.#access;
    const content = new HubContent(hubAccess);
    const decl = this.#contract.defs.store;
    if (decl !== undefined) {
      this.#store = new StoreKeeper({
        system: this.name, decl, migrations: this.#options.store?.migrations ?? [], dataDir: place.dataDir, hub: hubAccess, log: this.#log,
        now: this.#deps.now ?? Date.now, signal: this.#stop.signal, hold: this.#env.FNLOOM_STORE_HOLD, drivers: this.#env[SYSTEM_ENV.storeDrivers],
        ...(this.#deps.storeConnect === undefined ? {} : { connectLocal: this.#deps.storeConnect }),
      });
    }
    const store = this.#store;
    const mover = store === undefined || decl === undefined ? undefined : new StoreMover({
      decl, keeper: store, dataDir: place.dataDir, hub: hubAccess, log: this.#log, now: this.#deps.now ?? Date.now, signal: this.#stop.signal,
      drivers: this.#env[SYSTEM_ENV.storeDrivers],
    });
    this.#events = new SystemEvents({
      system: this.name, declared: this.#contract.defs.events, listens: this.#contract.defs.listens, hub: hubAccess, log: this.#log,
      handlers: this.#table.impl.on ?? {},
      consumers: this.#table.impl.consumers ?? {},
    });
    const runEnv: RunEnvironment = {
      system: this.name,
      hub: hubAccess,
      content,
      files: this.#options.files ?? NodeFiles.at(process.cwd()),
      fetch: this.#options.fetch ?? globalThis.fetch,
      log: this.#log,
      place,
      stateRetries: this.#env.FNLOOM_STATE_RETRIES,
      now: this.#deps.now ?? Date.now,
      config: (version) => this.#config.at(version),
      currentConfig: () => this.#config.current?.version,
      store: () => store?.store,
      events: this.#events,
    };
    this.#runs = new RunRegistry(this.#table, this.#journal, runEnv);
    this.#runtime = new SystemRuntime<C>({
      table: this.#table,
      runs: this.#runs,
      env: runEnv,
      config: this.#config,
      content: this.#content,
      signal: this.#stop.signal,
      inlineText: this.#env.FNLOOM_INLINE_TEXT,
      forHub: (answer) => previewForHub(answer, this.#hubFeatures),
      ...(store === undefined ? {} : { storeReady: (signal?: AbortSignal) => store.whenReady(signal), storeCheckpoint: () => store.checkpoint() }),
      ...(mover === undefined ? {} : { storeMover: mover }),
      ...(this.#startGate === undefined ? {} : { startGate: this.#startGate }),
      host: {
        paired: () => { void this.#handshake(this.#connection); },
        restart: (reason) => { void this.restart(reason); },
        stop: (reason, timeout) => this.#stopFromHub(reason, timeout),
        configured: (previous) => this.#configured(previous),
        instanceConnect: (connect) => this.instanceConnect(connect),
      },
    });
    const transport = this.#deps.transport ?? new WsLinkTransport({
      heartbeat: this.#env.FNLOOM_LINK_HEARTBEAT,
      heartbeatTimeout: this.#env.FNLOOM_LINK_HEARTBEAT_TIMEOUT,
      backoff: this.#env.FNLOOM_LINK_BACKOFF,
      backoffMax: this.#env.FNLOOM_LINK_BACKOFF_MAX,
    });
    const socket = transport.open(this.#link);
    this.#socket = socket;
    const hub = hubClient(this.#link, socket, this.#runtime.server());
    // the start gate counts the calls to the hub in flight, so what the hub asks on the way to answering one isn't held
    this.#hub = this.#startGate === undefined ? hub : this.#startGate.track(hub);
    socket.onState((state) => { this.#onSocket(state); });
    this.#lifecycleRunner = updown({
      signals: this.#deps.signals === false ? false : ['SIGINT', 'SIGTERM', 'SIGBREAK'],
      exit: this.#deps.signals !== false,
      onError: (error, phase, component) => { this.#log.error('system.lifecycle-failed', { phase, component }, error); },
    }).register({ name: 'link', up: () => { socket.connect(); }, pre: () => this.stop() });
    await this.#lifecycleRunner.up();
    this.#watchReachable(socket.state);
    if (this.#options.mcp !== undefined) {
      this.#mcp = new McpFace(this.#table, runEnv, this.#version, { timeout: this.#env.FNLOOM_MCP_TIMEOUT, maxBody: this.#env.FNLOOM_MCP_MAX_BODY }, this.#runtime);
      await this.#mcp.serve(this.#options.mcp);
    }
  }

  add<const K extends string, T extends FnTypes & { kind: 'native' }>(name: K, def: FnDef<T>, impl: FnImpl<T>): Promise<FnRef<QualifiedName<N, K>, T['args'], T['result'], T['handlers']>>;
  add<const K extends string, T extends FnTypes>(name: K, def: FnDef<T>): Promise<FnRef<QualifiedName<N, K>, T['args'], T['result'], T['handlers']>>;
  async add<const K extends string, T extends FnTypes>(name: K, def: FnDef<T>, impl?: FnImpl<T>): Promise<FnRef<QualifiedName<N, K>, T['args'], T['result'], T['handlers']>> {
    if (def.kind === 'native' && impl === undefined) { throw new Error(`fn ${name} is native, so it needs an implementation.`); }
    this.#table.add(name, def, impl === undefined ? undefined : runtimeFnImpl(impl));
    const hub = this.#now();
    // while offline the fn rides in the next manifest (its hash includes it)
    if (hub !== undefined) {
      try {
        this.#checkReport(await hub.call('patch', await this.#manifestState().upsert(name, def)), qualify(this.name, name));
      } catch (error) {
        this.#table.remove(name);
        throw error;
      }
    }
    return withRefText({ ref: 'fn' as const, name: qualify(this.name, name), args: def.args, returns: def.returns, handlers: def.handlers });
  }

  async remove(fn: AnyFnRef): Promise<void> {
    const { system, local } = splitName(fn.name);
    if (system !== this.name) { throw new Error(`${fn.name} is not a fn of ${this.name}.`); }
    if (!this.#table.remove(local)) {
      // a contract fn: hidden from the manifest and no longer run
      const report = await this.patch({ remove: { fns: [local] } });
      this.#checkReport(report, fn.name);
      return;
    }
    const hub = this.#now();
    if (hub !== undefined) { this.#checkReport(await hub.call('patch', await this.#manifestState().remove(local)), fn.name); }
  }

  async patch(change: SystemPatch): Promise<ImportReport> {
    this.#table.patch(change);
    const hub = this.#now();
    // while offline the change rides in the next manifest (its hash includes it); roots are asked for at welcome
    if (hub === undefined) { return { added: [], updated: [], removed: [], refused: [] }; }
    return hub.call('patch', patchForHub(await this.#manifestState().patch(change), this.#hubFeatures));
  }

  async models(provider: ProviderRef<QualifiedName<N>>, models: readonly ProviderModelDecl[]): Promise<ImportReport> {
    const { system, local } = splitName(provider.name);
    if (system !== this.name || local !== this.#table.runtimeProvider) { throw new Error(`${provider.name} is not ${this.name}'s runtime provider (provider({ description, models: 'runtime' })).`); }
    this.#table.setRuntimeModels(models);
    const hub = this.#now();
    // while offline the models ride in the next manifest (its hash includes them)
    if (hub === undefined) { return { added: [], updated: [], removed: [], refused: [] }; }
    return hub.call('patch', await this.#manifestState().providers());
  }

  async grantPairing(request: PairingGrantRequest): Promise<PairingGrant> {
    const hub = await this.#access.ready(this.#stop.signal);
    return hub.call('grantPairing', PairingGrantRequest.parse(request), { signal: this.#stop.signal });
  }

  async reportRefusal(refusal: HostRefusal): Promise<void> {
    const hub = await this.#access.ready(this.#stop.signal);
    await hub.call('reportRefusal', HostRefusal.parse(refusal), { signal: this.#stop.signal });
  }

  async examples(fn: string, change: { upsert?: FnExamplesPatch['upsert']; remove?: readonly string[] }): Promise<{ added: number; removed: number }> {
    if (this.#table.fnDef(fn) === undefined) { throw new Error(`${this.name} has no fn ${fn}.`); }
    const hub = await this.#access.ready(this.#stop.signal);
    return hub.call('examples', FnExamplesPatch.parse({ fn, upsert: change.upsert ?? [], remove: change.remove ?? [] }), { signal: this.#stop.signal });
  }

  ai(): Promise<HarnessAi> {
    return hubAiOf({ hub: this.#access, content: new HubContent(this.#access) });
  }

  async types(upsert: readonly TypeDecl[], remove: readonly string[]): Promise<void> {
    this.#table.setTypes(upsert, remove);
    const hub = this.#now();
    if (hub === undefined || (upsert.length === 0 && remove.length === 0)) { return; }
    const report = await hub.call('patch', patchForHub(await this.#manifestState().types(upsert, remove), this.#hubFeatures));
    const refused = report.refused.filter((r) => upsert.some((decl) => r.name === decl.name || r.name === qualify(this.name, decl.name)));
    if (refused.length > 0) { throw new Error(`The hub refused ${refused.map((r) => `${r.name}: ${r.problems.join('; ')}`).join(' | ')}`); }
  }

  searchFns(query: FnSearchQuery): Promise<FnSearchPage> {
    return fnSearch(this.#access, undefined, this.#stop.signal).searchFns(query);
  }

  fnExamples(query: FnExamplesQuery): Promise<FnExamplesPage> {
    return fnSearch(this.#access, undefined, this.#stop.signal).fnExamples(query);
  }

  fleet(): Promise<FleetInstance[]> {
    return fleets(this.#access, this.#stop.signal).fleet();
  }

  async instanceConnect(connect: z.input<typeof InstanceConnect>): Promise<void> {
    const checked = InstanceConnect.parse(connect);
    this.#instanceConnect = checked;
    const hub = this.#now();
    // while offline it goes with the next welcome
    if (hub !== undefined) { await hub.call('instanceConnect', checked, { signal: this.#stop.signal }); }
  }

  async restart(reason: string): Promise<never> {
    this.#log.info('system.restarting', { reason });
    await this.#shutdown('restart', this.#stopTimeout());
    return this.#process.restart();
  }

  stop(): Promise<void> {
    return this.#shutdown('shutdown', this.#stopTimeout());
  }

  // ─── HubAccess ──────────────────────────────────────────────────────────────

  /** How the runtime's parts reach the hub: a welcomed link, waited for across reconnects. */
  readonly #access: HubAccess = {
    ready: (signal) => this.#hubWhenWelcomed(signal),
    now: () => this.#now(),
    limits: () => this.#limits,
    features: () => this.#hubFeatures,
  };

  /** Send a log line; one the connection dropped under is kept for the next. */
  #sendLine(hub: HubLink, line: LogLine): void {
    const at = line.at ?? (this.#deps.now ?? Date.now)();
    hub.call('log', line).catch(() => { if (this.#now() === undefined) { this.#offline.keep({ ...line, at }); } });
  }

  #now(): HubLink | undefined {
    return this.#welcomed.settled && this.#socket?.state === 'open' ? this.#hub : undefined;
  }

  #hubWhenWelcomed(signal?: AbortSignal): Promise<HubLink> {
    if (this.#stop.signal.aborted) { return Promise.reject(new SystemStopped(`${this.name} has stopped.`)); }
    const signals = signal === undefined ? this.#stop.signal : AbortSignal.any([signal, this.#stop.signal]);
    const welcomed = this.#welcomed.promise;
    return new Promise((resolve, reject) => {
      const abort = (): void => { reject(signals.reason instanceof Error ? signals.reason : new SystemStopped(`${this.name} has stopped.`)); };
      if (signals.aborted) {
        abort();
        return;
      }
      signals.addEventListener('abort', abort, { once: true });
      welcomed.then((hub) => {
        signals.removeEventListener('abort', abort);
        resolve(hub);
      }, reject);
    });
  }

  // ─── Connection ─────────────────────────────────────────────────────────────

  #onSocket(state: 'open' | 'closed' | 'connecting'): void {
    if (this.#stop.signal.aborted) { return; }
    this.#watchReachable(state);
    if (state === 'open') {
      this.#connection += 1;
      // from the handshake on, the hub may send calls: they wait until this connection's start has run
      if (this.#startGate !== undefined) { this.#startToken = this.#startGate.arm(); }
      void this.#handshake(this.#connection);
      return;
    }
    if (this.#welcomed.settled) { this.#welcomed = new Deferred<HubLink>(); }
    this.#setStatus(state === 'closed' ? 'disconnected' : 'connecting');
  }

  async #handshake(connection: number): Promise<void> {
    const hub = this.#hub;
    if (hub === undefined || connection !== this.#connection) { return; }
    try {
      this.#setStatus('connecting');
      const autoPair = await this.#keys.autoPair();
      if (autoPair !== undefined && !this.#warnedPlain && isPlainOffMachine(this.#link)) {
        this.#warnedPlain = true;
        this.#log.warn('system.auto-pair.plain-link', { hub: this.#link, hint: 'use wss:// to reach a hub on another machine; the auto-pair secret rides every hello' });
      }
      const reply = await hub.call('hello', {
        protocol: LINK_PROTOCOL,
        protocols: LINK_PROTOCOLS,
        sdk: SDK_VERSION,
        name: this.#contract.name,
        version: this.#version,
        instance: this.#instance,
        ...(this.#options.instances === undefined ? {} : { instances: this.#options.instances }),
        boot: this.#boot,
        // the machine it runs on, shown with the instance (its description when an admin wrote none)
        ...machineName(),
        publicKey: await this.#keys.publicKey(),
        manifestHash: await this.#manifestState().hash(),
        contractHash: await contractHash(await this.#manifestState().current()),
        ...(this.#pairingToken === undefined ? {} : { pairingToken: this.#pairingToken }),
        // what it serves beyond its protocol: `query` when it checks and runs the hub's queries (`QueryImpl`)
        ...(this.#table.impl.query === undefined ? {} : { features: [QUERY_FEATURE] }),
        // a worker replica: the hub sends it only the fns routed to replicas
        ...(this.#env[SYSTEM_ENV.role] === undefined ? {} : { role: this.#env[SYSTEM_ENV.role] }),
        // the hub uses it only when it doesn't know this key (lost, or forgotten there)
        ...(autoPair === undefined ? {} : { autoPair: { id: autoPair.id, secret: autoPair.secret } }),
      });
      if (connection !== this.#connection) { return; }
      if (reply.kind === 'pairing') {
        this.#setStatus('pairing');
        if (reply.code === undefined) {
          // a pairing token: the hub has approved it and will say so (`paired`); nothing for an admin to do
          this.#log.info('system.pairing.token', { pairing: reply.pairing });
        } else {
          await this.#showPairing(hub, reply.pairing, { system: this.name, instance: this.#instance, code: reply.code, url: reply.url, expiresAt: reply.expiresAt });
          this.#renewPairing(connection, reply.expiresAt);
        }
        return;
      }
      const welcome = await hub.call('prove', { signature: await this.#keys.sign(reply.nonce) });
      if (connection !== this.#connection) { return; }
      this.#pairingToken = undefined;
      await this.#welcome(hub, welcome);
    } catch (error) {
      if (connection !== this.#connection || this.#stop.signal.aborted) { return; }
      if (error instanceof ApiError && error.code === 'AUTO_PAIR_REFUSED') {
        // expired or revoked: forget it and pair the usual way
        this.#log.warn('system.auto-pair.refused', { instance: this.#instance });
        await this.#keys.saveAutoPair(undefined);
        void this.#handshake(connection);
        return;
      }
      if (error instanceof ApiError && error.code === 'AUTO_PAIR_LIMITED') {
        this.#log.warn('system.auto-pair.limited', { instance: this.#instance, retryIn: this.#env.FNLOOM_AUTO_PAIR_RETRY });
        setTimeout(() => { if (connection === this.#connection && !this.#stop.signal.aborted) { void this.#handshake(connection); } }, this.#env.FNLOOM_AUTO_PAIR_RETRY).unref();
        return;
      }
      this.#log.error('system.handshake-failed', { error: messageOf(error) });
    }
  }

  async #welcome(hub: HubLink, welcome: Welcome): Promise<void> {
    this.#limits = welcome.limits;
    // whether this hub keeps events: emits are no-ops, and the manifest leaves them out, on one that doesn't
    this.#events?.welcomed(welcome.features);
    // what the hub knows beyond its protocol: what is sent to it leaves out what it doesn't (`hub-compat.ts`)
    this.#hubFeatures = welcome.features ?? [];
    if (welcome.autoPair !== undefined) {
      await this.#keys.saveAutoPair(welcome.autoPair);
      this.#log.info('system.auto-pair.saved', { expiresAt: welcome.autoPair.expiresAt ?? null });
    }
    if (welcome.instance !== this.#instance) {
      this.#log.info('system.instance', { asked: this.#instance, instance: welcome.instance });
      this.#instance = welcome.instance;
    }
    if (welcome.config !== undefined) {
      try {
        this.#config.apply(welcome.config);
      } catch (error) {
        this.#log.error('system.config-invalid', { version: welcome.config.version, error: messageOf(error) });
      }
    }
    this.#welcomed.resolve(hub);
    for (const line of this.#offline.take()) { this.#sendLine(hub, line); }
    if (welcome.sendManifest) {
      if (this.#bundle !== undefined) { await uploadClientBundle(this.#bundle, new HubContent(this.#access), this.#stop.signal); }
      const report = await hub.call('manifest', manifestForHub(await this.#manifestState().current(), welcome.features));
      for (const refused of report.refused) { this.#log.warn('system.import-refused', { name: refused.name, problems: refused.problems }); }
    }
    if (this.#instanceConnect !== undefined) {
      try {
        await hub.call('instanceConnect', this.#instanceConnect);
      } catch (error) {
        this.#log.warn('system.instance-connect-failed', { error: messageOf(error) });
      }
    }
    // the store opens (and migrates) where the hub says before anything runs; its status goes to the hub as it changes
    await this.#store?.open(welcome.store);
    this.#pendingStart = welcome.start;
    await this.#startIfConfigured();
  }

  /** Run the start lifecycle once a valid config is in. */
  async #startIfConfigured(): Promise<void> {
    const start = this.#pendingStart;
    if (this.#config.current === undefined || start === undefined) {
      // nothing to start yet: calls go ahead (and are refused as needing a config, as before)
      this.#startGate?.open(this.#startToken);
      this.#setStatus('needs-config');
      return;
    }
    // nothing starts on a store that isn't ready: a failed one keeps the system down (the hub shows why), and the store
    // gate refuses its calls
    if (this.#store !== undefined && this.#store.state !== 'ready') {
      this.#startGate?.open(this.#startToken);
      this.#log.warn('system.store-not-ready', { state: this.#store.state });
      return;
    }
    this.#pendingStart = undefined;
    const token = this.#startGate?.arm();
    if (token !== undefined) { this.#startToken = token; }
    const ctx = this.#systemCtx();
    if (start.first) { await this.#lifecycleEvent('installed', () => this.#lifecycle.installed?.(ctx)); }
    if (start.upgradedFrom !== undefined) {
      const from = start.upgradedFrom;
      await this.#lifecycleEvent('upgraded', () => this.#lifecycle.upgraded?.({ ...ctx, from }));
    }
    try {
      await this.#lifecycle.started?.(ctx);
      if (token !== undefined) { this.#startGate?.open(token); }
    } catch (error) {
      this.#log.error('system.lifecycle-failed', { event: 'started' }, error);
      // calls are refused with why until a later start succeeds: on the next welcome, or with the next config
      if (token !== undefined) { this.#startGate?.fail(token, messageOf(error)); }
      this.#pendingStart ??= { first: false };
    }
    // the hub asked for the roots with the manifest, before the config they follow from was started on
    if (this.#table.impl.resources !== undefined) { await this.#rootsChanged(); }
    this.#setStatus('connected');
    this.#ready.resolve();
  }

  /** Tell the hub to ask for the resource roots again (the table is unchanged); a failure is logged, never stops the start. */
  async #rootsChanged(): Promise<void> {
    const hub = this.#now();
    if (hub === undefined) { return; }
    try {
      await hub.call('patch', await this.#manifestState().patch({ roots: true }));
    } catch (error) {
      this.#log.warn('system.roots-changed-failed', { error: messageOf(error) });
    }
  }

  async #configured(previous: unknown): Promise<void> {
    if (this.#pendingStart !== undefined) {
      await this.#startIfConfigured();
      return;
    }
    const ctx = this.#systemCtx();
    await this.#lifecycleEvent('configured', () => this.#lifecycle.configured?.({ ...ctx, previous }));
  }

  // ─── Stopping ───────────────────────────────────────────────────────────────

  async #stopFromHub(reason: StopReason, timeout: number): Promise<void> {
    // reply first, then stop, so the hub hears the answer before the link closes
    setTimeout(() => {
      void (reason === 'restart'
        ? this.restart('the hub asked')
        : this.#shutdown(reason, timeout).then(() => this.#process.exit(0)));
    }, 0);
    return Promise.resolve();
  }

  #shutdown(reason: StopReason, timeout: number): Promise<void> {
    this.#stopping ??= this.#doShutdown(reason, timeout);
    return this.#stopping;
  }

  async #doShutdown(reason: StopReason, timeout: number): Promise<void> {
    this.#unwatchContext?.();
    const runs = this.#runs;
    if (this.#config.current !== undefined) {
      const ctx = this.#systemCtx();
      await this.#lifecycleEvent('stopping', () => withTimeout(this.#lifecycle.stopping?.({ ...ctx, reason, timeout }), timeout));
      if (reason === 'removed') { await this.#lifecycleEvent('uninstalled', () => withTimeout(this.#lifecycle.uninstalled?.(ctx), timeout)); }
    }
    if (runs !== undefined) {
      await withTimeout(runs.idle(), timeout);
      await runs.cancelAll();
      await withTimeout(runs.idle(), timeout);
    }
    // what the process holds (a browser, a child server, a pool), let go of once no run uses it, whatever stopped it
    const cleanup = this.#options.cleanup;
    if (cleanup !== undefined) { await this.#lifecycleEvent('cleanup', () => withTimeout(Promise.resolve().then(cleanup), timeout)); }
    this.#runtime?.unwatchAll();
    await this.#store?.close().catch((error: unknown) => { this.#log.warn('store.close-failed', { error: messageOf(error) }); });
    clearTimeout(this.#unreachable);
    await this.#mcp?.close();
    this.#stop.abort(new SystemStopped(`${this.name} has stopped.`));
    this.#socket?.close();
    this.#setStatus('stopped');
    await this.#logger.flush();
  }

  // ─── Helpers ────────────────────────────────────────────────────────────────

  /**
   * Which instance this is and its folders, made if missing: the hub's (`FNLOOM_SYSTEM_DATA` / `_CACHE`) for what it
   * installs, else `data` and `cache` in the state folder. `instance` reads the current name, which the welcome sets.
   */
  async #place(): Promise<SystemPlace> {
    const { dataDir, cacheDir } = placeFolders(this.#options.state, this.#env);
    await (this.#deps.folders ?? makeFolders)([dataDir, cacheDir]);
    const instance = (): InstanceName => this.#instance;
    return { get instance() { return instance(); }, dataDir, cacheDir };
  }

  /**
   * Tell the hub what the pairing page should show (description, instance, config type), then show the pairing to
   * the person who approves it. A hub that keeps no pairing info only loses the page's details.
   */
  async #showPairing(hub: HubLink, pairing: PairingId, shown: PairingShown): Promise<void> {
    try {
      await hub.call('pairingInfo', {
        pairing, description: this.#contract.description, instance: shown.instance, configType: wireType(this.#contract.defs.config),
        ...(this.#contract.configSecrets.length === 0 ? {} : { configSecrets: [...this.#contract.configSecrets] }),
        // its store, so the pairing page asks where it should live
        ...(this.#contract.defs.store === undefined ? {} : { store: { ...this.#contract.defs.store, engines: [...this.#contract.defs.store.engines] } }),
      });
    } catch (error) {
      this.#log.warn('system.pairing-info-failed', { error: messageOf(error) });
    }
    this.#pairingDisplay ??= this.#deps.pairing ?? pairingDisplayFor(this.#env.FNLOOM_PAIRING_QR, {
      log: this.#log,
      tty: process.stdout.isTTY,
      write: (text) => { process.stdout.write(`${text}\n`); },
    });
    await this.#pairingDisplay.show(shown);
  }

  /**
   * Once a pending pairing request runs out while this connection still waits on it, say hello again: the hub makes a
   * new request, so an instance left waiting shows a fresh link and code instead of one nobody can approve.
   */
  #renewPairing(connection: number, expiresAt: number): void {
    clearTimeout(this.#pairingRenewal);
    const wait = Math.max(0, expiresAt - (this.#deps.now ?? Date.now)()) + PAIRING_RENEW_AFTER;
    this.#pairingRenewal = setTimeout(() => {
      if (connection !== this.#connection || this.#status !== 'pairing' || this.#stop.signal.aborted) { return; }
      this.#log.info('system.pairing.renewed', { instance: this.#instance });
      void this.#handshake(connection);
    }, wait);
    this.#pairingRenewal.unref();
  }

  /** Log once when the hub stays unreachable for `connectTimeout`; the transport keeps retrying. */
  #watchReachable(state: 'open' | 'closed' | 'connecting'): void {
    if (state === 'open') {
      clearTimeout(this.#unreachable);
      this.#unreachable = undefined;
      return;
    }
    if (this.#unreachable !== undefined) { return; }
    const after = this.#options.connectTimeout ?? this.#env.FNLOOM_CONNECT_TIMEOUT;
    this.#unreachable = setTimeout(() => {
      if (this.#socket?.state !== 'open' && !this.#stop.signal.aborted) { this.#log.warn('system.hub-unreachable', { hub: this.#link, after }); }
    }, after);
  }

  #systemCtx() {
    if (this.#runtime === undefined) { throw new Error('not started'); }
    return this.#runtime.systemCtx();
  }

  async #lifecycleEvent(event: string, run: () => Promise<unknown> | undefined): Promise<void> {
    try {
      await run();
    } catch (error) {
      this.#log.error('system.lifecycle-failed', { event }, error);
    }
  }

  /** Send the context folder as context (it rides in the first manifest), and watch it when asked. */
  async #loadContext(): Promise<void> {
    const dir = this.#options.context;
    if (dir === undefined || dir === false) { return; }
    const folder = await readContextFolder(dir);
    if (folder.problems.length > 0) { throw new ContextFolderError(folder.problems); }
    if (folder.files.length > 0) { this.#table.patch({ upsert: { context: folder.files.map((file) => file.decl) } }); }
    if (!this.#env.FNLOOM_CONTEXT_WATCH) { return; }
    this.#unwatchContext = watchContextFolder(dir, folder.files.map((file) => file.decl), (change) => this.patch(change), {
      debounce: this.#env.FNLOOM_CONTEXT_DEBOUNCE,
      retry: this.#env.FNLOOM_LINK_BACKOFF,
      retryMax: this.#env.FNLOOM_LINK_BACKOFF_MAX,
      events: {
        problems: (problems) => { for (const problem of problems) { this.#log.warn('context.problem', { problem: formatContextProblem(problem) }); } },
        sent: (change) => { this.#log.info('context.sent', { upserted: change.upsert?.context?.length ?? 0, removed: change.remove?.context?.length ?? 0 }); },
        failed: (error) => { this.#log.warn('context.send-failed', { error: messageOf(error) }); },
      },
    });
  }

  #checkReport(report: ImportReport, name: QualifiedName): void {
    const refused = report.refused.find((r) => r.name === name || r.name === splitName(name).local);
    if (refused !== undefined) { throw new Error(`The hub refused ${name}: ${refused.problems.join('; ')}`); }
  }

  #manifestState(): ManifestState {
    if (this.#manifest === undefined) { throw new Error('not started'); }
    return this.#manifest;
  }

  #stopTimeout(): number {
    return this.#limits.heartbeat * 2;
  }

  #setStatus(status: RunningStatus): void {
    if (this.#status === status || this.#status === 'stopped') { return; }
    this.#status = status;
    this.#log.info(STATUS_LOG, { status });
    for (const listener of this.#statusListeners) { listener(status); }
  }
}
