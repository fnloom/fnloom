/**
 * The boot module: the hub process. It parses the env slices, makes the logger (`@ayepi/log`, structured keys,
 * secrets redacted, console intercepted), opens the store, builds every module's services from its `ModuleFactory`,
 * installs the ayepi plugins (web API and system link), and starts and stops it all in dependency order with
 * `@ayepi/updown`.
 *
 * Owner: the api lane (with api). `startHub` is in `boot/start.ts`, the process entry in `main.ts`.
 */
import type { StoreSubagentService } from '../chat/subagents.ts';
import type { Peers } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import type { AnyPlugin } from '@ayepi/plugin';
import type { ActorId, Capabilities, HandlerCallId, Json, SystemLinkSpec } from '@fnloom/core';
import type { Authenticator, ContentStore, EventRelay, PushService, SecretVault } from '../api/index.ts';
import type { HubIdentityService } from './identity.ts';
import type { HubHttps } from '../api/https.ts';
import type { IdentityProviders } from '../api/identity-providers.ts';
import type { SignInHandoffs } from '../api/handoff.ts';
import type { PhoneSignIns } from '../api/phone-sign-in.ts';
import type { DataService } from '../data/index.ts';
import type { VaultGuard, VaultService } from '../vault/index.ts';
import type { EventBus } from '../bus.ts';
import type { Catalog } from '../catalog/index.ts';
import type {
  ApproverDirectory, CompareService, DeliveryService, MentionService, MessageEnricher, NotificationService, PresenceTracker, ReplyRule, SessionService, StateService, SuggestionDecider, TurnService, UndoService,
} from '../chat/index.ts';
import type { AgentLoop, Ledger, LimitResolver, LlmGateway, PolicyEngine, ProviderService, RunService } from '../execution/index.ts';
import type { HubCompactor } from '../execution/compaction.ts';
import type { ActionMessages } from '../execution/action-messages.ts';
import type { ExecutionHandover, Intake, RunHosts } from '../execution/ports.ts';
import type { ModelPoolService } from '../models/pools.ts';
import type { ModelCatalog } from '../models/sync.ts';
import type { Embedders, Indexer, Search, Suggester } from '../index/index.ts';
import type { ImageEmbeddingSettings } from '../index/image-setting.ts';
import type { EmbedderSettings } from '../index/embedder-setting.ts';
import type {
  ConfigService, InstanceRouter, LinkService, Packages, PairingService, ResourceRouter, Supervisor, SystemAdmin, SystemOutput, SystemTokens,
} from '../link/index.ts';
import type { AutoPairService } from '../link/auto-pair.ts';
import type { SystemGrantGuard } from '../link/grants.ts';
import type { LinkGate } from '../link/gate.ts';
import type { SystemStores } from '../stores/service.ts';
import type { StoreMoves } from '../stores/moves.ts';
import type { StoreBackups } from '../stores/backups.ts';
import type { SystemLifecycle } from '../link/lifecycle.ts';
import type { AyepiPorts, HubStore, StoreFactory } from '../store/index.ts';
import type { ModelCallHooks } from '../execution/model-hooks.ts';
import type { ModelDefaults } from '../execution/model-defaults.ts';
import type { ModelResolver } from '../execution/models.ts';
import type { Telemetry } from '../telemetry/index.ts';
import type { HubExtensions, LoadedExtension } from '../extensions/index.ts';
import type { ExtensionHubFns } from '../extensions/hub-fns.ts';
import type { JobScheduler } from '../jobs/index.ts';
import type { Marketplace } from '../marketplace/index.ts';
import type { AccessService } from '../access/index.ts';
import type { ConnectionService } from '../connections/index.ts';
import type { FnsServices } from '../fns/index.ts';
import type { ContextorServices } from '../contextor/index.ts';
import type { McpServices } from '../mcp/index.ts';
import type { MetricsServices } from '../metrics/index.ts';
import type { ModelServices } from '../models/index.ts';
import type { ResourceServices } from '../resources/index.ts';
import type { WorkersServices } from '../workers/index.ts';
import type { EventsServices } from '../events/index.ts';
import type { HubSettings } from './env.ts';

