/**
 * Wiring the hub's system side: the catalog, the link (connections, pairing, config, status, admin switches,
 * resources, event relay, supervisor, handshake) and the index (embedders, batches, sectioning, indexer, search,
 * suggestions). Boot calls `buildSystems` once with the store, bus, logger and the parsed env slices, installs
 * `plugin` on the hub link server made with `{ peers: connections.peers }`, calls `start()` once the server is up
 * (and `supervisor.startAll()`), and `stop()` on the way down. Tests build the same thing over fakes.
 */
import { join } from 'node:path';
import type { Logger } from '@ayepi/log';
import type { Peers } from '@ayepi/core';
import { QualifiedName, type CapabilityName, type SystemLinkSpec } from '@fnloom/core';
import type { HubSettings } from '../boot/env.ts';
import type { EventBus } from '../bus.ts';
import { allRows } from '../store/rows.ts';
import { StoreCatalog, type CatalogOptions } from '../catalog/catalog.ts';
import type { Catalog, KindDescriber } from '../catalog/index.ts';
import { EmbedBatcher } from '../index/batch.ts';
import { SystemEmbedders, type HubEmbeds } from '../index/embedders.ts';
import { ImageEmbeddingSettings } from '../index/image-setting.ts';
import { EmbedderSettings } from '../index/embedder-setting.ts';
import { OfferedProviders, offeredBy } from '../models/remote.ts';
import type { IndexTuning } from '../index/env.ts';
import { StoreIndexer } from '../index/indexer.ts';
import { IndexSearch } from '../index/search.ts';
import { Sectioning, type SectionOffload } from '../index/sectioning.ts';
import { IndexSuggester } from '../index/suggester.ts';
import type { StoreTuning } from '../store/env.ts';
import { HybridSearch } from '../store/hybrid.ts';
import type { HubStore } from '../store/index.ts';
import { StoreConfigService } from './config.ts';
import { PeerLinkService } from './connections.ts';
import { LinkKindDescriber } from './describer.ts';
import { HubKindDescriber, type HubKindDeps } from '../catalog/hub-kinds.ts';
import { SystemEventRelay } from './events.ts';
import { LinkHandshake, linkPlugin } from './handlers.ts';
import type { SystemTokens } from './index.ts';
import type { PackagingEnv, ReviewEnv } from './env.ts';
import { SystemGrantGuard } from './grants.ts';
import { SystemLifecycle } from './lifecycle.ts';
import { migrateApiServices } from './migrate-api.ts';
import { dropClaudeHubMcpSecrets } from './drop-claude-mcp-secrets.ts';
import { migrateClaudeHubMcp } from './migrate-claude-mcp.ts';
import { migrateLegacyInstances } from './migrate.ts';
import { contentBytes, HubPackages, type PackageContent, type ZipWork } from './packages.ts';
import { StoreAutoPairs } from './auto-pair.ts';
import { PairingLimits, StorePairingService } from './pairing.ts';
import { LinkGate } from './gate.ts';
import { clientAddress } from '../api/client-address.ts';
import type { ProcessStarter } from '@fnloom/sdk/server';
import { NodeInstaller, type Installer } from './process.ts';
import { FleetRouter } from './router.ts';
import { OutputFiles } from './output-files.ts';
import { KeptSystemOutput } from './output.ts';
import { PeerResourceRouter } from './resources.ts';
import { InstanceKeeper } from './status.ts';
import { ConfigSecretKeeper, type ConfigVault } from './config-secrets.ts';
import { ProcessSupervisor, grantedNetwork } from './supervisor.ts';
import { StoreSystemAdmin } from './systems.ts';
import { SystemStoreHost } from '../stores/host.ts';
import { storesLinkPlugin } from '../stores/plugin.ts';
import { StoreBackups } from '../stores/backups.ts';
import { StoreMoves, type MoveRuns } from '../stores/moves.ts';
import { SystemStores } from '../stores/service.ts';
import { StoreDrivers, type DriverInstaller } from '../stores/drivers.ts';

