/**
 * The admin area's root store: one of each admin store, sharing the actor directory, built from the admin callers,
 * the chat's inspection callers (runs, LLM calls and resources open with them) and the live channels. `start` follows
 * the user channel while an admin page is open.
 */
import { AutoPairStore } from './auto-pair.ts';
import { SuggestionsStore } from './suggestions.ts';
import { ClassifierStore } from './classifier.ts';
import { ZdrStore } from './zdr.ts';
import { ModelsSyncStore } from './models-sync.ts';
import { WorkersStore } from './workers.ts';
import { ImageEmbeddingStore } from './images.ts';
import { EmbedderStore } from './embedders.ts';
import { LocalSearchStore } from './local-search.ts';
import type { UserEvents } from '../../api/notifications.ts';
import type { ChatApi, FileSender } from '../../chat/api.ts';
import type { McpProbe } from '../probe.ts';
import type { AdminApi, SystemLogEvents } from '../api.ts';
import { ActorsDirectory } from './actors.ts';
import { ApprovalDesk } from '../../chat/state/approvals.ts';
import type { FnRecord, ListQuery, ModelListRow } from '@fnloom/core';
import { Paged } from '../../state/loaded.ts';
import { BROWSER_PAGE, llmBrowser, modelCallsBrowser, resourcesBrowser, runsBrowser, type LlmBrowser, type ModelCallsBrowser, type ResourcesBrowser, type RunsBrowser } from './browsers.ts';
import { FnStore } from './fn.ts';
import { InjectedStore } from './injected.ts';
import { InstanceStore } from './instance.ts';
import { InstancePartsStore } from './instance-parts.ts';
import { McpStore, McpsStore } from './mcps.ts';
import { PackagesStore } from './packages.ts';
import { StorageStore } from './storage.ts';
import { PairingPageStore } from './pairing.ts';
import { LimitsStore } from './limits.ts';
import { ModelsStore } from './models.ts';
import { PoliciesStore } from './policies.ts';
import { SignInLimitsStore } from './sign-in-limits.ts';
import { DataQueryStore } from './data-query.ts';
import { SignInAppsStore } from './sign-in-apps.ts';
import { ChatSuggestionsStore } from './chat-suggestions.ts';
import { ModelWaitStore } from './model-wait.ts';
import { ModelRolesStore } from './roles.ts';
import { ActorSettingsStore } from './settings.ts';
import { ReviewStore } from './review.ts';
import { SystemStore } from './system.ts';
import { SystemPartsStore } from './system-parts.ts';
import { SystemsStore } from './systems.ts';

/** What the admin stores are built from. */
export interface AdminDeps {
  readonly api: AdminApi;
  readonly chat: Pick<ChatApi, 'run' | 'llmCall' | 'resource' | 'background' | 'undoTurn' | 'types' | 'approvals' | 'approve'>;
  readonly userEvents: UserEvents;
  readonly systemLogs: SystemLogEvents;
  /** Sends package zips and data exports to the hub's presigned upload. */
  readonly sender: FileSender;
  /** Tries a hub MCP from the browser (its tools, with its secret). */
  readonly probe: McpProbe;
}