/** A person's answer to a handler a run asked them for (`answer` in the web API). Implemented by the execution module. */
export interface HandlerAnswers {
  /** Give the waiting run its value. Refused unless `by` is the person the call asked. */
  answer(call: HandlerCallId, value: Json, by: ActorId): Promise<void>;
}

/**
 * Every hub service, by module. Modules depend on each other only through this (and the bus), never on each other's
 * implementation files, so each lane can build and test its module alone with fakes for the rest.
 */
export interface HubServices {
  readonly settings: HubSettings;
  readonly log: Logger;
  readonly clock: () => number;
  readonly bus: EventBus;
  readonly store: HubStore;
  /** What this hub may do (`@fnloom/core` `Capabilities`): the public build's set, plus what licensed extensions turn on. */
  readonly capabilities: Capabilities;
  /** The hub's metrics, with stable names and labels (`telemetry/`), for an extension's exporter. */
  readonly telemetry: Telemetry;
  readonly catalog: Catalog;
  readonly link: {
    readonly connections: LinkService; readonly pairing: PairingService; readonly config: ConfigService; readonly supervisor: Supervisor;
    readonly admin: SystemAdmin; readonly resources: ResourceRouter; readonly tokens: SystemTokens; readonly output: SystemOutput;
    readonly packages: Packages; readonly instances: InstanceRouter; readonly autoPairs: AutoPairService;
    /** Build 7: installed vs live, reviews and per-item switches. */
    readonly lifecycle: SystemLifecycle;
    /** Build 7: what systems may do through the hub, and the refusals. */
    readonly grants: SystemGrantGuard;
    /** How many `/link` sockets that haven't finished the handshake are kept, and for how long. */
    readonly gate: LinkGate;
    /** System stores: where each instance's store lives, how it stands, the stores kept on the hub, and holding calls. */
    readonly stores: SystemStores;
    /** Moving a store between placements: its phases, the runs it waits for, and the copy crossing the link. */
    readonly moves: StoreMoves;
    /** A store's backups (old copies, stores kept at removal), and what happens to a store when its instance is removed. */
    readonly storeBackups: StoreBackups;
  };
  readonly execution: {
    readonly runs: RunService; readonly agents: AgentLoop; readonly llm: LlmGateway; readonly limits: LimitResolver; readonly ledger: Ledger;
    readonly policies: PolicyEngine; readonly handlers: HandlerAnswers; readonly providers: ProviderService;
    /** Chat compaction (`execution/compaction.ts`). */
    readonly compaction: HubCompactor;
    /** Status words a model writes for outside actions such as MCP tools (`execution/action-messages.ts`). */
    readonly actionMessages: ActionMessages;
    /** Holding and resuming the run and model-call queues (several hubs on one queue). */
    readonly intake: Intake;
    /** Moving work between hubs during an update (absent in tests that build a hub by hand). */
    readonly handover?: ExecutionHandover;
    /** The model pools (instances of one model sharing its calls) and the model-call queue's depth per model. */
    readonly pools: ModelPoolService;
    /** The model data the hub AI is built with: the installed list with the daily-pulled one over it (`models/sync.ts`). */
    readonly modelCatalog: ModelCatalog;
    /** Which model a call uses, and a chat's next model with where it comes from (absent in tests that build a hub by hand). */
    readonly models?: Pick<ModelResolver, 'resolve' | 'explain'>;
  };
  readonly chat: {
    readonly sessions: SessionService; readonly turns: TurnService; readonly reply: ReplyRule; readonly enrich: MessageEnricher;
    readonly state: StateService; readonly deliveries: DeliveryService; readonly undo: UndoService; readonly mentions: MentionService;
    readonly presence: PresenceTracker; readonly notifications: NotificationService; readonly approvers: ApproverDirectory;
    readonly suggestions: SuggestionDecider;
    /** A/B compare: a message answered by several variants of the chat's settings, one chosen. */
    readonly compare: CompareService;
    /** Subagents (`hub/subagent`): a run hands a piece of work to a fresh chat agent in a hidden chat of its own. */
    readonly subagents: Pick<StoreSubagentService, 'start' | 'startPlanAgent' | 'existing' | 'resume' | 'stopped' | 'carryOn' | 'tell'>;
  };
  readonly index: {
    readonly embedders: Embedders; readonly indexer: Indexer; readonly search: Search; readonly suggest: Suggester;
    /** Where images are embedded (admins). */
    readonly images: ImageEmbeddingSettings;
    /** Which embedders the index uses, the served space and the pools (admins). */
    readonly choices: EmbedderSettings;
  };
  readonly api: { readonly auth: Authenticator; readonly content: ContentStore; readonly push: PushService; readonly relay: EventRelay; readonly secrets: SecretVault;
    /** Build 8: the hub's display name. */
    readonly identity: HubIdentityService;
    /** Sign-ins finished at an identity provider, waiting for their browser to redeem them. */
    readonly handoffs: SignInHandoffs;
    /** One-tap phone sign-in links an admin made, waiting to be used once. */
    readonly phoneSignIns: PhoneSignIns;
    /** HTTPS on the hub's port: the switch and the certificate. */
    readonly https: HubHttps;
    /** The ways people sign in and are provisioned (`api/identity-providers.ts`): `password`, and extensions'. */
    readonly signIns: IdentityProviders;
  };
  // build 2
  readonly contextor: ContextorServices;
  readonly resources: ResourceServices;
  readonly mcp: McpServices;
  readonly metrics: MetricsServices;
  readonly models: ModelServices;
  // build 4
  /** Who may see and use each system, fn, context item, resource root and connection. */
  readonly access: AccessService;
  /** Per-person connections to the systems that act as a person. */
  readonly connections: ConnectionService;
  // build 5
  /** Fns and context search, fn examples and facts, the chat fn mode gate, and browser logs. */
  readonly fns: FnsServices;
  // build 8
  /** The data system: records of stored types. */
  readonly data: DataService;
  /** The Vault: named, typed values any fn can need, admins protect, and the guard that masks secret values everywhere. */
  readonly vault: VaultService;
  /** The hub's heavy work on worker processes, the admin's switch for it, and the event loop's numbers. */
  readonly workers: WorkersServices;
  /** Hub events: the ordered log, its catalog and switches, durable consumers, audiences, rate caps and retention. */
  readonly events: EventsServices;
}