/** The settings the system side reads, from the env slices. */
export interface SystemsSettings {
  readonly hub: Pick<HubSettings['hubEnv'], 'FNLOOM_URL' | 'FNLOOM_LOG_DIR' | 'FNLOOM_SYSTEMS_DIR' | 'FNLOOM_STORES_DIR' | 'FNLOOM_STORE_DRIVERS_DIR'>;
  readonly link: HubSettings['linkEnv'];
  readonly packaging: PackagingEnv;
  readonly model: Pick<HubSettings['modelEnv'], 'FNLOOM_EMBEDDER_DOCUMENT' | 'FNLOOM_EMBEDDER_QUERY' | 'FNLOOM_EMBED_BATCH'>;
  readonly index: IndexTuning;
  readonly search: Pick<StoreTuning, 'FNLOOM_SEARCH_RRF_K' | 'FNLOOM_SEARCH_DEPTH'> & Partial<Pick<StoreTuning, 'FNLOOM_VECTOR_THREAD' | 'FNLOOM_READ_THREAD'>>;
  readonly review: ReviewEnv;
  /** Whether systems' output is saved, for how many days and how much of it. */
  readonly logs: Pick<HubSettings['logEnv'], 'FNLOOM_LOG_FILES' | 'FNLOOM_LOG_KEEP' | 'FNLOOM_SYSTEM_LOG_MAX'>;
}

/** What the system side is built from. */
export interface SystemsOptions {
  /** A saved hub data query's description (`HubKindDeps.records`), once the data module is up. */
  readonly recordsKind?: HubKindDeps['records'];
  readonly store: HubStore;
  readonly bus: EventBus;
  /** Events other hubs on the same data published (`bus/relay.ts`): connected systems hear them too. Absent: one hub. */
  readonly remoteBus?: Pick<EventBus, 'subscribe'> | undefined;
  readonly log: Logger;
  readonly clock: () => number;
  /** Masks the vault's secret values in what systems log and print. */
  readonly mask?: ((text: string) => string) | undefined;
  readonly settings: SystemsSettings;
  /** Signs the HTTP tokens systems get in their welcome. */
  readonly tokens: SystemTokens;
  readonly launcher: ProcessStarter;
  /** How systems are fetched (default: npm, git and package zips from `content`). */
  readonly installer?: Installer;
  /** Installs the database drivers an external store needs (default: npm, as the installer installs a zip's externals). */
  readonly driverInstaller?: DriverInstaller;
  /** The hub's content store, where uploaded package zips and data exports live (looked up when used). */
  readonly content: () => PackageContent;
  /** The hub's secrets, where config secret fields are sealed (the api module's, looked up when used). */
  readonly secrets: () => ConfigVault;
  /** The typed callers of connected systems, shared with the hub link server (default a new registry). */
  readonly peers?: Peers<SystemLinkSpec>;
  /** Replace the catalog (tests); default the store catalog with kinds described over the link. */
  readonly catalog?: (describer: KindDescriber) => Catalog;
  /** The hub's AI the index embeds through (the execution module's LLM gateway, looked up when used). */
  readonly ai?: () => HubEmbeds | undefined;
  /** Plan item 7: whether a hub model role has a model set, for fns that need one (`CatalogOptions.roleSet`). */
  readonly roleSet?: CatalogOptions['roleSet'];
  /** The vault's check of a fn's needs (`CatalogOptions.vaultNeeds`). */
  readonly vaultNeeds?: CatalogOptions['vaultNeeds'];
  /** The hub's runs, as a store move drains them (the execution module's, looked up when a move starts). */
  readonly runs?: () => MoveRuns | undefined;
  /** Where package zips and data exports are packed and unpacked (worker tasks, looked up when used); here when absent. */
  readonly zips?: () => ZipWork;
  /** Whether this hub has a capability on: a system whose manifest needs one it hasn't (an edition's) is refused. Absent: every system. */
  readonly has?: (capability: CapabilityName) => boolean;
  /** Where big texts are cut into sections with the hub's sectioners (worker tasks, looked up when used); here when absent. */
  readonly sectionTasks?: SectionOffload;
}