/** Every admin store. */
export class AdminStore {
  /** Sending a system's config actions from its config page (`config-component.ts`). */
  readonly configActions: Pick<AdminApi, 'configAction'>;
  readonly actors: ActorsDirectory;
  readonly systems: SystemsStore;
  readonly system: SystemStore;
  /** The open system's context and types. */
  readonly systemParts: SystemPartsStore;
  /** The open system's review: its stage, what it declares, what is off, what waits, and its refusals (build 7). */
  readonly review: ReviewStore;
  readonly models: ModelsStore;
  readonly roles: ModelRolesStore;
  readonly limits: LimitsStore;
  readonly policies: PoliciesStore;
  readonly settings: ActorSettingsStore;
  readonly runs: RunsBrowser;
  /** The approvals of runs opened in the runs browser, answered from the run's panel. */
  readonly runApprovals: ApprovalDesk;
  readonly llm: LlmBrowser;
  readonly modelCalls: ModelCallsBrowser;
  readonly fn: FnStore;
  /** What is injected into the agent the fn page or modal shows (its Injected tab). */
  readonly injected: InjectedStore;
  /** One context item's injections in every agent it reaches (its page); apart, so the fn modal can open over it. */
  readonly itemInjected: InjectedStore;
  readonly instance: InstanceStore;
  /** What an instance owns: its fns, types and the changes its system proposed. */
  readonly instanceParts: InstancePartsStore;
  readonly packages: PackagesStore;
  /** The Storage panel's store (one instance's own SQL store). */
  readonly storage: StorageStore;
  readonly mcps: McpsStore;
  readonly mcp: McpStore;
  readonly pairing: PairingPageStore;
  readonly resources: ResourcesBrowser;
  /** Every fn of every system with its stats, for the fns catalogue. */
  readonly fns: Paged<FnRecord, ListQuery>;
  /** Every model the providers offer, with the roles each fills, for Models › Models. */
  readonly modelList: Paged<ModelListRow, ListQuery>;
  /** The decision model for suggestions. */
  readonly suggestions: SuggestionsStore;
  /** The model a chat in auto mode asks about calls that write or delete. */
  readonly classifier: ClassifierStore;
  readonly zdr: ZdrStore;
  /** The daily model list from fnloom.com. */
  readonly modelsSync: ModelsSyncStore;
  /** The hub's workers and how responsive it is. */
  readonly workers: WorkersStore;
  /** Where the index embeds pictures. */
  readonly images: ImageEmbeddingStore;
  /** The index's embedders: the pair, the spaces and the pools. */
  readonly embedder: EmbedderStore;
  /** The Ollama system added and approved, the first part of setting up local search. */
  readonly localSearch: LocalSearchStore;
  /** A system's auto pair secrets. */
  readonly autoPairs: AutoPairStore;
  /** How many password sign-ins the hub takes, and the proxies in front of it. */
  readonly signInLimits: SignInLimitsStore;
  /** Admin › Limits › Data query. */
  readonly dataQuery: DataQueryStore;
  /** How sign-ins to well-known providers are made (Settings › Hub). */
  readonly signInApps: SignInAppsStore;
  /** Chat suggestions after an agent's turn (Settings › Hub). */
  readonly chatSuggestions: ChatSuggestionsStore;
  readonly modelWait: ModelWaitStore;

  constructor(deps: AdminDeps) {
    const { api } = deps;
    this.configActions = { configAction: api.configAction };
    this.actors = new ActorsDirectory(api);
    this.systems = new SystemsStore(api, deps.userEvents);
    this.system = new SystemStore(api, deps.userEvents, deps.systemLogs);
    this.systemParts = new SystemPartsStore(api);
    this.review = new ReviewStore(api);
    this.models = new ModelsStore(api);
    this.roles = new ModelRolesStore(api);
    this.limits = new LimitsStore(api);
    this.policies = new PoliciesStore(api);
    this.settings = new ActorSettingsStore(api);
    this.runs = runsBrowser(api, deps.chat);
    this.runApprovals = new ApprovalDesk(deps.chat);
    this.llm = llmBrowser(api, deps.chat);
    this.modelCalls = modelCallsBrowser(api, deps.chat);
    this.fn = new FnStore(api, deps.userEvents);
    this.injected = new InjectedStore(api);
    this.itemInjected = new InjectedStore(api);
    this.instance = new InstanceStore(api, deps.userEvents);
    this.instanceParts = new InstancePartsStore(api, deps.chat);
    this.packages = new PackagesStore(api, deps.sender);
    this.storage = new StorageStore(api);
    this.mcps = new McpsStore(api);
    this.mcp = new McpStore(api, deps.probe);
    this.pairing = new PairingPageStore(api, deps.userEvents);
    this.resources = resourcesBrowser(api, deps.chat);
    this.suggestions = new SuggestionsStore(api);
    this.classifier = new ClassifierStore(api);
    this.zdr = new ZdrStore(api);
    this.modelsSync = new ModelsSyncStore(api);
    this.workers = new WorkersStore(api);
    this.images = new ImageEmbeddingStore(api);
    this.embedder = new EmbedderStore(api);
    this.localSearch = new LocalSearchStore(api);
    this.autoPairs = new AutoPairStore(api);
    this.signInLimits = new SignInLimitsStore(api);
    this.dataQuery = new DataQueryStore(api);
    this.signInApps = new SignInAppsStore(api);
    this.chatSuggestions = new ChatSuggestionsStore(api);
    this.modelWait = new ModelWaitStore(api);
    this.fns = new Paged({
      fetch: (query, cursor, limit) => api.fns.call({ ...query, limit, ...(cursor === undefined ? {} : { cursor }) }),
      key: (fn) => fn.name,
      failure: "Couldn't load the fns.",
      limit: BROWSER_PAGE,
    }, {});
    this.modelList = new Paged({
      fetch: (query, cursor, limit) => api.modelList.call({ ...query, limit, ...(cursor === undefined ? {} : { cursor }) }),
      key: (model) => `${model.provider} ${model.id}`,
      failure: "Couldn't load the models.",
      limit: BROWSER_PAGE,
    }, {});
  }

  /** Follow live changes and fetch what the nav counts. */
  start(): void {
    this.systems.start();
    if (this.systems.pairings.value.value === undefined) { void this.systems.load(true); }
  }

  stop(): void {
    this.systems.stop();
    this.system.close();
  }
}