/** The updown component names, in start order. The lifecycle is typed by them, so a misspelt name or dependency cannot compile. */
export const COMPONENTS = {
  log: 'log',
  store: 'store',
  plugins: 'plugins',
  work: 'work',
  http: 'http',
  links: 'links',
  installed: 'installed',
} as const;

/** A lifecycle component's name. */
export type ComponentName = (typeof COMPONENTS)[keyof typeof COMPONENTS];

/** What a module does at a lifecycle component: `up` on start, `pre` first on stop (drain), `post` last (close). */
export interface StageHooks {
  up?(): Promise<void>;
  pre?(): Promise<void>;
  post?(): Promise<void>;
}

/** The modules other lanes build; boot builds the base services and the api module itself. */
export type ModuleKey = 'catalog' | 'link' | 'execution' | 'chat' | 'index' | 'contextor' | 'resources' | 'mcp' | 'metrics' | 'models' | 'access' | 'connections' | 'fns' | 'data' | 'vault' | 'workers' | 'events';

/** What building a module gives the hub. */
export interface ModuleBuild<T> {
  readonly services: T;
  /** Work the module does as the hub starts and stops (`work`: queues; `links`: connections; `installed`: systems). */
  readonly hooks?: Partial<Record<Exclude<ComponentName, 'log' | 'store' | 'plugins' | 'http'>, StageHooks>>;
  /** The ayepi plugins it serves on the system link (`hubLinkSpec`), installed in this order. */
  readonly linkPlugins?: readonly AnyPlugin[];
}