/** The link URL systems connect to, from the hub's public URL. */
export function linkUrl(hubUrl: string): string {
  const url = new URL('/link', hubUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

/** Build the catalog, link and index services, wired to each other. */
export function buildSystems(options: SystemsOptions) {
  const { store, bus, log, clock, settings, tokens } = options;
  const document = QualifiedName.parse(settings.model.FNLOOM_EMBEDDER_DOCUMENT);
  const query = QualifiedName.parse(settings.model.FNLOOM_EMBEDDER_QUERY);

  const connections = new PeerLinkService({ log, clock, ...(options.peers === undefined ? {} : { peers: options.peers }) });
  // every kind is described by its system over the link (the hub's own kinds need no description)
  const describer = new LinkKindDescriber(connections);
  const catalog: Catalog = options.catalog?.(describer) ?? new StoreCatalog({ store, bus, log, clock, describer, ...(options.roleSet === undefined ? {} : { roleSet: options.roleSet }), ...(options.vaultNeeds === undefined ? {} : { vaultNeeds: options.vaultNeeds }) });
  // the hub's own kinds (a saved llm fn) are described in-process, from the catalog's fns
  describer.hubKinds(new HubKindDescriber({ fn: (name) => catalog.fn(name), ...(options.recordsKind === undefined ? {} : { records: options.recordsKind }) }));
  const instances = new InstanceKeeper({ store, bus, catalog, links: connections });
  const configSecrets = new ConfigSecretKeeper(options.secrets);
  const autoPairs = new StoreAutoPairs({
    store, log, clock, rate: store.ports.rate, limit: settings.packaging.FNLOOM_AUTO_PAIR_LIMIT, window: settings.packaging.FNLOOM_AUTO_PAIR_WINDOW,
    expiry: settings.packaging.FNLOOM_AUTO_PAIR_EXPIRY,
  });
  const lifecycle = new SystemLifecycle({ store, catalog, bus, log, clock, settings: settings.review, resources: () => resources, instances: () => instances });
  const pairing = new StorePairingService({
    firstStage: () => lifecycle.firstStage, keepChecks: (system, checks) => lifecycle.setChecks(system, checks),
    store, bus, log, clock, instances, autoPairs, timeout: settings.link.FNLOOM_PAIRING_TIMEOUT, publicUrl: settings.packaging.FNLOOM_PUBLIC_URL,
    grantTtl: settings.link.FNLOOM_PAIRING_GRANT_TTL, fn: (name) => catalog.fn(name),
    check: (system, type, value) => catalog.check(system, type, value),
    configType: async (system) => (await catalog.manifest(system))?.config,
    configSecrets: async (system) => (await catalog.manifest(system))?.configSecrets, secrets: configSecrets,
  });
  const config = new StoreConfigService({ log, clock, catalog, bus, links: connections, instances, secrets: configSecrets });
  const resources = new PeerResourceRouter({ links: connections, catalog, bus, log, maxChunk: settings.link.FNLOOM_MAX_CHUNK });
  // each instance's roots are kept on its row, so a chat's settings and its agent see them while it is away too
  bus.subscribe('resources.roots', ({ system, instance, roots, atConnect }) => {
    // none as it connects is none known yet, not its roots gone: what it served before stays until it says (`atConnect`)
    if (instance === undefined || (atConnect === true && roots.length === 0)) return;
    instances.rememberRoots({ system, instance }, roots).catch((error: unknown) => { log.warn('link.roots.keep.failed', { system, instance }, error); });
  });
  const admin = new StoreSystemAdmin({ store, log, catalog, links: connections, instances, autoPairs, stopTimeout: settings.link.FNLOOM_STOP_TIMEOUT, clock, storeBackups: () => storeBackups });
  const grants = new SystemGrantGuard({ store, catalog, bus, log, clock, admin: () => admin, settings: settings.review });
  const router = new FleetRouter({ links: connections, resources, store, instances });
  const npmInstaller = new NodeInstaller({
    npm: settings.packaging.FNLOOM_NPM, maxBytes: settings.packaging.FNLOOM_PACKAGE_MAX, zips: { bytes: (hash) => contentBytes(options.content(), hash) },
    ...(options.zips === undefined ? {} : { unzipper: options.zips }),
  });
  const installer = options.installer ?? npmInstaller;
  // the Postgres and SQL Server drivers, installed when a store is placed in one (the base package leaves them out)
  const drivers = new StoreDrivers({ dir: settings.hub.FNLOOM_STORE_DRIVERS_DIR, installer: options.driverInstaller ?? npmInstaller, log });
  // system stores: the files the hub keeps for stores placed on it, each instance's store state, and holding calls
  // reads (vector searches too) in the stores the hub keeps run on a read-only connection in a thread of their own,
  // as the hub's do, capped and paged to fit the link
  const storeHost = new SystemStoreHost({ dir: settings.hub.FNLOOM_STORES_DIR, log, clock, lease: settings.packaging.FNLOOM_STORE_LEASE, vectorThread: settings.search.FNLOOM_VECTOR_THREAD ?? true,
    readThread: settings.search.FNLOOM_READ_THREAD ?? true, maxFrame: settings.link.FNLOOM_MAX_FRAME,
  });
  const stores = new SystemStores({
    host: storeHost, catalog, instances, links: connections, vault: options.secrets, log, clock, hold: settings.packaging.FNLOOM_STORE_HOLD, drivers,
  });
  connections.holdWith((ref, endpoint) => stores.hold(ref, endpoint));
  // the catalog's own re-describing never waits on a store getting ready: that would wait on itself (`describer.ts`)
  describer.unreachableWhile((ref) => stores.holding(ref));
  // moving a store between placements, and its backups (old copies, and stores kept when an instance was removed)
  const moves = new StoreMoves({
    stores, host: storeHost, catalog, instances, links: connections, vault: options.secrets, log, clock, drain: settings.packaging.FNLOOM_STORE_MOVE_DRAIN, drivers,
    runs: () => {
      const runs = options.runs?.();
      if (runs === undefined) { throw new Error('the hub has no run service yet'); }
      return runs;
    },
  });
  const storeBackups = new StoreBackups({ host: storeHost, catalog, instances, links: connections, vault: options.secrets, log, clock });
  const relay = new SystemEventRelay({ bus, remote: options.remoteBus, links: connections, catalog, log });
  const output = new KeptSystemOutput({
    bus, clock, mask: options.mask,
    files: !settings.logs.FNLOOM_LOG_FILES ? undefined : new OutputFiles({
      dir: join(settings.hub.FNLOOM_LOG_DIR, 'systems'), keep: settings.logs.FNLOOM_LOG_KEEP, max: settings.logs.FNLOOM_SYSTEM_LOG_MAX, clock,
      failed: (system, error) => { log.warn('system.output.not-saved', { system, error: error instanceof Error ? error.message : String(error) }); },
    }),
  });
  const supervisor = new ProcessSupervisor({
    store, log, clock, links: connections, pairing, config, instances, launcher: options.launcher, installer, output, network: grantedNetwork(grants, bus, async (system) => (await allRows(store.table('connections'), { where: { system } }))
      .flatMap((row) => (row.status === 'connected' && row.server !== undefined ? [row.server] : []))), stores, drivers,
    settings: {
      systemsDir: settings.hub.FNLOOM_SYSTEMS_DIR, hubLink: linkUrl(settings.hub.FNLOOM_URL), stopTimeout: settings.link.FNLOOM_STOP_TIMEOUT, storeDrivers: drivers.dir,
      backoff: settings.link.FNLOOM_RESTART_BACKOFF, perHour: settings.link.FNLOOM_RESTARTS_PER_HOUR, maxBackoff: settings.link.FNLOOM_RESTART_BACKOFF_MAX,
    },
  });

  // the index embeds with the embedding models of the providers systems offer, by the same rule as the hub AI's providers
  const offered = new OfferedProviders({ link: connections, catalog, bus, log, offered: offeredBy(lifecycle) });
  // where images are embedded: the admin's setting, which the embedders read at each refresh
  const images: ImageEmbeddingSettings = new ImageEmbeddingSettings({ store, clock, document: () => embedders.serving().document, embedders: () => embedders });
  // the admin's pair (the env pair until one is chosen) and the space search is served from
  const choices: EmbedderSettings = new EmbedderSettings({ store, clock, env: { document, query }, embedders: () => embedders, indexer: () => indexer, bus, imageSetting: () => images.value() });
  const embedders: SystemEmbedders = new SystemEmbedders({
    offered, connections, bus, log, document, query, batch: settings.model.FNLOOM_EMBED_BATCH, ai: () => options.ai?.(),
    imageSetting: () => images.value(), choices,
    pool: {
      concurrency: settings.index.FNLOOM_EMBED_POOL_CONCURRENCY, attempts: settings.index.FNLOOM_EMBED_POOL_ATTEMPTS,
      backoff: { first: settings.index.FNLOOM_EMBED_POOL_BACKOFF, most: settings.index.FNLOOM_EMBED_POOL_BACKOFF_MOST },
      // background work in small chunks, few at once per instance, so a chat query waits behind little of it there
      background: { chunk: settings.index.FNLOOM_EMBED_BACKGROUND_CHUNK, inFlight: settings.index.FNLOOM_EMBED_BACKGROUND_IN_FLIGHT },
    },
  });
  const batcher = new EmbedBatcher({
    embedders, log, size: settings.model.FNLOOM_EMBED_BATCH, wait: settings.index.FNLOOM_EMBED_WAIT, poll: settings.index.FNLOOM_EMBED_POLL,
    concurrency: { chat: settings.index.FNLOOM_EMBED_INTERACTIVE, 'chat-work': settings.index.FNLOOM_EMBED_INTERACTIVE, background: settings.index.FNLOOM_EMBED_BACKGROUND },
  });
  const sectioning = new Sectioning({
    store, catalog, router: resources, shape: { minChars: settings.index.FNLOOM_SECTION_MIN_CHARS, maxChars: settings.index.FNLOOM_SECTION_MAX_CHARS },
    ...(options.sectionTasks === undefined ? {} : { offload: options.sectionTasks }),
  });
  const indexer = new StoreIndexer({ store, bus, log, clock, catalog, embedders, batcher, router: resources, sectioning, document, maxText: settings.index.FNLOOM_INDEX_MAX_TEXT, maxCrawl: settings.index.FNLOOM_INDEX_CRAWL_MAX,
    // a chunk is one embed call: a bigger one would be split into calls that keep running after the first fails
    chunk: Math.min(settings.index.FNLOOM_INDEX_EMBED_BATCH, settings.model.FNLOOM_EMBED_BATCH),
    retry: { first: settings.index.FNLOOM_INDEX_RETRY, most: settings.index.FNLOOM_INDEX_RETRY_MOST }, maxPicture: settings.index.FNLOOM_INDEX_IMAGE_MAX,
  });
  const hybrid = new HybridSearch({ vectors: store.vectors, text: store.text }, settings.search);
  const search = new IndexSearch({ store, hybrid, embedders, batcher, log, document, overfetch: settings.index.FNLOOM_SEARCH_OVERFETCH, embedWait: settings.index.FNLOOM_SEARCH_EMBED_WAIT,
    // a search after a save finds what was saved: the catalog lane has indexed it by words
    fresh: () => indexer.fresh() });
  const suggest = new IndexSuggester({ store, catalog, search });

  const packages = new HubPackages({
    content: options.content, supervisor, admin, instances, links: connections, config, exportTimeout: settings.link.FNLOOM_STOP_TIMEOUT, log, clock, storeBackups: () => storeBackups,
    maxBytes: settings.packaging.FNLOOM_PACKAGE_MAX, ...(options.zips === undefined ? {} : { zips: options.zips }),
  });

  // where a socket comes from, by the admin's proxy setting, for the pairing limits and the socket caps
  const address = (req: Request): Promise<string> => clientAddress(req, store);
  const pairingLimits = new PairingLimits({
    perAddress: settings.link.FNLOOM_PAIRING_LIMIT, total: settings.link.FNLOOM_PAIRING_LIMIT_TOTAL, window: settings.link.FNLOOM_PAIRING_WINDOW, clock, log, rate: store.ports.rate,
  });
  const gate = new LinkGate({
    log, peers: connections.peers, address, perAddress: settings.link.FNLOOM_LINK_UNLINKED_PER_ADDRESS, total: settings.link.FNLOOM_LINK_UNLINKED_MAX,
    helloTimeout: settings.link.FNLOOM_LINK_HELLO_TIMEOUT, linkTimeout: settings.link.FNLOOM_PAIRING_TIMEOUT,
  });
  const handshake = new LinkHandshake({
    log, clock, catalog, links: connections, pairing, autoPairs, config, instances, tokens, resources, output, lifecycle, grants, bus, address, pairingLimits, gate, stores,
    ...(options.has === undefined ? {} : { has: options.has }),
    limits: { maxFrame: settings.link.FNLOOM_MAX_FRAME, maxChunk: settings.link.FNLOOM_MAX_CHUNK, heartbeat: settings.link.FNLOOM_HEARTBEAT },
  });

  let stopIndexer: (() => void) | undefined;
  let stopOutput: (() => Promise<void>) | undefined;
  return {
    catalog, connections, pairing, autoPairs, config, instances, resources, admin, relay, supervisor, packages, router, handshake, output, lifecycle, grants, gate, stores, moves, storeBackups,
    index: { embedders, indexer, search, suggest, sectioning, batcher, images, choices },
    /** The link plugin to install on the hub link server. */
    plugin: linkPlugin(handshake, { log, clock }),
    /** The system stores' slice of the hub link (status, and the endpoints of a store on the hub). */
    storesPlugin: storesLinkPlugin(() => stores, () => moves),
    /**
     * Move build 1's single-instance system rows onto instances, then the per-service api instances onto service
     * records of the one api instance (before systems connect).
     */
    async migrate(): Promise<number> {
      const migrated = await this.migrateData();
      await this.reconcile();
      return migrated;
    },
    /** The data part of `migrate`: build 1's rows onto instances, api instances onto services (a data step, run once). */
    async migrateData(): Promise<number> {
      const migrated = await migrateLegacyInstances(store, log);
      const api = await migrateApiServices({ store, vault: options.secrets, log, clock });
      return migrated + api.services + api.removed;
    },
    /** A claude config's pasted hub MCP (address and secret) becomes the MCP's id, the secret kept (a data step, run once). */
    migrateClaudeMcp(): Promise<number> {
      return migrateClaudeHubMcp({ store, bus, log, clock });
    },
    /** The pasted hub MCP secrets no claude config references any more, removed (a data step, run once, after `migrateClaudeMcp`). */
    dropClaudeMcpSecrets(): Promise<number> {
      return dropClaudeHubMcpSecrets({ store, log });
    },
    /** Rows a killed hub left saying connected: nothing is connected to this hub yet at its start (every start). */
    async reconcile(): Promise<void> {
      const stale = await instances.reconcile();
      if (stale.length > 0) { log.info('link.status.reconciled', { disconnected: stale.map((ref) => `${ref.system}@${ref.instance}`) }); }
    },
    /** Start following the bus (indexing) and the embedders. */
    start(): void {
      if (stopIndexer === undefined) {
        // a hub whose search still names the removed embedder system's models: the admins hear of it
        choices.announceGone().catch((error: unknown) => { log.warn('index.embedders.gone.failed', { error: error instanceof Error ? error.message : String(error) }); });
      }
      stopIndexer ??= indexer.start();
      stopOutput ??= output.start();
      void embedders.refresh();
    },
    /** Stop installed systems, ask the rest to stop, and stop the index's work. */
    async stop(): Promise<void> {
      await supervisor.stopAll('shutdown');
      await connections.stopAll('shutdown', settings.link.FNLOOM_STOP_TIMEOUT);
      stopIndexer?.();
      await stopOutput?.();
      relay.stop();
      await batcher.stop();
      embedders.stop();
      await storeHost.closeAll();
    },
  };
}

/** The built system side. */
export type HubSystems = ReturnType<typeof buildSystems>;