/** What a module factory gets. */
export interface ModuleContext {
  /** Every service. A module reads others lazily (inside its methods), never while it is being built. */
  readonly hub: HubServices;
  /** The typed callers of connected systems (`systemLinkSpec`), shared by the link server and the link module. */
  readonly peers: Peers<SystemLinkSpec>;
  /** The hub's own actor (the author of hub notes, the owner of hub secrets). */
  readonly hubActor: ActorId;
  /** Signs the HTTP tokens linked systems get in their welcome (the hub JWT secret). */
  readonly systemTokens: SystemTokens;
  /** The vault's guard, made before the logger and the store so both mask with it from the start; the vault module makes its own without one. */
  readonly vaultGuard?: VaultGuard;
  /** The model-call hooks extensions added (`execution/model-hooks.ts`); only the built-ins when absent. */
  readonly modelHooks?: ModelCallHooks;
  /** Extensions' default models per person (`execution/model-defaults.ts`); none when absent. */
  readonly modelDefaults?: ModelDefaults;
  /** The job queue backend's ports (`FNLOOM_QUEUE`, `execution/queue-backends.ts`); the store's own when absent. */
  readonly jobQueue?: AyepiPorts;
  /**
   * The hub fns extensions add (`extensions/hub-fns.ts`): the catalog imports their declarations with the hub's own
   * contract, and execution implements them beside the hub's own fns. None when absent.
   */
  readonly extensionFns?: Pick<ExtensionHubFns, 'decls' | 'register'>;
  /** This hub among the hubs on the same data (`updates/ownership.ts`): runs carry its boot; absent: one hub (tests). */
  readonly hubHost?: (RunHosts & { alive(boot: string): Promise<boolean>; readonly lease: number }) | undefined;
  /** Events other hubs on the same data published (`bus/relay.ts`); absent: one hub. */
  readonly remoteBus?: Pick<EventBus, 'subscribe'> | undefined;
}

/** Builds one module. Synchronous: anything slow goes in its hooks. */
export type ModuleFactory<K extends ModuleKey> = (context: ModuleContext) => ModuleBuild<HubServices[K]>;

/** A factory per module, and how to open the store. */
export type HubModules = { readonly [K in ModuleKey]: ModuleFactory<K> } & { readonly store: StoreFactory };

/** A running hub. */
export interface RunningHub {
  readonly services: HubServices;
  /** The port it listens on (the real one, if 0 was asked for). */
  readonly port: number;
  /** The base URL it answers on, on this machine. */
  readonly url: string;
  /** What the extensions added: who loaded, the scheduled jobs, the marketplace sources, the model-call hooks and default models. */
  readonly extensions: {
    readonly loaded: readonly LoadedExtension[];
    readonly jobs: JobScheduler;
    readonly marketplace: Marketplace;
    readonly modelHooks: ModelCallHooks;
    readonly modelDefaults: ModelDefaults;
  };
  /** This hub process's boot id (its runs carry it, `updates/ownership.ts`). */
  readonly boot: string;
  /**
   * Taking work. `hold` stops claiming scheduled job firings and leasing runs and model calls at once (another hub on
   * the same data takes them; what runs here finishes); `resume` takes work again. A stop holds first.
   */
  readonly intake: Intake;
  stop(): Promise<void>;
}

/** How to start a hub. Tests pass module fakes, a `:memory:` store, a fixed clock. */
export interface StartOptions {
  readonly modules: HubModules;
  readonly settings?: HubSettings;
  readonly clock?: () => number;
  /** Use this logger instead of making one (tests). */
  readonly log?: Logger;
  /** Listen on this port instead of `FNLOOM_PORT` (0: any free port). */
  readonly port?: number;
  /** Handle SIGINT / SIGTERM / SIGBREAK (the process entry does; tests don't). */
  readonly signals?: boolean;
  /** The extensions loaded from `FNLOOM_EXTENSIONS` (`extensions/load.ts`), with their capabilities; none when absent. */
  readonly extensions?: HubExtensions;
  /** Given the hub's intake before any work starts (a parent's hold sent during start applies at once). */
  readonly onIntake?: (intake: Intake) => void;
}

/** Start a hub. */
export type StartHub = (options: StartOptions) => Promise<RunningHub>;
