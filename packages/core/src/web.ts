/**
 * The web API: what the browser calls on the hub (HTTP and the browser's WebSocket), and the realtime events it
 * receives. The slices (`authSlice`, `chatSlice`, ...) are the source of truth, one per hub plugin; `hubWebSpec` joins
 * them with `mergeSpecs`, so a name used by two slices does not compile. The hub serves each slice and the Vue app calls
 * `hubWebSpec` through ayepi client callers built from its manifest.
 */
import { bearerAuth } from '@ayepi/auth';
import { mergeSpecs, middleware, spec, use, type MergedSpec } from '@ayepi/core';
import { telemetry } from '@ayepi/otel';
import { z } from 'zod';
import { BudgetView, HubWorkSpend, IndexStatus, LlmSummary, ModelInfo, OutputLine, RuleRef, SettingView, SystemLogsQuery } from './admin.ts';
import { MentionHover, MentionOption, ImportReport, SuggestionScore } from './manifest.ts';
import {
  ActorId, ActorKind, ApprovalId, AuthSessionId, AutoPairId, ConnectionId, DeliveryId, Duration, HubMcpId, McpSecretId, ProviderId, HandlerCallId, InstanceName, InstanceRef, Json, LlmInteractionId, MessageId,
  ModelCallId, PageRequest, PairingId, Priority, QualifiedName, RunId, SessionId, SystemName, Timestamp, TurnId, page,
} from './primitives.ts';
import { HttpUrl, OutsideImages, OutsideImagesView, SecureBaseUrl } from './urls.ts';
import { ChatSuggestionsSetting, ChatSuggestionsView } from './chat-suggestions.ts';
import { ModelWaitSetting, ModelWaitView } from './model-wait.ts';
import { AnswerNotice, NoticeAnswered, NoticeReplyView, NotifyMePerson, NotifyMePersonView, NotifyMeSettings, NotifyMeSettingsView, RespondNotice } from './notify-me.ts';
import { AnswerModels, AnswerModelsQuery, ChatModelView, ModelVisibility, ModelVisibilityView } from './model-visibility.ts';
import { HttpsView, PhoneSignInMade } from './https.ts';
import { ChangeLimitBody, ChangeLimitResult, LimitSettings, LimitSettingsView, RequestLimitBody } from './limits.ts';
import { SubagentView } from './subagent.ts';
import { UpdateNotesQuery, UpdateNotesView, UpdateSettings, UpdatesView, UpdateStatus } from './update-control.ts';
import { HubBackupsView, MakeHubBackup } from './backups.ts';
import { CapabilitiesView, ExtensionView } from './capabilities.ts';
import { HubLicenseView, LicenseReleasesView } from './hub-license.ts';
import { MarketplaceInstallRequest, MarketplaceReview, MarketplaceReviewRequest, MarketplaceSearchView } from './marketplace.ts';
import { MarketplaceDetailsRequest, MarketplaceDetailsView } from './marketplace-details.ts';
import { ZdrSetting, ZdrView } from './zdr.ts';
import { EventCatalogQuery, EventConsumerRecord, EventCounts, EventCountsQuery, EventDetail, EventGet, EventLogItem, EventLogPage, EventLogQuery, EventSearchPage, EventSearchQuery, EventsHubSettings, EventsHubSettingsView, EventTailParams, EventTypeRecord, EventTypeRow, SetConsumerPersonal, SetEventSettings, SetSystemEvents, HookRules } from './events.ts';
import { WebhookCreate, WebhookEndpoint, WebhookId, WebhookMade, WebhookRules, WebhookUpdate } from './webhooks.ts';
import { ModelsSyncSetting, ModelsSyncView } from './models-sync.ts';
import { RemoteWorkerId, WorkerPoolName, WorkerTokenId, WorkerTokenInput, WorkerTokenMade, WorkersSetting, WorkersView } from './workers.ts';
import { ReadWant, ResourceRead, ResourceRoot, ResourceStat, ResourceUri, ContentRef } from './resources.ts';
import { ClientInfo, RunUpdate } from './run.ts';
import { LlmFnSaved, LlmFnSpec, LlmFnTry, LlmFnTryArgs, RunTranscript } from './llm-fns.ts';
import { CompareChoose, CompareStart, CompareView } from './compare.ts';
import { Actor, ActorSetting, Approval, PlaceChange, Remember, UserView, type AccessClaims } from './records/actors.ts';
import { BranchStart, ChatAccess, ChatCapabilities, ChatMessage, HoldAction, NotifyChoice, OutgoingPart, Presence, Session, SessionControlAction, SessionControls, INSTANCE_DESCRIPTION_MAX, SessionFolder, SessionInstancesPatch, SessionPerson, SessionSummary } from './records/chat.ts';
import { Compaction, CompactionCheck, CompactionSettings, CompactionsView, ResolvedCompaction } from './records/compaction.ts';
import { ChatViewPrefs } from './records/chat-view.ts';
import { ChatExportArgs, ChatExportFile, ChatImportArgs, ChatImportResult, ChatsExportArgs, ChatsExported } from './chat-transfer.ts';
import { ChatPolicyView, ChatSettingsPolicy, ChatSettingsPolicyView } from './chat-policy.ts';
import { ActionMessagesSettings, ActionMessagesView, ActionTemplateProblem, ActionTemplates, ActionTemplatesView } from './action-messages.ts';
import { ModelChoice } from './llm.ts';
import { StreamedCite } from './records/citations.ts';
import { Notification, PushSubscription, ResourceRecord } from './records/content.ts';
import { DeliveryView, HandlerCall, LlmInteraction, Run, RunControlAnswer, RunControls, StateFieldValue, TreeNode, UndoReport } from './records/runs.ts';
import { BudgetRule, ModelCategory, PriorityRule, ProviderKind, providerVariants, ResolvedLimits } from './records/spend.ts';
import { ContextRecord, FnRecord, FnStats, InstallRequestSource, InstanceMode, PairingRequest, SystemEnabled, SystemRecord, SystemStatus, TypeDefinitions } from './records/systems.ts';
import { Policy } from './records/actors.ts';
import { ContextFromResourceArgs, ContextFromResourceResult, ContextLink, DeclarableRelation, LinkTarget, RememberArgs, UpdateMemoryArgs } from './context-graph.ts';
import {
  ContextMergeArgs, ContextMergeResult, ContextMetadataView, ContextNotDuplicateArgs, ContextReextractArgs, ContextReextractResult, ContextReviewPage, ContextReviewQuery,
  ContextStatusArgs, ContextStatusResult, NewContextStatus, NewContextStatusView,
} from './context-questions.ts';
import { ContextAnswerArgs, ContextAnswerResult, ContextPlanGetArgs, ContextPlanRef, ContextPlansPage, ContextPlansQuery, ContextPlanView } from './context-plan.ts';
import { PlanAgentView, PlanResearchChoices, SetPlanAgentArgs } from './plan-research.ts';
import { PlanNotesView } from './plan-knobs.ts';
import { ContextTrace, ContextTraceArgs, ContextTraceId, ContextTracesPage, ContextTracesQuery, TraceStep } from './context-trace.ts';
import {
  ContextActivityQuery, ContextActivityView, ContextCostsQuery, ContextCostsView, ContextDatasetArgs, ContextDatasetResult, ContextFeedbackArgs, ContextFeedbackId, ContextFeedbackPage,
  ContextFeedbackQuery, ContextFeedbackResult, ContextHealthView, ContextScopeQuery, ContextTestId, ContextTestRecord, ContextTestSaveArgs, ContextTestsRunArgs, ContextTestsView,
  ContextUsageQuery, ContextUsageView, ContributorsQuery, ContributorsView, ContextBudgetSetArgs, ContextBudgetClearArgs, ContextBudgetResult, ContextPagePrefs,
} from './context-insight.ts';
import {
  ContextBulkResult, ContextDecideArgs, ContextDecideResult, ContextEditArgs, ContextExportArgs, ContextExportResult, ContextGroupAddArgs, ContextGroupDeleteArgs, ContextGroupDeleted, ContextGroupRemoveArgs, ContextGroupSwitchArgs, ContextGroupsQuery,
  ContextGroupTree, ContextGroupUpdateArgs, ContextGroupView, ContextHistoryPage, ContextHistoryQuery, ContextImportArgs, ContextImportResult, ContextMoveArgs, ContextOwnerSetArgs,
  ContextProposalsPage, ContextProposalsQuery, ContextRevertArgs, ContextSweepArgs, ContextWriteResult, ForgetResult, RememberResult, SweepSummary,
} from './context-owners.ts';
import {
  ContextSourceAddArgs, ContextSourceId, ContextSourceRemoveArgs, ContextSourceRemoved, ContextSourcesQuery, ContextSourceUpdateArgs, ContextSourceUpdated, ContextSourceView, SourceAuditPage,
  SourceAuditQuery, SourceChange, SourceDecideArgs, SourceDecideResult, SourceFileReadyArgs, SourceFileRecord, SourceFilesPage, SourceFilesQuery, SourceKindInfo, SourceListPageArgs,
  SourceListPageResult, SourceListPreviewArgs, SourcePauseArgs, SourcePreview, SourcePauseResult, SourceReevaluateArgs, SourceReevaluateResult, SourceReleaseArgs, SourceRollbackArgs, SourceRollbackResult, SourceSyncArgs,
  SourceLocation, SourceSyncsPage, SourceSyncsQuery, SourceSyncStarted, SourceWanted, SourceWantedArgs,
} from './context-sources.ts';
import { SourceKind } from './source-kinds.ts';
import { SourceChoice } from './source-systems.ts';
import { ConnectProvider, SignInAppCheck, SignInAppCheckInput, SignInAppInput, SignInAppView } from './connect-providers.ts';
import { ContextGroupId } from './context-owners.ts';
import { FnMetrics, FnMetricsDay, FnMetricsQuery } from './metrics.ts';
import { DictationAudio, DictationHeard, ModelCall, ModelRole, ModelRoleView, RoleChoice } from './model-calls.ts';
import { ConfigSecrets } from './config-secrets.ts';
import { ChatFnMode, ChatModeType, ModelLimits, ModelLimitsView, PromptPreview, PromptPreviewQuery, SelectionReport } from './modes.ts';
import { AddInstance, InstanceRecord } from './package.ts';
import { FormOffer, FormRecord, ResourceFacet, ResourceImportArgs, ResourceQuery, ResourceReadArgs, ResourceReadResult } from './resource-forms.ts';
import { HubMcpInput, HubMcpView, McpRules, McpScopePreview, McpSecretLabel, McpSessionSecretView, McpSessionView } from './records/mcps.ts';
import { FormKind } from './resources.ts';
import { FieldValueOption, ListQuery, ListValuesQuery, QueryFnArgs, QueryFnResult } from './query.ts';
import { SearchDecisionsView, SetSearchDecision, SuggestDecision, SuggestDecisionView, SuggestionRecord } from './suggestions.ts';
import { ImageEmbedding, ImageEmbeddingView } from './image-embeddings.ts';
import { EmbedderChoice, EmbedderView } from './embedders.ts';
import { ModelPoolView } from './model-pools.ts';
import { AutoPairChoice, AutoPairView } from './auto-pair.ts';
import { AccessInfo, AccessTarget, AccessView, Sharing } from './access.ts';
import { ChatGPTPlanView, ChatGPTSignInStart, ChatGPTSignInStatus } from './chatgpt-plan.ts';
import { CodeSignIn, CodeSignInStatus, ConnectionChange, ConnectionSource, ConnectionView, ConnectKey, ConnectPage, SourceSignIn } from './connections.ts';
import { PickOption, PickQuery } from './pickers.ts';
import { CalendarEntries, CalendarEntriesQuery } from './calendar.ts';
import { RequestEstimate, RequestEstimateQuery, RequestWarning, RequestWarningView } from './request-warning.ts';
import { RecordsQuerySettings, RecordsQuerySettingsView } from './records-query.ts';
import { SessionCost, SpendingVisibility, SpendingVisibilityView, SpendPeriod, SpendQuery, SpendReport } from './spending.ts';
import { ToolUsageQuery, ToolUsageReport } from './tool-costs.ts';
import { AutoClassifier, AutoClassifierView, ClientLogBatch, ClientLogReceipt, ContextListPage, ContextListSearch, FnExamplesPage, FnExamplesQuery, FnFacts, FnSearchPage, FnSearchQuery } from './fn-facts.ts';
import { ContributionView } from './registries.ts';
import { PageInstance, SystemPageView } from './system-pages.ts';
import { SystemParts, SystemPartsQuery } from './system-parts.ts';
import { InjectionsPage, InjectionView, SetInjection } from './records/injections.ts';
import { GoLiveRequest, ItemSection, RefusalPage, RefusalQuery, ReviewDecided, ReviewDecision, SystemReview, TestCallRequest } from './lifecycle.ts';
import { SystemStage } from './grants.ts';
import { GraphPage, GraphQuery } from './graph.ts';
import { HubIdentity, HubTimeZoneView, SetHubName, SetHubTimeZone } from './identity.ts';
import { VaultClear, VaultDeclare, VaultEntryView, VaultHostDecide, VaultList, VaultListQuery, VaultName, VaultNeedState, VaultSet, VaultShare, VaultTarget, VaultUsesPage, VaultUsesQuery } from './vault.ts';
import { DevicesSignedOut, PasswordChange, PasswordChanged, PersonView, ProxyTrust, SIGN_IN_HANDOFF_COOKIE, SignedInDevice, SignInLimits, SignInOption } from './sign-in.ts';
import { ItemVersionsPage, ItemVersionsQuery } from './versions.ts';
import { DataRecord, DataSetPage, DataSetQuery, RecordGet, RecordPage, RecordQuery, RecordRemove, RecordSave, RecordTableQuery, RecordUpdate, RecordVersionsPage, RecordVersionsQuery } from './data.ts';
import { ExportQuery, ReadFnArgs, RowActionsQuery, RowActionOption } from './tables.ts';
import { ResultTable } from './registries.ts';
import { GuideFacts, GuideProgress } from './guide.ts';
import { ModelListRow } from './model-list.ts';
import { StoreBackup, StoreBackupId, StoreDecl, StoreMove, StoreMoveAnswer, StoreMoveRuns, StorePlacementInput, StoreView } from './stores.ts';

// ─── Middleware defs (bound once, in the hub's api module) ────────────────────

/** Request telemetry: first in every chain. */
export const tel = telemetry();
/** The signed-in user, from a bearer access token (`?access_token=` over the WebSocket). */
export const hubAuth = bearerAuth<AccessClaims, UserView>();
/** Refuses anyone who isn't an admin. Requires `hubAuth`. */
export const adminOnly = middleware('adminOnly', { requires: [hubAuth] });

// ─── Shapes only the web API uses ─────────────────────────────────────────────

/** A signed-in browser's tokens. `expiresIn` is ms until the access token expires. */
export const Tokens = z.object({ access: z.string(), refresh: z.string(), expiresIn: Duration, user: UserView });
export type Tokens = z.infer<typeof Tokens>;

/** Whether the hub still needs its admin account made. */
export const SetupState = HubIdentity.pick({ name: true, version: true }).extend({
  needsAdmin: z.boolean(),
  /** The other ways to sign in the sign-in page offers a button for (identity providers an extension adds), in order. */
  signInOptions: z.array(SignInOption),
});
export type SetupState = z.infer<typeof SetupState>;

/** A suggestion for the message being written: fns and context that match it by meaning. */
export const Suggestion = z.object({
  kind: z.enum(['fn', 'context']),
  name: QualifiedName,
  description: z.string(),
  score: SuggestionScore,
  why: z.string().optional(),
});
export type Suggestion = z.infer<typeof Suggestion>;

/** A provider as an admin enters it: like `ProviderConfig`, but with the key itself. */
export const ProviderInput = providerVariants(z.string().min(1), z.string().min(1).optional());
export type ProviderInput = z.infer<typeof ProviderInput>;

/**
 * A provider as an admin saves or tests it (`configureProvider`, `testProvider`): like `ProviderInput`, but a key field
 * left out keeps the key saved for that provider (an edit; a test uses the saved key in memory). A provider with no saved
 * key, and Bedrock switching how it signs in, need their keys typed.
 */
export const ProviderEdit = providerVariants(z.string().min(1).optional(), z.string().min(1).optional());
export type ProviderEdit = z.infer<typeof ProviderEdit>;

/**
 * A saved provider as an admin sees it (to edit it): every field as saved, each key field replaced by the key's last
 * four characters (empty when the key can't be read). The keys themselves never leave the hub.
 */
export const ProviderSettings = providerVariants(z.string().max(4), z.string().max(4).optional());
export type ProviderSettings = z.infer<typeof ProviderSettings>;

/** A configured provider in the admin's list: its kind, how many models it offers, and its settings (keys as their last four). */
export const ProviderView = z.object({ id: ProviderId, provider: ProviderKind, models: z.number().int(), settings: ProviderSettings });
export type ProviderView = z.infer<typeof ProviderView>;

/**
 * Why a provider test failed: its key or login was refused (`credentials`), it signed in but may not use the models
 * (`access`), the region is wrong or has no Bedrock (`region`), nothing answered at its address (`unreachable`, such as
 * an Ollama that isn't running), no answer in time (`timeout`), or something else (`other`).
 */
export const ProviderTestProblem = z.enum(['credentials', 'access', 'region', 'unreachable', 'timeout', 'other']);
export type ProviderTestProblem = z.infer<typeof ProviderTestProblem>;

/** A provider test's result: `ok` with how many models it can see, or why not; `message` says either in plain words. */
export const ProviderTestResult = z.object({
  ok: z.boolean(),
  models: z.number().int().min(0).optional(),
  problem: ProviderTestProblem.optional(),
  message: z.string(),
});
export type ProviderTestResult = z.infer<typeof ProviderTestResult>;

/**
 * A fn the signed-in person saved (an llm fn, a code fn, an api fn, a query, a form), for their My fns page: its name,
 * kind and description, who may use it, whether it can run now (and why not), and when it last changed.
 */
export const MyFn = z.object({
  name: QualifiedName,
  system: SystemName,
  kind: z.string(),
  description: z.string(),
  visibility: Sharing.shape.visibility,
  available: z.boolean(),
  /** Why it can't run now, in the hub's words, when it can't. */
  blocked: z.string().optional(),
  updatedAt: Timestamp,
});
export type MyFn = z.infer<typeof MyFn>;

/** A model category as everyone may see it (the llm fn editor's picker): its name, what it is for, and its models in order. */
export const ModelCategoryView = ModelCategory.pick({ name: true, description: true, models: true });
export type ModelCategoryView = z.infer<typeof ModelCategoryView>;

/** What waits on a person in a session, so a reload shows it again. */
export const Waiting = z.object({ approvals: z.array(Approval), handlers: z.array(HandlerCall) });
export type Waiting = z.infer<typeof Waiting>;

/** An instance as the admin pages show it: without its public key. */
export const InstanceView = InstanceRecord.omit({ publicKey: true });
export type InstanceView = z.infer<typeof InstanceView>;

/**
 * How much a system has, each counted in the hub's database: its fns, context items, named types (its instances' too),
 * other parts (kinds, `/commands`, providers, examples, …: `SystemParts` without its live resource roots), instances
 * (not removed), the changes waiting in its review, and the calls the hub refused it.
 */
export const SystemCounts = z.object({
  fns: z.number().int().min(0),
  context: z.number().int().min(0),
  types: z.number().int().min(0),
  parts: z.number().int().min(0),
  instances: z.number().int().min(0),
  pending: z.number().int().min(0),
  refusals: z.number().int().min(0),
});
export type SystemCounts = z.infer<typeof SystemCounts>;

/**
 * A system as the admin pages show it: the system, every instance, and for pages that show one copy, its default
 * instance's key, config, process and last sighting (`keyFingerprint` is blank for a system with no instance).
 */
export const SystemView = SystemRecord.omit({ keyFingerprint: true, publicKey: true, config: true, pairedAt: true, pairedBy: true, lastSeenAt: true, address: true, instances: true })
  .extend(InstanceRecord.pick({ keyFingerprint: true, config: true, installed: true, host: true, pairedAt: true, pairedBy: true, lastSeenAt: true, address: true }).shape)
  .extend({
    counts: SystemCounts,
    /** One instance (`main`, shown on the system's own page) or a fleet; a system none of whose instances said is a fleet. */
    instanceMode: InstanceMode,
    needsConfig: z.boolean(),
    configType: Json.optional(),
    /** Its config's secret fields (`Manifest.configSecrets`): drawn as password inputs. */
    configSecrets: ConfigSecrets.optional(),
    /** Its own SQL store, as its contract declares it (`Manifest.store`): the system page then has a Storage tab. */
    store: StoreDecl.optional(),
    instances: z.array(InstanceView),
  });
export type SystemView = z.infer<typeof SystemView>;

// ─── Events ───────────────────────────────────────────────────────────────────

/** What a browser watching one session hears. */
export const SessionEvent = z.discriminatedUnion('type', [
  /** `clientId`: the id the sending browser gave a person's message (`send`), on the event the send made, never stored. */
  z.object({ type: z.literal('message'), message: ChatMessage, clientId: z.string().optional() }),
  /** Streaming text of an assistant message. */
  z.object({ type: z.literal('token'), message: MessageId, text: z.string() }),
  /** Streaming reasoning of an assistant message. */
  z.object({ type: z.literal('reasoning'), message: MessageId, text: z.string() }),
  /**
   * A cite of an assistant message streaming in, once its closing tag arrived: the token after it carries its marker.
   * Its run and value are worked out when the message settles.
   */
  z.object({ type: z.literal('cite'), message: MessageId, cite: StreamedCite }),
  z.object({ type: z.literal('controls'), controls: SessionControls }),
  z.object({ type: z.literal('run'), run: RunId, fn: QualifiedName, update: RunUpdate }),
  /** Session state changed; each renderer picks the fields it declared. */
  z.object({ type: z.literal('state'), system: SystemName, fields: z.array(StateFieldValue) }),
  z.object({ type: z.literal('delivery'), delivery: DeliveryView }),
  z.object({ type: z.literal('handler'), call: HandlerCall }),
  z.object({ type: z.literal('approval'), approval: Approval }),
  /**
   * A budget whose rule says `ask` is used up, and a run here waits until someone raises it (an admin, with
   * `setBudget`). `reason` says which budget and how much, in words.
   */
  z.object({ type: z.literal('budget'), run: RunId, budget: BudgetRule, reason: z.string() }),
  z.object({ type: z.literal('presence'), presence: Presence }),
  z.object({ type: z.literal('session'), session: SessionSummary }),
  /** A/B compare: a compared turn of this chat changed (a variant moved on, settled, or one was chosen). */
  z.object({ type: z.literal('compare'), turn: TurnId }),
  /** A compaction of this chat started, finished, failed or was undone: the thread draws (or redraws) its line. */
  z.object({ type: z.literal('compaction'), compaction: Compaction }),
  /** The next messages offered to the person after an agent's turn (chat suggestions); empty when they are cleared. */
  z.object({ type: z.literal('chat-suggestions'), texts: z.array(z.string()), turn: TurnId.optional() }),
]);
export type SessionEvent = z.infer<typeof SessionEvent>;

/** What a signed-in browser hears about the user and the hub. */
export const UserEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('notification'), notification: Notification }),
  z.object({ type: z.literal('approval'), approval: Approval }),
  z.object({ type: z.literal('system'), system: SystemName, status: SystemStatus }),
  z.object({ type: z.literal('pairing'), pairing: PairingRequest }),
  z.object({ type: z.literal('capabilities') }),
  z.object({ type: z.literal('session'), session: SessionSummary }),
  /** A session was deleted: lists drop it. */
  z.object({ type: z.literal('session-deleted'), session: SessionId }),
  /** A fn's running numbers changed (one of its runs settled). */
  z.object({ type: z.literal('fn'), fn: QualifiedName, system: SystemName, stats: FnStats }),
  /** A resource changed or a form of it was made: browsers refresh its badges and open viewer. */
  z.object({ type: z.literal('resource'), uri: ResourceUri, forms: z.array(FormKind) }),
  /** A context item was written, linked or forgotten. */
  z.object({ type: z.literal('context'), name: QualifiedName }),
  /** A step of a context trace this person is running (the Search tab's tree fills live). */
  z.object({ type: z.literal('trace'), trace: ContextTraceId, step: TraceStep }),
  /** A context source changed (progress, decisions, imports): to the people who may see its group. */
  z.object({ type: z.literal('source'), source: ContextSourceId, group: ContextGroupId, change: SourceChange }),
  /** Build 8: the hub's display name changed; every open tab shows the new one. */
  z.object({ type: z.literal('identity'), identity: HubIdentity }),
]);
export type UserEvent = z.infer<typeof UserEvent>;

// ─── Slices ───────────────────────────────────────────────────────────────────

// Each slice is a spec the hub serves as one plugin. A slice under more than one middleware chain merges one spec per
// chain, so every endpoint carries its chain's guards, and `mergeSpecs` refuses a name used twice.

/** Sign-in and who is signed in. Setting up and signing in are open; the rest need a signed-in user. */
export const authSlice = mergeSpecs(
  spec({
    endpoints: use(tel).group({
      /** Whether the hub still needs its admin account made, with its name, version and the sign-in providers it offers. Asked before anyone signs in. */
      setup: { method: 'GET', response: SetupState, ws: 'setup' },
      /**
       * Make the single admin account. Only works while `setup.needsAdmin`, and only with the one-time setup code the
       * hub printed to its log and wrote to its data folder when it started with no one in it.
       */
      createAdmin: { body: z.object({ email: z.email(), name: z.string().min(1), password: z.string().min(8), setup: z.string().trim().min(1) }), response: Tokens, ws: 'createAdmin' },
      /** Sign in with an email and password: tokens for this browser. Tries are limited per network address and per account; a wrong pair answers 401. */
      signIn: { body: z.object({ email: z.email(), password: z.string() }), response: Tokens, errors: { 401: z.object({ reason: z.string() }) }, ws: 'signIn' },
      /** Trade a refresh token for new tokens; refused (401) when its sign-in has ended or expired. */
      refresh: { body: z.object({ refresh: z.string() }), response: Tokens, ws: 'refresh' },
      /**
       * Finish a sign-in through an identity provider: swap the one-time code its return left in the sign-in page's
       * address for tokens. Over HTTP only: the code works once, and only with the cookie set in this browser.
       */
      redeemSignIn: { body: z.object({ code: z.string().min(1) }), cookies: z.object({ [SIGN_IN_HANDOFF_COOKIE]: z.string().optional() }), response: Tokens, ws: 'redeemSignIn', httpOnly: true },
      /**
       * Sign in on a phone with the one-tap link an admin made on another device (`createPhoneSignIn`): the token from
       * the link, for tokens of that admin's own. It works once, for two minutes; refused (401) after that. Tries are
       * limited per network address (429).
       */
      redeemPhoneSignIn: { body: z.object({ token: z.string().min(1).max(200) }), response: Tokens, errors: { 401: z.object({ reason: z.string() }) }, ws: 'redeemPhoneSignIn' },
      /** Whose account a phone sign-in link signs in to, without using it, for the phone to ask "Sign in as … on this device?". */
      phoneSignInWho: { body: z.object({ token: z.string().min(1).max(200) }), response: z.object({ name: z.string(), email: z.string() }), errors: { 401: z.object({ reason: z.string() }) }, ws: 'phoneSignInWho' },
    }),
  }),
  spec({
    endpoints: use(tel, hubAuth).group({
      /** Sign this browser out: its sign-in ends, so its tokens stop working. */
      signOut: { ws: 'signOut' },
      /** The signed-in person. */
      me: { method: 'GET', response: UserView, ws: 'me' },
      /**
       * Your time zone and date formats. `device`: what this browser reports (the app sends it as it starts); kept
       * unless you set yours by hand. `manual`: set yours by hand (an unknown zone is refused); a browser no longer
       * changes it. `auto`: go back to following your browser, starting with this one's.
       */
      setPlace: { body: PlaceChange, response: UserView, ws: 'setPlace' },
      /** The hub's clock, so a browser can tell when its own is wrong (the app warns past a minute). */
      hubClock: { body: z.object({}), response: z.object({ now: Timestamp }), ws: 'hubClock' },
      /** Your own account as the People list shows it: how you sign in and the groups you are in. */
      account: { method: 'GET', response: PersonView, ws: 'account' },
      /**
       * Change your own password: the current one, checked first (tries are limited as sign-ins are: a wrong one answers
       * 403, too many 429), then the new one. Your other devices are signed out; this one stays signed in. Refused (409)
       * for an account with no password sign-in, and while an admin is acting as you.
       */
      changePassword: { body: PasswordChange, response: PasswordChanged, ws: 'changePassword' },
      /** The devices signed in to your account, the one asking marked `current`, the last seen first. */
      signedInDevices: { body: z.object({}), response: z.array(SignedInDevice), ws: 'signedInDevices' },
      /** Sign one of your devices out (this one too: that is signing out); its tokens stop at once and its live events end. 404 for one that isn't yours. */
      signOutDevice: { body: z.object({ device: AuthSessionId }), response: DevicesSignedOut, ws: 'signOutDevice' },
      /** Sign out every device but this one. */
      signOutOtherDevices: { body: z.object({}), response: DevicesSignedOut, ws: 'signOutOtherDevices' },
    }),
  }),
);

/** A path in this app to go back to (`/context?signedIn=1`): one leading slash, never `//host` or `/\host`, no whitespace. */
export const AppPath = z.string().max(500).regex(/^\/(?![/\\])[^\s\\]*$/, 'a path in the app, like /context');

/** What the session list is filtered and paged by. */
export const SessionListQuery = PageRequest.extend({ query: ListQuery.optional() });
export type SessionListQuery = z.infer<typeof SessionListQuery>;

/** A page of a session's messages, newest first, paged backwards with the cursor. */
export const MessageListQuery = PageRequest.extend({ session: SessionId });
export type MessageListQuery = z.infer<typeof MessageListQuery>;

/** What the inbox is filtered and paged by. */
export const NotificationListQuery = PageRequest.extend({ unread: z.boolean().optional(), query: ListQuery.optional() });
export type NotificationListQuery = z.infer<typeof NotificationListQuery>;

/** Sessions, messages, turns and what the composer may offer. */
/**
 * What can change on a session: its owner's settings (title, systems, agent, archive, priority, and the agent's model,
 * chat mode and contextor here, each `null` to go back to the agent fn's own), and any participant's `notify`.
 */
export const SessionPatch = Session.pick({ title: true, systems: true, agent: true, archived: true }).partial().extend({
  priority: Priority.optional(),
  notify: NotifyChoice.optional(),
  model: Session.shape.model.unwrap().nullable().optional(),
  mode: Session.shape.mode.unwrap().nullable().optional(),
  contextor: Session.shape.contextor.unwrap().nullable().optional(),
  fnMode: Session.shape.fnMode.unwrap().nullable().optional(),
  /** This chat's own instructions (sent with the person's message); `null` takes them away. */
  instructions: Session.shape.instructions.unwrap().nullable().optional(),
  /** This chat's reasoning controls (`reasoning.ts`); `null` goes back to the model's own. */
  reasoning: Session.shape.reasoning.unwrap().nullable().optional(),
  /** "Use citations" here. */
  citations: Session.shape.citations,
  /** This chat's own compaction settings; `null` goes back to the person's, the admin's or the hub's. */
  compactionSettings: CompactionSettings.nullable().optional(),
  /** "Only answer when someone addresses it" (`Session.addressedOnly`); its owner's. */
  addressedOnly: z.boolean().optional(),
  /** The folder the chat is listed under in its owner's chat list; `null` takes it out of its folder. */
  folder: SessionFolder.nullable().optional(),
  /**
   * Which instances of a fleet the chat uses (`Session.instances`), per system: the instances on, or `null` to clear the
   * choice (every instance on, the agent asking which to use when several are connected). Systems left out keep theirs.
   */
  instances: SessionInstancesPatch.optional(),
});
export type SessionPatch = z.infer<typeof SessionPatch>;

export const chatSlice = spec({
  endpoints: use(tel, hubAuth).group({
    /** What the chat may offer the person now, in `session` or anywhere: dictation, uploads, mentions, `/commands`, agents, fns they may run by hand, system clients and the models that chat. */
    capabilities: { body: z.object({ session: SessionId.optional() }), response: ChatCapabilities, ws: 'capabilities' },
    /** Every model category's name, what it is for and its models, for everyone (no keys or costs): the llm fn editor's category picker. */
    modelCategoryList: { body: z.object({}), response: z.array(ModelCategoryView), ws: 'modelCategoryList' },
    /** Named type definitions and every named type they reference, dependencies first, so the browser's forms can check values with gin. */
    types: { body: z.object({ names: z.array(QualifiedName).min(1) }), response: TypeDefinitions, ws: 'types' },
    sessions: { body: SessionListQuery, response: page(SessionSummary), ws: 'sessions' },
    /** One session the person is in (404 for anyone else). */
    session: { body: z.object({ session: SessionId }), response: Session, ws: 'session' },
    createSession: { body: Session.pick({ agent: true, systems: true, title: true }).partial(), response: Session, ws: 'createSession' },
    updateSession: { body: SessionPatch.extend({ session: SessionId }), response: Session, ws: 'updateSession' },
    /**
     * "Branch from here": a new chat of the person's own with the chat's history up to a message (`BranchStart`): its
     * messages, the conversation the agent reads, what it had loaded, its compaction and its settings. The chat it came
     * from is left as it is. Its owner and the people it is shared with to send may; a viewer may not (403).
     */
    branchSession: { body: BranchStart, response: Session, ws: 'branchSession' },
    /** Delete a session for good, with its messages and state; its owner only. Work still running in it is cancelled. */
    deleteSession: { body: z.object({ session: SessionId }), response: z.object({ deleted: z.boolean() }), ws: 'deleteSession' },
    /**
     * Share a chat with another person, its owner only, while the hub shares with named people (`sharing.people`): to
     * read it (`view`), or to read it and send in it (`send`); `none` stops sharing it with them. They see it in their
     * list and live from then on; stopped, it leaves their list and their open window.
     */
    shareSession: { body: z.object({ session: SessionId, user: ActorId, access: z.union([ChatAccess, z.literal('none')]) }), response: Session, ws: 'shareSession' },
    /** Who is in a chat the person is in, by name: its owner, the people it is shared with and its agents. */
    sessionPeople: { body: z.object({ session: SessionId }), response: z.array(SessionPerson), ws: 'sessionPeople' },
    /** The priority and budgets the next turn in a session would get, for the budget meter. */
    limits: { body: z.object({ session: SessionId }), response: ResolvedLimits, ws: 'limits' },
    /** Messages, newest first, paged backwards with the cursor. */
    messages: { body: MessageListQuery, response: page(ChatMessage), ws: 'messages' },
    /**
     * Send a message to a session the person is in (its owner, or someone it is shared with to send): it is kept and
     * starts a turn. The agent answers it; a reply to an agent's message goes to that agent, a reply-all to every
     * agent, and a reply to another person's message to no agent.
     */
    send: {
      body: z.object({
        session: SessionId, parts: z.array(OutgoingPart).min(1), replyTo: MessageId.optional(), replyAll: z.boolean().optional(), client: ClientInfo,
        /** The sending browser's own id for this message: its live `message` event carries it back, so the browser swaps its shown-at-once copy for it. */
        clientId: z.string().max(64).optional(),
        /**
         * Hold the message until these runs of the chat have ended ("Wait for these"): no model is called for it until
         * then (its `hold`). Runs of other chats and runs that already ended are left out; none left, it goes at once.
         */
        waitFor: z.array(RunId).min(1).max(50).optional(),
      }),
      response: z.object({ turn: TurnId, message: ChatMessage }),
      ws: 'send',
    },
    /**
     * A held message (`ChatMessage.hold`) of the person's: `now` sends it without waiting any longer; `cancel` calls it
     * off, so the AI never reads it. `released`: false when it was no longer waiting.
     */
    hold: { body: z.object({ session: SessionId, turn: TurnId, action: HoldAction }), response: z.object({ released: z.boolean() }), ws: 'hold' },
    /**
     * A/B compare: send a message answered by 2 to 4 variants of the chat's settings, each in a fork of the chat, each
     * reserved its share of the turn's budget up front. Nothing joins the chat until one is chosen.
     */
    compare: { body: CompareStart, response: z.object({ turn: TurnId, message: ChatMessage }), ws: 'compare' },
    /** A compared turn: each variant's answer, spend, tokens, time and the approvals it waits on. */
    compareView: { body: z.object({ turn: TurnId }), response: CompareView, ws: 'compareView' },
    /** Choose a variant: its answer and what it changed join the chat; the others are discarded, with what they did listed. */
    chooseVariant: { body: CompareChoose, response: CompareView, ws: 'chooseVariant' },
    /**
     * Run a fn by hand (`!fn`); `on` names the instance of a fleet system it runs on (a claude machine). `rerunOf`: a
     * card's "Run again" of that run, which is the approval when nothing about the call changed.
     */
    invoke: { body: z.object({ session: SessionId, fn: QualifiedName, args: Json, on: InstanceName.optional(), client: ClientInfo, rerunOf: RunId.optional() }), response: z.object({ turn: TurnId, run: RunId }), ws: 'invoke' },
    /** Pause, resume or cancel the session's work: every run it applies to, or only `runs`. */
    control: { body: z.object({ session: SessionId, action: SessionControlAction, runs: z.array(RunId).min(1).optional() }), response: SessionControls, ws: 'control' },
    /** What the session's controls can do now (a chat opening reads them; changes come as `controls` events). */
    controls: { body: z.object({ session: SessionId }), response: SessionControls, ws: 'controls' },
    /** Say whether the person has a session open and focused, and is typing; the hub uses it to tell whether anyone is active there. */
    presence: { body: Presence.omit({ user: true, lastActiveAt: true }), ws: 'presence' },
  }),
});

/** Runs: their tree, inspectors, approvals, handler answers, actions, forms and state. */
export const runsSlice = spec({
  endpoints: use(tel, hubAuth).group({
    /** Move a run to the background so the agent stops waiting for it. */
    background: { body: z.object({ run: RunId }), response: z.object({ accepted: z.boolean() }), ws: 'background' },
    undoTurn: { body: z.object({ turn: TurnId }), response: UndoReport, ws: 'undoTurn' },
    /** Carry on a turn whose agent hit its step limit or was cancelled: the same run, its transcript kept, its step count fresh. */
    continueTurn: { body: z.object({ turn: TurnId }), response: z.object({ turn: TurnId, run: RunId }), ws: 'continueTurn' },
    tree: { body: z.object({ turn: TurnId }), response: TreeNode, ws: 'tree' },
    run: { body: z.object({ run: RunId }), response: Run, ws: 'run' },
    /**
     * What the signed-in person may do to one run now: stop, pause or resume it, and what stopping it also stops (its
     * calls still going, its subagents). Only the run's own person or an admin may act; anyone else who can see the run
     * reads `may: false` with the reason. 404 for a run they can't see.
     */
    runControls: { body: z.object({ run: RunId }), response: RunControls, ws: 'runControls' },
    /**
     * Stop (`cancel`), pause or resume one run from wherever it shows (its details, the run page, the runs browser, a
     * chat card, a background chip). Only the run's own person or an admin (403 for anyone else who can see it, 404 for
     * a run they can't). Stopping it also stops every call still going under it (its subagents and their work); a pause
     * holds it where it is, and calls it already started finish. Records who stopped it (`Run.stopped`).
     */
    controlRun: { body: z.object({ run: RunId, action: SessionControlAction }), response: RunControlAnswer, ws: 'controlRun' },
    /**
     * Run a fn as the signed-in person outside any chat (a system page's `host.runs`, the Data page's actions), in a
     * turn of its own: its run and turn, followed with `run`. A run that stops for approval waits in the person's inbox
     * (`approvals`, `approve`); its turn is undone with `undoTurn`. No chat is made.
     */
    startRun: { body: z.object({ fn: QualifiedName, args: Json, on: InstanceName.optional() }), response: z.object({ turn: TurnId, run: RunId }), ws: 'startRun' },
    llmCall: { body: z.object({ id: LlmInteractionId }), response: LlmInteraction, ws: 'llmCall' },
    /** What waits on the signed-in person in a session: pending approvals of its runs, and questions its runs asked them. */
    waiting: { body: z.object({ session: SessionId }), response: Waiting, ws: 'waiting' },
    /** Answer a pending approval of a run the person may see: approve or decline, how long to remember the answer, a reason, the filled form a proposal asks for, and the call's args as the person edited them. Refused (409) once it is settled. */
    approve: { body: z.object({ approval: ApprovalId, approve: z.boolean(), remember: Remember, reason: z.string().optional(), /** Build 9: the filled form of a proposal with `ask`. */ answer: Json.optional(),
      /**
       * The call's args as the approver changed them (an approval card's Edit, a system's approval component): checked
       * again as a new call (its args type, the fn's check, sensitive files, the policies, a fresh preview) before it goes
       * ahead; one that now needs someone else's say, touches more sensitive files, binds something else or can't be undone
       * comes back pending on a fresh card. Only with `approve`; never remembered.
       */
      args: Json.optional() }), response: Approval, ws: 'approve' },
    /** Answer a handler a run asked a person for. */
    answer: { body: z.object({ call: HandlerCallId, value: Json }), ws: 'answer' },
    /** Send an action from a renderer. Stored, then delivered when the system is online. */
    act: { body: z.object({ session: SessionId, system: SystemName, action: z.string(), input: Json, run: RunId.optional(), client: ClientInfo }), response: z.object({ delivery: DeliveryId }), ws: 'act' },
    /** Submit a fn's form to its waiting run. */
    submit: { body: z.object({ run: RunId, value: Json }), response: z.object({ delivery: DeliveryId }), ws: 'submit' },
    /**
     * Every state field a run's fn declared (with its type, and its value when it has one), for its renderer's first
     * draw; changes then arrive as `state` session events, matched by name and type.
     */
    state: { body: z.object({ run: RunId }), response: z.object({ system: SystemName, fields: z.array(StateFieldValue) }), ws: 'state' },
  }),
});

/** Finding things: suggestions, search, mentions and resources. */
export const findSlice = spec({
  endpoints: use(tel, hubAuth).group({
    /** Fns and context that match a draft message by meaning (and words), for the composer's suggestions. */
    suggest: { body: z.object({ session: SessionId, text: z.string(), limit: z.number().int().min(1).max(20).optional() }), response: z.array(Suggestion), ws: 'suggest' },
    /** An `@` search: the options a mention provider's system offers for `query`, in a session the person is in. */
    mentions: { body: z.object({ session: SessionId, provider: QualifiedName, query: z.string() }), response: z.array(MentionOption), ws: 'mentions' },
    /** The hover card for a mention, from the system that provides it; absent when it has none. */
    mentionHover: { body: z.object({ session: SessionId, provider: QualifiedName, target: Json }), response: z.object({ hover: MentionHover.optional() }), ws: 'mentionHover' },
    /** Read a resource the person may see (the parts `want` names), from the system that serves it; 404 for one they may not see. */
    resource: { body: z.object({ uri: ResourceUri, want: z.array(ReadWant) }), response: ResourceRead, ws: 'resource' },
  }),
});

/**
 * The inbox and web push, and chat notices (`hub/notify_me`): their settings (the admin's, each person's own), and
 * answering one (a button or a reply) from the app or, with its token, from the service worker.
 */
export const inboxSlice = mergeSpecs(
  spec({
    endpoints: use(tel).group({
      /**
       * Answer a chat notice from the device it was shown on: the service worker posts a button press with the token
       * the notice carried, so no sign-in is needed. The token is the notice's own, good once and for a while; a wrong,
       * used or expired one answers 401 and changes nothing.
       */
      respondNotification: { body: RespondNotice, response: NoticeAnswered, errors: { 401: z.object({ reason: z.string() }) }, ws: 'respondNotification' },
    }),
  }),
  spec({
    endpoints: use(tel, hubAuth).group({
      notifications: { body: NotificationListQuery, response: page(Notification), ws: 'notifications' },
      /** Mark some of the person's notifications read. */
      readNotifications: { body: z.object({ ids: z.array(Notification.shape.id) }), ws: 'readNotifications' },
      /** The hub's public key for web push, which a browser needs to subscribe. */
      pushKey: { method: 'GET', response: z.object({ publicKey: z.string() }), ws: 'pushKey' },
      /** Subscribe this browser to push notifications for the person; subscribing the same endpoint again updates its keys. */
      subscribePush: { body: PushSubscription.pick({ endpoint: true, keys: true, device: true }), response: PushSubscription.pick({ id: true }), ws: 'subscribePush' },
      /** A chat notice of the person's as the reply page shows it: its words, its chat, and whether it still takes an answer. */
      noticeReply: { body: z.object({ notification: Notification.shape.id }), response: NoticeReplyView, ws: 'noticeReply' },
      /** Answer one of the person's chat notices (a button, or a reply): it goes into its chat as their message. Once only. */
      answerNotification: { body: AnswerNotice, response: NoticeAnswered, ws: 'answerNotification' },
      /** Whether chats may notify you (on, Inbox only, off) and your quiet hours, with what the admin allows. */
      myNotifyMe: { body: z.object({}), response: NotifyMePersonView, ws: 'myNotifyMe' },
      setMyNotifyMe: { body: z.object({ value: NotifyMePerson }), response: NotifyMePersonView, ws: 'setMyNotifyMe' },
    }),
  }),
  spec({
    endpoints: use(tel, hubAuth, adminOnly).group({
      /** The admin's settings for chat notices: on or off and for whom, how often, devices, answers and body length. */
      notifyMeSettings: { body: z.object({}), response: NotifyMeSettingsView, ws: 'notifyMeSettings' },
      setNotifyMeSettings: { body: z.object({ value: NotifyMeSettings }), response: NotifyMeSettingsView, ws: 'setNotifyMeSettings' },
    }),
  }),
);

/** Uploads and transcription. */
export const contentSlice = spec({
  endpoints: use(tel, hubAuth).group({
    /** A presigned URL to upload a file to; then send it as a `file` part with the returned ref. */
    upload: { body: z.object({ name: z.string(), mime: z.string(), size: z.number().int().min(0) }), response: z.object({ url: z.string(), upload: z.string() }), ws: 'upload' },
    /** Finish an upload: the hub hashes it and returns its content ref. */
    uploaded: { body: z.object({ upload: z.string() }), response: ContentRef, ws: 'uploaded' },
    /** Turn an uploaded recording into text with the dictation model; refused (501) when an admin has chosen none. */
    transcribe: { body: z.object({ audio: ContentRef }), response: z.object({ text: z.string() }), ws: 'transcribe' },
    /**
     * Dictation streamed while it is recorded (the dictation model streams, `ChatCapabilities.dictation.streaming`):
     * PCM pieces in, what was heard out (all the text so far while a live model hears it, then the final text). The
     * call ends when the pieces end; cancelling it stops the model call. Refused (501) like `transcribe`.
     */
    dictate: { streamIn: DictationAudio, streamOut: DictationHeard, ws: 'dictate' },
  }),
});

/** One item of a system to switch on or off: a fn or a context item, by qualified name. */
export const SwitchItem = z.object({ section: z.enum(['fns', 'context']), name: QualifiedName, on: z.boolean() });
export type SwitchItem = z.infer<typeof SwitchItem>;

/**
 * Any other item a system page lists (types, roots, kinds, commands, components, providers, examples, ...), by
 * its system and its listed name (`SystemPart.name`, a root's URI). Off items are kept in `itemSwitches`.
 */
export const SwitchPart = z.object({ system: SystemName, section: ItemSection.exclude(['fns', 'context']), name: z.string().min(1), on: z.boolean() });
export type SwitchPart = z.infer<typeof SwitchPart>;

/** Systems and pairing (admins). */
export const systemsSlice = spec({
  endpoints: use(tel, hubAuth, adminOnly).group({
    systems: { body: z.object({ query: ListQuery.optional() }), response: z.array(SystemView), ws: 'systems' },
    system: { body: z.object({ system: SystemName }), response: SystemView, ws: 'system' },
    pairings: { body: z.object({ status: PairingRequest.shape.status.optional() }), response: z.array(PairingRequest), ws: 'pairings' },
    /**
     * Approve or refuse; an approval may name the instance and set the config in the same step (the QR pairing page),
     * and say where its store lives (`store`, for a system that said it keeps one; with the system by default).
     */
    approvePairing: {
      body: z.object({
        pairing: PairingId, approve: z.boolean(), instance: InstanceName.optional(), config: Json.optional(), autoPair: AutoPairChoice.optional(),
        store: StorePlacementInput.optional(),
      }),
      response: z.object({ system: SystemName.optional() }),
      ws: 'approvePairing',
    },
    createPairingToken: { body: z.object({ name: SystemName.optional(), expiresIn: Duration, autoPair: AutoPairChoice.optional() }), response: z.object({ token: z.string(), expiresAt: Timestamp }), ws: 'createPairingToken' },
    /** Set a system's config: one instance's (each fs machine has its own folders), else its default instance's. Refused unless valid. */
    configureSystem: { body: z.object({ system: SystemName, config: Json, instance: InstanceName.optional() }), response: z.union([z.object({ version: z.number().int() }), z.object({ problems: z.array(z.string()) })]), ws: 'configureSystem' },
    /**
     * Send one of the actions a system's config component may send (its contract's `configComponent.actions`: list
     * folders, test a connection) as the admin on a config page; answered at once, before the system has a valid config.
     */
    configAction: { body: z.object({ system: SystemName, action: z.string().min(1), input: Json, instance: InstanceName.optional() }), response: z.object({ result: Json }), ws: 'configAction' },
    /** Turn a system's functions, renderers and context (every item of it, build 6) on or off separately. */
    enableSystem: { body: z.object({ system: SystemName, functions: z.boolean().optional(), renderers: z.boolean().optional(), context: z.boolean().optional() }), response: z.object({ enabled: SystemEnabled }), ws: 'enableSystem' },
    /** Turn one of a system's fns or context items on or off by itself (`FnRecord.disabled`, `ContextRecord.disabled`). */
    switchItem: { body: SwitchItem, response: z.object({ on: z.boolean() }), ws: 'switchItem' },
    switchPart: { body: SwitchPart, response: z.object({ on: z.boolean() }), ws: 'switchPart' },
    /**
     * Remove a system (every instance). `keepStore` (default true) keeps each instance's store, listed as an orphaned
     * backup that installing the same system and instance again picks up; false deletes it (the hub's file or the
     * system's store folder; an external database is never dropped, only forgotten).
     */
    removeSystem: { body: z.object({ system: SystemName, keepStore: z.boolean().optional() }), response: z.object({ fnsUnavailable: z.number().int() }), ws: 'removeSystem' },
    /**
     * Install and start a system. `store` is where its store lives, for a system whose contract declares one: with the
     * system (the default), on the hub, or in an external Postgres or SQL Server database (its connection sealed).
     */
    installSystem: { body: z.object({ source: InstallRequestSource, config: Json.optional(), autoStart: z.boolean().optional(), store: StorePlacementInput.optional() }), response: z.object({ name: SystemName }), ws: 'installSystem' },
    /** One instance's store (default its system's default instance): what it holds, where, its state and migrations. */
    systemStore: { body: z.object({ system: SystemName, instance: InstanceName.optional() }), response: StoreView, ws: 'systemStore' },
    /**
     * Start moving one instance's store (default the system's default instance) to another placement: on the hub, with
     * the system, or an external Postgres or SQL Server database (its connection sealed). Refused before anything
     * changes when the store can't go there (not ready, its system offline, the engine refused, a target that isn't
     * empty or can't hold its vectors). `runs` is what to do with runs still going after 60 seconds: ask (the default,
     * answered with `systemStoreMoveAnswer`), cancel them, or keep waiting. Answers with the move as it starts;
     * follow it with `systemStoreMoveState`.
     */
    systemStoreMove: {
      body: z.object({ system: SystemName, instance: InstanceName.optional(), to: StorePlacementInput, runs: StoreMoveRuns.optional() }),
      response: StoreMove,
      ws: 'systemStoreMove',
    },
    /** The instance's store move going on now (phase, runs still going, progress), or its last one; none when it never moved. */
    systemStoreMoveState: { body: z.object({ system: SystemName, instance: InstanceName.optional() }), response: z.object({ move: StoreMove.optional() }), ws: 'systemStoreMoveState' },
    /** Answer a move waiting on runs still going: `cancel` cancels them, `wait` keeps waiting until they finish. */
    systemStoreMoveAnswer: { body: z.object({ system: SystemName, instance: InstanceName.optional(), answer: StoreMoveAnswer }), response: StoreMove, ws: 'systemStoreMoveAnswer' },
    /** A store's backups, newest first: one instance's, or with no instance every instance's of the system (removed ones too). */
    systemStoreBackups: { body: z.object({ system: SystemName, instance: InstanceName.optional() }), response: z.array(StoreBackup), ws: 'systemStoreBackups' },
    /**
     * Delete one backup of an instance's store (default the system's default instance). An external one only leaves
     * the list (`note` says so): the hub never drops an external database.
     */
    systemStoreBackupDelete: {
      body: z.object({ system: SystemName, instance: InstanceName.optional(), backup: StoreBackupId }),
      response: z.object({ deleted: z.literal(true), note: z.string().optional() }),
      ws: 'systemStoreBackupDelete',
    },
    /** Start an installed system's instances, or one of them. */
    startSystem: { body: z.object({ system: SystemName, instance: InstanceName.optional() }), response: z.object({ ok: z.boolean() }), ws: 'startSystem' },
    /** Stop an installed system's instances, or one of them. */
    stopSystem: { body: z.object({ system: SystemName, instance: InstanceName.optional() }), response: z.object({ ok: z.boolean() }), ws: 'stopSystem' },
    /**
     * Restart an instance. A hosted one (`InstanceRecord.host`) restarts through its host's
     * `restart_system` fn; start and stop go to the host's fns the same way.
     */
    restartSystem: { body: z.object({ system: SystemName, instance: InstanceName.optional(), reason: z.string().min(1).max(200) }), response: z.object({ ok: z.boolean() }), ws: 'restartSystem' },
    upgradeSystem: { body: z.object({ system: SystemName, version: z.string().optional() }), response: z.object({ from: z.string(), to: z.string() }), ws: 'upgradeSystem' },
    reimport: { body: z.object({ system: SystemName }), response: ImportReport, ws: 'reimport' },
  }),
});

/** Providers, models, budgets, priorities, policies, settings and sign-in limits (admins). */
export const settingsSlice = spec({
  endpoints: use(tel, hubAuth, adminOnly).group({
    /**
     * Add a provider, or change the one of its kind. Keys arrive in plain text over TLS and are stored encrypted as
     * secrets; a key left out keeps the saved one (an edit).
     */
    configureProvider: { body: ProviderEdit, response: z.object({ models: z.number().int() }), ws: 'configureProvider' },
    /**
     * Try a provider's details as typed, before saving: list its models once (about 15 s at most). A key left out is
     * the saved one, read in memory for the test only. Nothing is stored.
     */
    testProvider: { body: ProviderEdit, response: ProviderTestResult, ws: 'testProvider' },
    /** The providers set up, with their settings for the edit form (keys as their last four characters). */
    providers: { body: z.object({}), response: z.array(ProviderView), ws: 'providers' },
    /** Add a rule, or replace the one with `id` (an edit). */
    setModelCategory: { body: ModelCategory.partial({ id: true }), response: ModelCategory.pick({ id: true }), ws: 'setModelCategory' },
    setBudget: { body: BudgetRule.omit({ setBy: true }).partial({ id: true }), response: BudgetRule.pick({ id: true }), ws: 'setBudget' },
    setPriority: { body: PriorityRule.omit({ setBy: true }).partial({ id: true }), response: PriorityRule.pick({ id: true }), ws: 'setPriority' },
    setPolicy: { body: Policy.omit({ createdBy: true, createdAt: true }).partial({ id: true }), response: Policy.pick({ id: true }), ws: 'setPolicy' },
    setActorSetting: { body: z.object({ setting: QualifiedName, actor: ActorId, value: Json }), response: z.object({ ok: z.boolean() }), ws: 'setActorSetting' },
    /** How many password sign-ins the hub takes, per email and per address. */
    setSignInLimits: { body: SignInLimits, response: SignInLimits, ws: 'setSignInLimits' },
    /** How many proxies in front of the hub say where requests come from (0: none, the socket's address counts). */
    setProxyTrust: { body: ProxyTrust, response: ProxyTrust, ws: 'setProxyTrust' },
    /** Require zero data retention on every model call, or stop requiring it; the hub AI is rebuilt with it. */
    setZdr: { body: ZdrSetting, response: ZdrView, ws: 'setZdr' },
    /** Turn the daily pull of the model list on or off (`models-sync.ts`). */
    setModelsSync: { body: ModelsSyncSetting, response: ModelsSyncView, ws: 'setModelsSync' },
    /** Pull the model list from fnloom.com now; the view says how it went. */
    updateModels: { body: z.object({}), response: ModelsSyncView, ws: 'updateModels' },
    /** The hub data query's limits and types budget (stored, in force, defaults). */
    recordsQuerySettings: { body: z.object({}), response: RecordsQuerySettingsView, ws: 'recordsQuerySettings' },
    /** Set the hub data query's limits and types budget; a field left out goes back to its default. */
    setRecordsQuerySettings: { body: z.object({ value: RecordsQuerySettings }), response: RecordsQuerySettingsView, ws: 'setRecordsQuerySettings' },
  }),
});

/** The admin pages' reads, and the output of systems as it arrives (admins). */
export const adminSlice = spec({
  endpoints: use(tel, hubAuth, adminOnly).group({
    /** A system's fns, with whether each can be used now and its running numbers. */
    systemFns: { body: z.object({ system: SystemName }), response: z.array(FnRecord), ws: 'systemFns' },
    /** What a system added beyond its fns, context and types (kinds, commands, providers, components, examples, …). */
    systemParts: { body: SystemPartsQuery, response: SystemParts, ws: 'systemParts' },
    /** A system's saved output: its newest lines that fit the filters, oldest first; new lines arrive on `systemLog`. */
    systemLogs: { body: SystemLogsQuery, response: z.array(OutputLine), ws: 'systemLogs' },
    /** Every model the hub can use, or only those of one configured provider. */
    models: { body: z.object({ provider: ProviderId.optional() }), response: z.array(ModelInfo), ws: 'models' },
    /** Whether zero data retention is required, and the models in use that can't keep it. */
    zdr: { body: z.object({}), response: ZdrView, ws: 'zdr' },
    /** The daily pull of the model list: when it last worked, whether fnloom.com could be reached, when it runs next. */
    modelsSync: { body: z.object({}), response: ModelsSyncView, ws: 'modelsSync' },
    /** How many password sign-ins the hub takes, and how many proxies in front of it say where requests come from. */
    signInLimits: { body: z.object({}), response: z.object({ limits: SignInLimits, proxy: ProxyTrust }), ws: 'signInLimits' },
    /** Every model category: a named, ordered list of models. */
    modelCategories: { body: z.object({}), response: z.array(ModelCategory), ws: 'modelCategories' },
    budgets: { body: z.object({}), response: z.array(BudgetView), ws: 'budgets' },
    /** The hub's own work's spend by purpose (search, suggestions, indexing, dictation) over the last day and 30 days. */
    hubWork: { body: z.object({}), response: HubWorkSpend, ws: 'hubWork' },
    priorityRules: { body: z.object({}), response: z.array(PriorityRule), ws: 'priorityRules' },
    /** The priority and budgets a turn by `user` (in `session`, when given) would get now. */
    resolveLimits: { body: z.object({ user: ActorId, session: SessionId.optional() }), response: ResolvedLimits, ws: 'resolveLimits' },
    policies: { body: z.object({}), response: z.array(Policy), ws: 'policies' },
    actors: { body: z.object({ kind: ActorKind.optional() }), response: z.array(Actor), ws: 'actors' },
    actorSettings: { body: z.object({}), response: z.object({ declared: z.array(SettingView), values: z.array(ActorSetting) }), ws: 'actorSettings' },
    /** Runs, newest first. */
    runs: { body: PageRequest.extend({ query: ListQuery.optional() }), response: page(Run), ws: 'runs' },
    /** LLM calls, newest first. */
    llmCalls: { body: PageRequest.extend({ query: ListQuery.optional() }), response: page(LlmSummary), ws: 'llmCalls' },
    /** Resources the hub knows, most recently seen first. */
    resources: { body: PageRequest.extend({ query: ListQuery.optional() }), response: page(ResourceRecord), ws: 'resources' },
    removeRule: { body: RuleRef, response: z.object({ ok: z.boolean() }), ws: 'removeRule' },
    /** How far the index's embedding has got: items waiting for a vector, a catch-up running or retrying, the last failure. */
    indexStatus: { body: z.object({}), response: IndexStatus, ws: 'indexStatus' },
  }),
  events: {
    /** New output lines of one system (admins). */
    systemLog: { params: z.object({ system: SystemName }), data: OutputLine, guard: [hubAuth, adminOnly], ws: 'on.systemLog' },
  },
});

/** Refuses a `user` subscription for anyone but the signed-in person (admins too hear only their own). Requires `hubAuth`. */
export const ownEvents = middleware('ownEvents', { requires: [hubAuth] });
/** Refuses a `session` subscription to a session the person may not see (404, as over HTTP). Requires `hubAuth`. */
export const sessionWatch = middleware('sessionWatch', { requires: [hubAuth] });

/** What a `user` subscription names: the signed-in person. */
export const UserEventParams = z.object({ user: ActorId });
/** What a `session` subscription names: a session the person may see. */
export const SessionEventParams = z.object({ session: SessionId });

/**
 * The realtime events of a signed-in browser (no endpoints). Each is scoped to a person: `user` carries only what is
 * for that person (their notifications, approvals they answer, their sessions, pairings for admins, and what changes
 * for everyone), and `session` only a session they may see. Both end when the person signs out or is turned off.
 */
export const eventsSlice = spec({
  endpoints: {},
  events: {
    // Event channel ids share the ws namespace with endpoint ids (`session` is an endpoint's), so events get an `on.` prefix.
    session: { params: SessionEventParams, data: SessionEvent, guard: [hubAuth, sessionWatch], ws: 'on.session' },
    user: { params: UserEventParams, data: UserEvent, guard: [hubAuth, ownEvents], ws: 'on.user' },
  },
});

/** Refuses an `eventTail` subscription for anyone but the signed-in person (admins too hear only their own tail). Requires `hubAuth`. */
export const tailEvents = middleware('tailEvents', { requires: [hubAuth] });

/**
 * Hub events (`events.ts`): the log, one event, the event types a person may listen to and the live tail, for everyone
 * signed in, each keeping to what the person may see now (admins see every event, a personal one's payload only with
 * "Show details", which is audited); the catalog with its counts and switches, the durable consumers, the personal
 * events a listening system may hear and the hub's events settings, for admins. Every switch is reported as
 * `hub/events.setting_changed`.
 */
export const hubEventsSlice = mergeSpecs(
  spec({
    endpoints: use(tel, hubAuth).group({
      /** A page of the log, newest first, of what the person may see. */
      eventLog: { body: EventLogQuery, response: EventLogPage, ws: 'eventLog' },
      /** One event in full, with its cause and what it caused (404 when the person may not see it). */
      eventGet: { body: EventGet, response: EventDetail, ws: 'eventGet' },
      /** The event types the person may listen to (on, not gone, and open to them), for building reactions. */
      eventTypes: { body: EventCatalogQuery, response: z.array(EventTypeRecord), ws: 'eventTypes' },
      /**
       * Search the log by words and meaning (best first), or newest first without words, of what the person may see:
       * the search page's Events facet and a record's "Events about this" (`subject`).
       */
      eventSearch: { body: EventSearchQuery, response: EventSearchPage, ws: 'eventSearch' },
      /** What the hook builder may offer the person: whether they may make hooks, and with which reaction presets. */
      hookRules: { body: z.object({}), response: HookRules, ws: 'hookRules' },
      /** What the webhooks page may offer the person: whether they may make endpoints, whether they are an admin, the URL base. */
      webhookRules: { body: z.object({}), response: WebhookRules, ws: 'webhookRules' },
      /** The inbound webhook endpoints the person may manage: their own, or every one for an admin. */
      webhookList: { body: z.object({}), response: z.array(WebhookEndpoint), ws: 'webhookList' },
      /** Make an endpoint (the person's own, or an admin's for anyone): its URL with the token, shown this once. */
      webhookCreate: { body: WebhookCreate, response: WebhookMade, ws: 'webhookCreate' },
      /** Rename an endpoint, turn it on or off, or change its calls a minute. */
      webhookUpdate: { body: WebhookUpdate, response: WebhookEndpoint, ws: 'webhookUpdate' },
      /** Give an endpoint a new token: the old URL stops answering at once; the new one is shown this once. */
      webhookRotate: { body: z.object({ id: WebhookId }), response: WebhookMade, ws: 'webhookRotate' },
      /** Delete an endpoint: its URL stops answering; the events it made stay until retention removes them. */
      webhookDelete: { body: z.object({ id: WebhookId }), response: z.object({ ok: z.literal(true) }), ws: 'webhookDelete' },
    }),
    events: {
      /** Each event stored from now on that the person may see, without its payload. */
      eventTail: { params: EventTailParams, data: EventLogItem, guard: [hubAuth, tailEvents], ws: 'on.eventTail' },
    },
  }),
  spec({
    endpoints: use(tel, hubAuth, adminOnly).group({
      /** Every event type with its settings, its counts over the asked days and the consumers that hear it. */
      eventCatalog: { body: EventCatalogQuery, response: z.array(EventTypeRow), ws: 'eventCatalog' },
      /** Change one type's settings: on or off, who may listen, retention, keep, embed, rate cap. */
      setEventSettings: { body: SetEventSettings, response: EventTypeRecord, ws: 'setEventSettings' },
      /** Turn a system's types on or off (all, one origin, or those off by default); answers how many changed. */
      setSystemEvents: { body: SetSystemEvents, response: z.object({ changed: z.number().int().min(0) }), ws: 'setSystemEvents' },
      /** Counts per event over a time range, or per hour of one. */
      eventCounts: { body: EventCountsQuery, response: EventCounts, ws: 'eventCounts' },
      /** Every durable consumer: its cursor, lag, status, errors, and what it hears. */
      eventConsumers: { body: z.object({}), response: z.array(EventConsumerRecord), ws: 'eventConsumers' },
      /** Set the personal events of other people a listening system may hear (each ticked by an admin). */
      setConsumerPersonal: { body: SetConsumerPersonal, response: EventConsumerRecord, ws: 'setConsumerPersonal' },
      /** The hub's events settings (who may make hooks, caps, depth, personal embedding, pause all hooks). */
      eventsSettings: { body: z.object({}), response: EventsHubSettingsView, ws: 'eventsSettings' },
      setEventsSettings: { body: z.object({ value: EventsHubSettings }), response: EventsHubSettingsView, ws: 'setEventsSettings' },
    }),
  }),
);

// ─── Build 2 slices ───────────────────────────────────────────────────────────

/** A page of resources with the counts of one grouping's values. */
export const ResourcePage = page(ResourceRecord).extend({ facets: z.array(ResourceFacet) });
export type ResourcePage = z.infer<typeof ResourcePage>;

/** A resource's forms: the record, what has been made, and what could be. */
export const ResourceForms = z.object({ record: ResourceRecord, forms: z.array(FormRecord), offers: z.array(FormOffer) });
export type ResourceForms = z.infer<typeof ResourceForms>;

/**
 * Resources: browsing with groups and facets, reading any form, making forms, importing URLs and uploads, renaming
 * and deleting hub resources, and making context from a resource. Each endpoint runs the same operation as the hub
 * fn of the same purpose (`hub/resource_read` and `readResource`), so the chat LLM and the browser see the same.
 */
export const resourcesSlice = spec({
  endpoints: use(tel, hubAuth).group({
    browseResources: { body: ResourceQuery.extend({ query: ListQuery.optional() }), response: ResourcePage, ws: 'browseResources' },
    /** A resource the person may see, with the forms made from it and the ones that could be. */
    resourceForms: { body: z.object({ uri: ResourceUri }), response: ResourceForms, ws: 'resourceForms' },
    readResource: { body: ResourceReadArgs, response: ResourceReadResult, ws: 'readResource' },
    /** Make a form now (describe, OCR, transcribe, convert) and answer when it is made. */
    convertResource: { body: z.object({ uri: ResourceUri, kind: FormKind }), response: FormRecord, ws: 'convertResource' },
    /** A presigned download of the raw content or one form (with Range, for audio and video). */
    downloadResource: { body: z.object({ uri: ResourceUri, form: FormKind.optional() }), response: z.object({ url: z.string(), mime: z.string(), size: z.number().int().min(0) }), ws: 'downloadResource' },
    importResource: { body: ResourceImportArgs, response: ResourceRecord, ws: 'importResource' },
    renameResource: { body: z.object({ uri: ResourceUri, name: z.string().min(1) }), response: ResourceRecord, ws: 'renameResource' },
    /** Hub resources only. `referencedBy` counts the messages, context and runs that still point at it. */
    deleteResource: { body: z.object({ uri: ResourceUri }), response: z.object({ deleted: z.boolean(), referencedBy: z.number().int().min(0) }), ws: 'deleteResource' },
    contextFromResource: { body: ContextFromResourceArgs, response: ContextFromResourceResult, ws: 'contextFromResource' },
  }),
});

/** What the context list narrows by: the list's query, and how its text is searched (`ContextListSearch`). */
export const ContextQuery = PageRequest.extend({ query: ListQuery.optional(), search: ContextListSearch.optional() });
export type ContextQuery = z.infer<typeof ContextQuery>;

/** One context item with its edges both ways and its text (dynamic context is asked for). */
export const ContextItemView = z.object({ record: ContextRecord, links: z.array(ContextLink), backlinks: z.array(ContextLink), text: z.string().optional() });
export type ContextItemView = z.infer<typeof ContextItemView>;

/** Context: browse every item and its links, write and forget memory, draw and remove links. */
export const contextSlice = spec({
  endpoints: use(tel, hubAuth).group({
    contexts: { body: ContextQuery, response: ContextListPage, ws: 'contexts' },
    contextItem: { body: z.object({ name: QualifiedName }), response: ContextItemView, ws: 'contextItem' },
    remember: { body: RememberArgs, response: RememberResult, ws: 'remember' },
    /** Edit a memory's text, title and options. */
    updateMemory: { body: UpdateMemoryArgs, response: ContextWriteResult.partial({ applied: true }), ws: 'updateMemory' },
    forget: { body: z.object({ name: QualifiedName }), response: ForgetResult, ws: 'forget' },
    linkContext: { body: z.object({ from: QualifiedName, to: LinkTarget, relation: DeclarableRelation, weight: z.number().min(0).max(1) }), response: ContextLink, ws: 'linkContext' },
    unlinkContext: { body: ContextLink.pick({ from: true, toKey: true, relation: true }), response: z.object({ ok: z.boolean() }), ws: 'unlinkContext' },
  }),
});

/**
 * Context as questions: the Review queue (possible duplicates, contradictions, new items to
 * approve, removals to confirm), statuses set in bulk, merging duplicates, telling the hub two items aren't duplicates,
 * filling an item's metadata again, and the setting for what new context from systems and resources starts as. Each
 * runs the one operation its hub fn runs (`hub/ctx_review`, `hub/ctx_status`, `hub/ctx_merge`, `hub/ctx_not_duplicate`,
 * `hub/ctx_reextract`). Anyone signed in reads an item's metadata and history (of items they may see); the rest is
 * for admins, except that a memory's author hides and restores their own (`setContextStatus`).
 */
export const contextReviewSlice = mergeSpecs(
  spec({
    endpoints: use(tel, hubAuth).group({
      /** One item's metadata (question, when, who asked, which model filled it) and status history. */
      contextMetadata: { body: z.object({ name: QualifiedName }), response: ContextMetadataView, ws: 'contextMetadata' },
      /** Set statuses in bulk: approve, hide, restore, confirm removal (a manager of the item's group; its owner hides and restores their own). */
      setContextStatus: { body: ContextStatusArgs, response: ContextStatusResult, ws: 'setContextStatus' },
      /** The Review queue, scoped to what the asker decides (the groups they manage, their own items). */
      contextReview: { body: ContextReviewQuery, response: ContextReviewPage, ws: 'contextReview' },
      mergeContext: { body: ContextMergeArgs, response: ContextMergeResult, ws: 'mergeContext' },
      notDuplicate: { body: ContextNotDuplicateArgs, response: z.object({ ok: z.boolean() }), ws: 'notDuplicate' },
    }),
  }),
  spec({
    endpoints: use(tel, hubAuth, adminOnly).group({
      reextractContext: { body: ContextReextractArgs, response: ContextReextractResult, ws: 'reextractContext' },
      newContextStatus: { body: z.object({}), response: NewContextStatusView, ws: 'newContextStatus' },
      setNewContextStatus: { body: z.object({ value: NewContextStatus }), response: NewContextStatusView, ws: 'setNewContextStatus' },
    }),
  }),
);

/**
 * Context owners and groups (`context-owners.ts`): the group tree and its rules,
 * edits, moves and owners (at once or as proposals), proposals decided whole or field by field, an item's history and
 * reverting it, the sweep, and a group as a context folder. Everyone signed in may call each; what they may do is the
 * hub's check of their level in each group. Each runs the operation its hub fn runs (`hub/ctx_groups`, …).
 */
export const contextOwnersSlice = spec({
  endpoints: use(tel, hubAuth).group({
    contextGroups: { body: ContextGroupsQuery, response: ContextGroupTree, ws: 'contextGroups' },
    addContextGroup: { body: ContextGroupAddArgs, response: ContextGroupView, ws: 'addContextGroup' },
    updateContextGroup: { body: ContextGroupUpdateArgs, response: ContextGroupView, ws: 'updateContextGroup' },
    removeContextGroup: { body: ContextGroupRemoveArgs, response: z.object({ removed: z.boolean(), moved: z.number().int().min(0) }), ws: 'removeContextGroup' },
    switchContextGroup: { body: ContextGroupSwitchArgs, response: ContextGroupView, ws: 'switchContextGroup' },
    deleteContextGroup: { body: ContextGroupDeleteArgs, response: ContextGroupDeleted, ws: 'deleteContextGroup' },
    editContext: { body: ContextEditArgs, response: ContextWriteResult, ws: 'editContext' },
    moveContext: { body: ContextMoveArgs, response: ContextBulkResult, ws: 'moveContext' },
    setContextOwner: { body: ContextOwnerSetArgs, response: ContextBulkResult, ws: 'setContextOwner' },
    contextHistory: { body: ContextHistoryQuery, response: ContextHistoryPage, ws: 'contextHistory' },
    revertContext: { body: ContextRevertArgs, response: ContextWriteResult, ws: 'revertContext' },
    contextProposals: { body: ContextProposalsQuery, response: ContextProposalsPage, ws: 'contextProposals' },
    decideProposals: { body: ContextDecideArgs, response: ContextDecideResult, ws: 'decideProposals' },
    sweepContext: { body: ContextSweepArgs, response: SweepSummary, ws: 'sweepContext' },
    exportContextGroup: { body: ContextExportArgs, response: ContextExportResult, ws: 'exportContextGroup' },
    importContextGroup: { body: ContextImportArgs, response: ContextImportResult, ws: 'importContextGroup' },
  }),
});

/**
 * The Context page's views into context (`core/context-insight.ts`, `core/context-trace.ts`): the context search and
 * crawl tester and saved traces (`hub/ctx_trace`), costs, activity, freshness and coverage, usage counts, answer
 * feedback, test questions, the contributor measures and a dataset export. Everyone signed in may call each; what they
 * see is scoped by their level in each group (a manager sees everyone's spend and activity, anyone else their own).
 */
export const contextInsightSlice = spec({
  endpoints: use(tel, hubAuth).group({
    /** A dry run of context search and crawl, loading nothing; its steps stream to the caller as `trace` events. */
    traceContext: { body: ContextTraceArgs, response: ContextTrace, ws: 'traceContext' },
    contextTraces: { body: ContextTracesQuery, response: ContextTracesPage, ws: 'contextTraces' },
    contextTrace: { body: z.object({ id: ContextTraceId }), response: ContextTrace, ws: 'contextTrace' },
    contextCosts: { body: ContextCostsQuery, response: ContextCostsView, ws: 'contextCosts' },
    contextActivity: { body: ContextActivityQuery, response: ContextActivityView, ws: 'contextActivity' },
    contextHealth: { body: ContextScopeQuery, response: ContextHealthView, ws: 'contextHealth' },
    contextUsage: { body: ContextUsageQuery, response: ContextUsageView, ws: 'contextUsage' },
    /** A thumbs up or down on a chat answer, passed to the context items it used. */
    voteAnswer: { body: ContextFeedbackArgs, response: ContextFeedbackResult, ws: 'voteAnswer' },
    contextFeedback: { body: ContextFeedbackQuery, response: ContextFeedbackPage, ws: 'contextFeedback' },
    feedbackReviewed: { body: z.object({ id: ContextFeedbackId }), response: z.object({ ok: z.boolean() }), ws: 'feedbackReviewed' },
    contextTests: { body: ContextScopeQuery, response: ContextTestsView, ws: 'contextTests' },
    saveContextTest: { body: ContextTestSaveArgs, response: ContextTestRecord, ws: 'saveContextTest' },
    removeContextTest: { body: z.object({ id: ContextTestId }), response: z.object({ removed: z.boolean() }), ws: 'removeContextTest' },
    runContextTests: { body: ContextTestsRunArgs, response: ContextTestsView, ws: 'runContextTests' },
    contextContributors: { body: ContributorsQuery, response: ContributorsView, ws: 'contextContributors' },
    exportContextDataset: { body: ContextDatasetArgs, response: ContextDatasetResult, ws: 'exportContextDataset' },
    /** A group's budget, by its managers (never above a budget that covers it); clearing removes it. */
    setContextBudget: { body: ContextBudgetSetArgs, response: ContextBudgetResult, ws: 'setContextBudget' },
    clearContextBudget: { body: ContextBudgetClearArgs, response: ContextBudgetResult, ws: 'clearContextBudget' },
    /** The person's Context page choices ("Just this group"), kept on the hub so they follow them to every device. */
    contextPrefs: { body: z.object({}), response: ContextPagePrefs, ws: 'contextPrefs' },
    setContextPrefs: { body: ContextPagePrefs, response: ContextPagePrefs, ws: 'setContextPrefs' },
  }),
});

/**
 * Context sources (`context-sources.ts`): sets of files imported as context into a group, decided file by file from
 * their names (by rules, a decision model, an LLM or a person) and kept in step. Everyone signed in may call each; the
 * hub checks their level in the source's group (view to see it, add to sync it, manage to change it or decide files).
 * The browser lists a local folder or picked files with `sourceListPage`, uploads the wanted ones with `upload` and
 * `uploaded`, and hands each over with `sourceFileReady`; progress and decisions come back as `source` user events.
 */
export const contextSourcesSlice = spec({
  endpoints: use(tel, hubAuth).group({
    /** The kinds of source and which this hub can add now. */
    sourceKinds: { method: 'GET', response: z.array(SourceKindInfo), ws: 'sourceKinds' },
    /**
     * The values to pick from for one of a system kind's location fields (its folders, repositories, branches), with the
     * person's own sign-in `connection` when the kind signs in. Asked by the add-source wizard.
     */
    sourceChoices: {
      body: z.object({ kind: SourceKind, field: z.string().min(1).max(60), location: SourceLocation, connection: ConnectionId.optional(), parent: z.string().max(2000).optional() }),
      response: z.array(SourceChoice), ws: 'sourceChoices',
    },
    contextSources: { body: ContextSourcesQuery, response: z.array(ContextSourceView), ws: 'contextSources' },
    contextSource: { body: z.object({ id: ContextSourceId }), response: ContextSourceView, ws: 'contextSource' },
    addContextSource: { body: ContextSourceAddArgs, response: ContextSourceView, ws: 'addContextSource' },
    updateContextSource: { body: ContextSourceUpdateArgs, response: ContextSourceUpdated, ws: 'updateContextSource' },
    removeContextSource: { body: ContextSourceRemoveArgs, response: ContextSourceRemoved, ws: 'removeContextSource' },
    /** Start a sync (or a dry run, which changes nothing). */
    syncContextSource: { body: SourceSyncArgs, response: SourceSyncStarted, ws: 'syncContextSource' },
    /** A dry run of a page of names the browser listed: what would happen, nothing kept. */
    previewSourceList: { body: SourceListPreviewArgs, response: SourcePreview, ws: 'previewSourceList' },
    /** A page of names the browser listed for a sync. */
    sourceListPage: { body: SourceListPageArgs, response: SourceListPageResult, ws: 'sourceListPage' },
    /** The files still to upload (a tab that reopens resumes from these). */
    sourceWanted: { body: SourceWantedArgs, response: SourceWanted, ws: 'sourceWanted' },
    /** A file the browser uploaded, handed over to be imported. */
    sourceFileReady: { body: SourceFileReadyArgs, response: SourceFileRecord, ws: 'sourceFileReady' },
    sourceFiles: { body: SourceFilesQuery, response: SourceFilesPage, ws: 'sourceFiles' },
    /** A person's include or exclude: final, never changed by a model. */
    decideSourceFiles: { body: SourceDecideArgs, response: SourceDecideResult, ws: 'decideSourceFiles' },
    reevaluateSource: { body: SourceReevaluateArgs, response: SourceReevaluateResult, ws: 'reevaluateSource' },
    pauseContextSources: { body: SourcePauseArgs, response: SourcePauseResult, ws: 'pauseContextSources' },
    rollbackSource: { body: SourceRollbackArgs, response: SourceRollbackResult, ws: 'rollbackSource' },
    releaseSourceFile: { body: SourceReleaseArgs, response: SourceFileRecord, ws: 'releaseSourceFile' },
    sourceSyncs: { body: SourceSyncsQuery, response: SourceSyncsPage, ws: 'sourceSyncs' },
    sourceAudit: { body: SourceAuditQuery, response: SourceAuditPage, ws: 'sourceAudit' },
  }),
});

/**
 * Context plans (`hub/plan`): the Context page's list, one plan as it is now (or as markdown), and answering one.
 * Everyone who can see context may; each runs the operation its hub fn runs (`hub/plan_get`, `hub/ctx_answer`).
 * A plan is made, planned deeper and researched by running its fn in a chat, so its progress shows on its card; the
 * research form reads what it may offer first (`planResearchChoices`). Admins read and change the plan agent's settings
 * (`planAgent`, `setPlanAgent`: what `hub/plan_agent_get` and `hub/plan_agent_set` run).
 */
export const contextPlanSlice = mergeSpecs(
  spec({
    endpoints: use(tel, hubAuth).group({
      contextPlans: { body: ContextPlansQuery, response: ContextPlansPage, ws: 'contextPlans' },
      contextPlan: { body: ContextPlanGetArgs, response: ContextPlanView, ws: 'contextPlan' },
      answerPlan: { body: ContextAnswerArgs, response: ContextAnswerResult, ws: 'answerPlan' },
      /** The systems research may read with for the person (each with its read fns and instances), and the limits it gets. */
      planResearchChoices: { body: z.object({}), response: PlanResearchChoices, ws: 'planResearchChoices' },
      /** A plan's people-only notes for its viewer: each question's, each staged item's with its matches, and its last research's args (never read by a model). */
      planNotes: { body: ContextPlanRef, response: PlanNotesView, ws: 'planNotes' },
    }),
  }),
  spec({
    endpoints: use(tel, hubAuth, adminOnly).group({
      /** The plan agent's settings, its built-in instructions and defaults, and its versions. */
      planAgent: { body: z.object({}), response: PlanAgentView, ws: 'planAgent' },
      /** Save the plan agent's settings, or put them back to the defaults: the agent gets a new version either way. */
      setPlanAgent: { body: SetPlanAgentArgs, response: PlanAgentView, ws: 'setPlanAgent' },
    }),
  }),
);

/** Chat modes and contextors: model limits, and a dry run of what a message's prompt would hold. */
export const contextorSlice = mergeSpecs(
  spec({
    endpoints: use(tel, hubAuth).group({
      /** Each model's resolved limits with where each came from (every chat model but the deprecated when `model` is absent). */
      modelLimits: { body: z.object({ model: z.string().optional(), includeDeprecated: z.boolean().optional().describe('Also list deprecated models (left out by default); a model named in `model` is always answered.') }), response: z.array(ModelLimitsView), ws: 'modelLimits' },
      /** What the session's contextor would put in the prompt for this text, without calling the model. */
      previewSelection: { body: z.object({ session: SessionId, text: z.string() }), response: SelectionReport, ws: 'previewSelection' },
    }),
  }),
  spec({
    endpoints: use(tel, hubAuth, adminOnly).group({
      /** Set (or, with every field absent, clear) the limits of one model. */
      setModelLimits: { body: z.object({ model: z.string().min(1), limits: ModelLimits }), response: ModelLimitsView, ws: 'setModelLimits' },
      /** The whole request a session's agent would send for a new message (system prompt, tools, messages), without calling the model or keeping anything. */
      previewPrompt: { body: PromptPreviewQuery, response: PromptPreview, ws: 'previewPrompt' },
    }),
  }),
);

/** Model roles: which model and provider transcribes, dictates, speaks, describes images and reads text in them (admins); and the model pools. */
export const modelsSlice = spec({
  endpoints: use(tel, hubAuth, adminOnly).group({
    modelRoles: { body: z.object({}), response: z.array(ModelRoleView), ws: 'modelRoles' },
    setModelRole: { body: RoleChoice, response: ModelRoleView, ws: 'setModelRole' },
    clearModelRole: { body: z.object({ role: ModelRole }), response: ModelRoleView, ws: 'clearModelRole' },
    /** The model pools: models served by two or more instances of one system, each instance with its calls in flight and whether it is backed off. */
    modelPools: { body: z.object({}), response: z.array(ModelPoolView), ws: 'modelPools' },
  }),
});

/** Every model call of every modality, and fn metrics (admins). */
/**
 * The model calls list: a `ListQuery`, or one run's calls (`run`, which the list's fields don't carry). A model call in
 * a list is everything (it has no large fields).
 */
export const ModelCallQuery = PageRequest.extend({ run: RunId.optional(), query: ListQuery.optional() });
export type ModelCallQuery = z.infer<typeof ModelCallQuery>;

export const metricsSlice = spec({
  endpoints: use(tel, hubAuth, adminOnly).group({
    modelCalls: { body: ModelCallQuery, response: page(ModelCall), ws: 'modelCalls' },
    /** One model call (any modality) with its timings, units and cost. */
    modelCall: { body: z.object({ id: ModelCallId }), response: ModelCall, ws: 'modelCall' },
    fnMetrics: { body: FnMetricsQuery, response: z.array(FnMetrics), ws: 'fnMetrics' },
    /** One fn's daily rollups, oldest first, for its charts. */
    fnMetricsDays: { body: z.object({ fn: QualifiedName, days: z.number().int().min(1).max(365).optional() }), response: z.array(FnMetricsDay), ws: 'fnMetricsDays' },
  }),
});

/**
 * Hub MCPs (admins). `createMcp`, `rotateMcpSecret` and `createMcpSecret` return the secret: the only time it is shown.
 */
export const mcpsSlice = spec({
  endpoints: use(tel, hubAuth, adminOnly).group({
    mcps: { body: z.object({}), response: z.array(HubMcpView), ws: 'mcps' },
    /** One hub MCP as the admin list shows it. */
    mcp: { body: z.object({ mcp: HubMcpId }), response: HubMcpView, ws: 'mcp' },
    createMcp: { body: HubMcpInput, response: z.object({ mcp: HubMcpView, secret: z.string() }), ws: 'createMcp' },
    updateMcp: { body: HubMcpInput.partial().extend({ mcp: HubMcpId }), response: HubMcpView, ws: 'updateMcp' },
    /** A new secret; every open session of the MCP ends. */
    rotateMcpSecret: { body: z.object({ mcp: HubMcpId }), response: z.object({ secret: z.string() }), ws: 'rotateMcpSecret' },
    deleteMcp: { body: z.object({ mcp: HubMcpId }), response: z.object({ ok: z.boolean() }), ws: 'deleteMcp' },
    /** What draft rules would expose now, before saving. */
    previewMcp: { body: z.object({ rules: McpRules }), response: McpScopePreview, ws: 'previewMcp' },
    mcpSessions: { body: z.object({ mcp: HubMcpId }), response: z.array(McpSessionView), ws: 'mcpSessions' },
    /** An MCP's session secrets (each an extra secret for one remote session), newest first; never the secrets themselves. */
    mcpSecrets: { body: z.object({ mcp: HubMcpId }), response: z.array(McpSessionSecretView), ws: 'mcpSecrets' },
    /** A new secret for one remote session, with its label: the answer holds the secret, the only time it is shown. */
    createMcpSecret: { body: z.object({ mcp: HubMcpId, label: McpSecretLabel }), response: z.object({ item: McpSessionSecretView, secret: z.string() }), ws: 'createMcpSecret' },
    /** Revoke a session secret: calls with it are refused from now on; the main secret and other sessions are untouched. */
    revokeMcpSecret: { body: z.object({ mcp: HubMcpId, secret: McpSecretId }), response: z.object({ ok: z.boolean() }), ws: 'revokeMcpSecret' },
  }),
});

/** Pairing pages, a fleet's instances, and data exports (admins). */
export const packagingSlice = spec({
  endpoints: use(tel, hubAuth, adminOnly).group({
    /** One pairing request for the `/pair/:pairing` page, with what the system said about itself. */
    pairing: { body: z.object({ pairing: PairingId }), response: PairingRequest, ws: 'pairing' },
    instances: { body: z.object({ system: SystemName }), response: z.array(InstanceView), ws: 'instances' },
    /** Describe an instance for people and the agent (Admin › Systems › instance); blank goes back to its machine and roots. */
    describeInstance: { body: z.object({ system: SystemName, instance: InstanceName, description: z.string().max(INSTANCE_DESCRIPTION_MAX) }), response: InstanceView, ws: 'describeInstance' },
    /**
     * Turn one instance off for the whole hub, or on again (`InstanceRecord.off`, "Off (by an admin)"). Off stops its
     * process (the hub's own, through its host, or asked over its link), refuses its link until it is on again, routes
     * no call to it and lists it in no chat; it stays off across restarts. On starts the hub's own (or a hosted one)
     * again; one that runs elsewhere connects once it is started there. A chat's own choice of instances is separate.
     */
    switchInstance: { body: InstanceRef.extend({ on: z.boolean() }), response: InstanceView, ws: 'switchInstance' },
    /**
     * Install a package zip (`harness system pack`) uploaded with `upload`: checked (format, protocol, file hashes, no
     * path leaving the folder), placed under `systems/<name>/versions/<version>`, paired, configured and started. A
     * name already installed adds an instance (for a fleet); the same instance takes a newer version as an upgrade and
     * refuses anything else. `data` is a data export (`exportSystemData`) to restore into the new instance. `store` is
     * where the new instance's store lives, for a system that keeps one (with the system by default).
     */
    installPackage: {
      body: z.object({
        zip: ContentRef, instance: InstanceName.optional(), config: Json.optional(), data: ContentRef.optional(), autoStart: z.boolean().optional(),
        store: StorePlacementInput.optional(),
      }),
      response: InstanceRef,
      ws: 'installPackage',
    },
    /** Remove one instance. `keepStore` (default true) keeps its store, as `removeSystem` does; false deletes it. */
    removeInstance: { body: InstanceRef.extend({ keepStore: z.boolean().optional() }), response: z.object({ ok: z.boolean() }), ws: 'removeInstance' },
    /** Build 9: a new instance of a bundled fleet system (an MCP server, an API service), installed, paired and started. */
    addInstance: { body: AddInstance, response: InstanceRef, ws: 'addInstance' },
    /**
     * Zip an instance's data folder (its config only when `withSecrets`, since the hub can't tell secret fields apart).
     * Returns the zip's ref and a presigned download of it, which the CLI and the admin page fetch.
     */
    exportSystemData: { body: InstanceRef.extend({ withSecrets: z.boolean().optional() }), response: ContentRef.extend({ url: z.string() }), ws: 'exportSystemData' },
  }),
});

// ─── Build 3 slices ───────────────────────────────────────────────────────────

/**
 * The query standard: any list by the same `ListQuery` (`query`, also the hub fn `hub/query`; each list answers only
 * those who may read it through its own endpoint), the values a field takes for the search box, and the global fns
 * catalogue (admins).
 */
export const querySlice = mergeSpecs(
  spec({
    endpoints: use(tel, hubAuth).group({
      query: { body: QueryFnArgs, response: QueryFnResult, ws: 'query' },
      listValues: { body: ListValuesQuery, response: z.array(FieldValueOption), ws: 'listValues' },
    }),
  }),
  spec({
    endpoints: use(tel, hubAuth, adminOnly).group({
      /** Every fn of every system, with its stats, by the `fns` list's fields. */
      fns: { body: ListQuery, response: page(FnRecord), ws: 'fns' },
      /** Every model the providers offer, with the roles each fills, by the `models` list's fields (`model-list.ts`). */
      modelList: { body: ListQuery, response: page(ModelListRow), ws: 'modelList' },
    }),
  }),
);

/**
 * The suggestion decision model (admins): read and set it, and try it on a message without sending; and the search
 * decisions, who filters the hits of a search of fns and of context.
 */
export const suggestionsSlice = spec({
  endpoints: use(tel, hubAuth, adminOnly).group({
    suggestDecision: { body: z.object({}), response: SuggestDecisionView, ws: 'suggestDecision' },
    setSuggestDecision: { body: SuggestDecision, response: SuggestDecisionView, ws: 'setSuggestDecision' },
    /** Who filters search hits, for fns and for context. */
    searchDecisions: { body: z.object({}), response: SearchDecisionsView, ws: 'searchDecisions' },
    /** Set who filters one item kind's search hits; answers both settings. */
    setSearchDecision: { body: SetSearchDecision, response: SearchDecisionsView, ws: 'setSearchDecision' },
    /** What would be suggested for `text` in `session` now, used and not, with reasons. */
    previewSuggestions: { body: z.object({ session: SessionId, text: z.string().min(1) }), response: SuggestionRecord, ws: 'previewSuggestions' },
  }),
});

/** The index's embedders (admins): the pair, every embedder with why it can't be picked, the spaces and the pools; and setting it. */
export const embedderSlice = spec({
  endpoints: use(tel, hubAuth, adminOnly).group({
    /** The embedder setting: the chosen embedder and where the choice came from, every connected embedder, and the space search reads now. */
    embedder: { body: z.object({}), response: EmbedderView, ws: 'embedder' },
    setEmbedder: { body: EmbedderChoice, response: z.union([EmbedderView, z.object({ problem: z.string() })]), ws: 'setEmbedder' },
  }),
});

/** Where the index embeds images (admins): the setting with the image-able embedders and the space in use, and setting it. */
export const imageEmbeddingSlice = spec({
  endpoints: use(tel, hubAuth, adminOnly).group({
    /** The image embedding setting: the stored choice, the text embedder, the embedders that take images, and what is in use. */
    imageEmbedding: { body: z.object({}), response: ImageEmbeddingView, ws: 'imageEmbedding' },
    setImageEmbedding: { body: ImageEmbedding, response: ImageEmbeddingView, ws: 'setImageEmbedding' },
  }),
});

/** The admin's compaction defaults as stored, with who set them, and the hub's own defaults under them. */
export const HubCompactionView = z.object({ value: CompactionSettings, setBy: ActorId.optional(), updatedAt: Timestamp.optional(), defaults: ResolvedCompaction });
export type HubCompactionView = z.infer<typeof HubCompactionView>;

/** A person's own compaction settings, and what they resolve to with the admin's and the hub's under them. */
export const MyCompactionView = z.object({ value: CompactionSettings, resolved: ResolvedCompaction });
export type MyCompactionView = z.infer<typeof MyCompactionView>;

/**
 * Chat compaction: a chat's compactions and settings, compacting it now (or before a model switch), undoing one, a
 * person's own settings; the admin's defaults are read by everyone and set by admins.
 */
export const compactionSlice = mergeSpecs(
  spec({
    endpoints: use(tel, hubAuth).group({
      /** A chat's compactions (oldest first), its settings and where each came from, and its prompt's size against its model's window. */
      compactions: { body: z.object({ session: SessionId }), response: CompactionsView, ws: 'compactions' },
      /**
       * Compact a chat now (Compact now), or before switching it to `switchTo`: then the summary is written by the model
       * being switched from, which can hold the chat, and the chat's model is set once it is done. Refused (409) while
       * the chat is answering.
       */
      compact: { body: z.object({ session: SessionId, switchTo: ModelChoice.optional() }), response: Compaction, ws: 'compact' },
      /** Whether switching a chat to `model` would compact it first, with its size, the new window and the estimated cost. */
      compactionCheck: { body: z.object({ session: SessionId, model: ModelChoice }), response: CompactionCheck, ws: 'compactionCheck' },
      /** Undo the compaction in force: the model reads the full messages again. Refused (409) when they wouldn't fit the chat's model. */
      undoCompaction: { body: z.object({ compaction: Compaction.shape.id }), response: Compaction, ws: 'undoCompaction' },
      /** Your own compaction settings (each left out comes from the admin's, then the hub's). */
      myCompaction: { body: z.object({}), response: MyCompactionView, ws: 'myCompaction' },
      setMyCompaction: { body: z.object({ value: CompactionSettings }), response: MyCompactionView, ws: 'setMyCompaction' },
      /** The admin's compaction defaults, with the hub's under them. */
      hubCompaction: { body: z.object({}), response: HubCompactionView, ws: 'hubCompaction' },
    }),
  }),
  spec({
    endpoints: use(tel, hubAuth, adminOnly).group({
      /** Set the hub's compaction defaults (a person's and a chat's own still win). */
      setHubCompaction: { body: z.object({ value: CompactionSettings }), response: HubCompactionView, ws: 'setHubCompaction' },
    }),
  }),
);

/**
 * Chats in and out (`chat-transfer.ts`): one chat as Markdown or JSON (also the hub fn `hub/chat_export`), several as a
 * zip with their files, and importing ChatGPT's, Claude's or a fnloom chat's export as chats of the person's own.
 */
export const chatTransferSlice = spec({
  endpoints: use(tel, hubAuth).group({
    /** One chat the person sees as Markdown (to read) or JSON (lossless): the file's name, type and text. */
    chatExport: { body: ChatExportArgs, response: ChatExportFile, ws: 'chatExport' },
    /** Chats of the person's own (some, or all) as a zip of Markdown and JSON, with their files when asked; a download link to it. */
    chatsExport: { body: ChatsExportArgs, response: ChatsExported, ws: 'chatsExport' },
    /** Import an uploaded export's conversations as chats of the person's own, in a folder, archived unless asked not to. */
    chatImport: { body: ChatImportArgs, response: ChatImportResult, ws: 'chatImport' },
  }),
});

/**
 * Limits (`limits.ts`): everyone signed in reads the admin's ceilings and defaults (a limit dialog's range) and may
 * change a limit within them, of their own turn or subagent (an admin past them); asks the admins for more room on one
 * they can't; admins set the ceilings.
 */
export const limitsSlice = mergeSpecs(
  spec({
    endpoints: use(tel, hubAuth).group({
      /** The turn and subagent ceilings and the subagent defaults as set, every limit in force with where it comes from (env var, admin, none), and who set them. */
      limitSettings: { body: z.object({}), response: LimitSettingsView, ws: 'limitSettings' },
      /** Raise a running or stopped turn's or subagent's limit, or a chat's own turn limit from now on; optionally carry on at once. */
      changeLimit: { body: ChangeLimitBody, response: ChangeLimitResult, ws: 'changeLimit' },
      /** Ask the admins for more room on a limit this person can't change. */
      requestLimit: { body: RequestLimitBody, response: z.object({ asked: z.number().int() }), ws: 'requestLimit' },
      /** A subagent as its card and opened chat show it: its limits, what it has used, how it stopped (by its call, agent run or chat). */
      subagentView: { body: z.object({ run: RunId.optional(), session: SessionId.optional() }), response: SubagentView, ws: 'subagentView' },
    }),
  }),
  spec({
    endpoints: use(tel, hubAuth, adminOnly).group({
      /** Set the turn and subagent ceilings and the subagent defaults. */
      setLimitSettings: { body: z.object({ value: LimitSettings }), response: LimitSettingsView, ws: 'setLimitSettings' },
    }),
  }),
);

/** Your own chat view preferences (which cards start collapsed, how diffs show, hiding reasoning), kept across devices. */
export const chatViewSlice = mergeSpecs(
  spec({
    endpoints: use(tel, hubAuth).group({
      myChatView: { body: z.object({}), response: ChatViewPrefs, ws: 'myChatView' },
      /** Replace your chat view preferences; answers them as saved. A setting your admin locked can't change (403). */
      setMyChatView: { body: ChatViewPrefs, response: ChatViewPrefs, ws: 'setMyChatView' },
      /** Your chat settings policy: each setting an admin gave a default, locked or hid for you (`chat-settings.ts`). */
      myChatPolicy: { body: z.object({}), response: ChatPolicyView, ws: 'myChatPolicy' },
    }),
  }),
  spec({
    endpoints: use(tel, hubAuth, adminOnly).group({
      /** The chat settings policy as an admin set it: everyone's rules and each person's or group's. */
      chatSettingsPolicy: { body: z.object({}), response: ChatSettingsPolicyView, ws: 'chatSettingsPolicy' },
      /** Replace the chat settings policy (a default that doesn't fit its setting is refused). */
      setChatSettingsPolicy: { body: z.object({ value: ChatSettingsPolicy }), response: ChatSettingsPolicyView, ws: 'setChatSettingsPolicy' },
    }),
  }),
);

/** Images from outside the hub in markdown: everyone signed in reads the setting (their chat follows it); admins set it. */
export const outsideImagesSlice = mergeSpecs(
  spec({
    endpoints: use(tel, hubAuth).group({
      /** Whether the chat loads images from other hosts at once or asks first, with who set it. */
      outsideImages: { body: z.object({}), response: OutsideImagesView, ws: 'outsideImages' },
    }),
  }),
  spec({
    endpoints: use(tel, hubAuth, adminOnly).group({
      /** Set whether the chat loads images from other hosts at once (`always`) or asks first (`ask`). */
      setOutsideImages: { body: z.object({ value: OutsideImages }), response: OutsideImagesView, ws: 'setOutsideImages' },
    }),
  }),
);

/**
 * Spending (`spending.ts`), from the model calls' recorded costs: a chat's whole cost for its status bar, a person's
 * own spending and the setting saying what people see of it for everyone signed in; spend by provider, model, person
 * and chat, tool usage and the setting itself for admins. The request cost warning (`request-warning.ts`): its
 * threshold and a draft's estimate for everyone signed in, setting the threshold for admins.
 */
export const spendingSlice = mergeSpecs(
  spec({
    endpoints: use(tel, hubAuth).group({
      /** A chat's whole cost (its subagents, summaries and background work too) with its breakdown; every figure 0 and `hidden` when the hub doesn't show this person spending. */
      sessionCost: { body: z.object({ session: SessionId }), response: SessionCost, ws: 'sessionCost' },
      /** What people who aren't admins see of spending. */
      spendingVisibility: { body: z.object({}), response: SpendingVisibilityView, ws: 'spendingVisibility' },
      /** The person's own spending by chat or by model over a period (refused when the hub shows people none). */
      mySpending: { body: z.object({ by: z.enum(['chat', 'model']), period: SpendPeriod.default('month') }), response: SpendReport, ws: 'mySpending' },
      /** Whether drafts are warned over a cost threshold, and the threshold (left out for someone shown no cost figures). */
      requestWarning: { body: z.object({}), response: RequestWarningView, ws: 'requestWarning' },
      /** A draft's estimated cost for one model request, and whether it is over the threshold (`request-warning.ts`). */
      requestEstimate: { body: RequestEstimateQuery, response: RequestEstimate, ws: 'requestEstimate' },
    }),
  }),
  spec({
    endpoints: use(tel, hubAuth, adminOnly).group({
      /** Spend by provider, model, person or chat over a period, with calls, failed calls, tokens and a trend per group. */
      spending: { body: SpendQuery, response: SpendReport, ws: 'spending' },
      /** Set what people who aren't admins see of spending. */
      setSpendingVisibility: { body: z.object({ value: SpendingVisibility }), response: SpendingVisibilityView, ws: 'setSpendingVisibility' },
      /** Set the threshold drafts are warned over (none: off). */
      setRequestWarning: { body: z.object({ value: RequestWarning }), response: RequestWarningView, ws: 'setRequestWarning' },
      /** Cost and tokens by fn over a period, with flags and the largest single results. */
      toolUsage: { body: ToolUsageQuery, response: ToolUsageReport, ws: 'toolUsage' },
    }),
  }),
);

/**
 * Which model a chat uses (`model-visibility.ts`): the setting saying who sees model names, the model a chat's next
 * turn will use, and the models behind its answers, for everyone signed in (blank for someone the setting hides them
 * from); setting it for admins.
 */
export const modelVisibilitySlice = mergeSpecs(
  spec({
    endpoints: use(tel, hubAuth).group({
      /** Who sees which model a chat uses, and whether the person asking does. */
      modelVisibility: { body: z.object({}), response: ModelVisibilityView, ws: 'modelVisibility' },
      /** The model a chat's next turn will use and what its newest model call used (only `shown: false` when the hub hides models from this person). */
      chatModel: { body: z.object({ session: SessionId }), response: ChatModelView, ws: 'chatModel' },
      /** The models that wrote some answers of a chat, each with its calls, failures and whether a subagent made them. */
      answerModels: { body: AnswerModelsQuery, response: AnswerModels, ws: 'answerModels' },
    }),
  }),
  spec({
    endpoints: use(tel, hubAuth, adminOnly).group({
      /** Set who sees which model a chat uses (admins always do). */
      setModelVisibility: { body: z.object({ value: ModelVisibility }), response: ModelVisibilityView, ws: 'setModelVisibility' },
    }),
  }),
);

/**
 * Chat suggestions after an agent's turn: everyone signed in reads the setting; admins set it (on or off, how many, and
 * how many characters of the conversation the Chat suggestions role's model reads).
 */
export const chatSuggestionsSlice = mergeSpecs(
  spec({
    endpoints: use(tel, hubAuth).group({
      /** The chat suggestions setting, with who set it. */
      chatSuggestions: { body: z.object({}), response: ChatSuggestionsView, ws: 'chatSuggestions' },
    }),
  }),
  spec({
    endpoints: use(tel, hubAuth, adminOnly).group({
      /** Set chat suggestions: on or off, at most how many per turn (0 offers none), and how much of the conversation the model reads. */
      setChatSuggestions: { body: z.object({ value: ChatSuggestionsSetting }), response: ChatSuggestionsView, ws: 'setChatSuggestions' },
    }),
  }),
);

/**
 * How long the hub waits on a chat model call's stream (`model-wait.ts`): everyone signed in reads the setting; admins
 * set it (seconds before a call that sends nothing is stopped and tried again, how many tries, and when the chat says
 * it is still waiting).
 */
export const modelWaitSlice = mergeSpecs(
  spec({
    endpoints: use(tel, hubAuth).group({
      /** The model wait setting, what is in force, the hub's defaults, and who set it. */
      modelWait: { body: z.object({}), response: ModelWaitView, ws: 'modelWait' },
    }),
  }),
  spec({
    endpoints: use(tel, hubAuth, adminOnly).group({
      /** Set how long a chat model call may send nothing before it is stopped and its step tried again (unset fields: the hub's defaults). */
      setModelWait: { body: z.object({ value: ModelWaitSetting }), response: ModelWaitView, ws: 'setModelWait' },
    }),
  }),
);

/** An admin's edit of an action's templates: saved when every template passes its check, else the problems and nothing saved. */
export const ActionTemplatesEdit = z.object({ view: ActionTemplatesView, problems: z.array(ActionTemplateProblem) });
export type ActionTemplatesEdit = z.infer<typeof ActionTemplatesEdit>;

/**
 * Action messages (admins): whether a model writes the status words of actions that don't come from fns (MCP tools),
 * once per action as templates or per call as live words; and one MCP server's actions with their templates, which an
 * admin edits, resets to what the model wrote, or has written again.
 */
export const actionMessagesSlice = spec({
  endpoints: use(tel, hubAuth, adminOnly).group({
    actionMessages: { body: z.object({}), response: ActionMessagesView, ws: 'actionMessages' },
    setActionMessages: { body: z.object({ value: ActionMessagesSettings }), response: ActionMessagesView, ws: 'setActionMessages' },
    /** The outside actions of a system's instance (an MCP server), each with its current templates when written. */
    actionTemplates: { body: z.object({ system: SystemName, instance: InstanceName.optional() }), response: z.array(ActionTemplatesView), ws: 'actionTemplates' },
    /** Save an admin's templates for an action's current version (each form left out uses the generic words). */
    editActionTemplates: { body: z.object({ fn: QualifiedName, templates: ActionTemplates }), response: ActionTemplatesEdit, ws: 'editActionTemplates' },
    /** Drop an admin's edits: what the model wrote is used again. */
    resetActionTemplates: { body: z.object({ fn: QualifiedName }), response: ActionTemplatesView, ws: 'resetActionTemplates' },
    /** Have the model write an action's templates again now (an admin's edits go). Refused (409) without a model. */
    rewriteActionTemplates: { body: z.object({ fn: QualifiedName }), response: ActionTemplatesView, ws: 'rewriteActionTemplates' },
  }),
});

/** HTTPS on the hub's port: everyone signed in reads it (Settings › App shows how to use it on a phone); admins switch it. */
export const httpsSlice = mergeSpecs(
  spec({
    endpoints: use(tel, hubAuth).group({
      /** HTTPS on the hub's port as Settings shows it: whether it is on and who switched it, and the certificate in use. */
      https: { body: z.object({}), response: HttpsView, ws: 'https' },
    }),
  }),
  spec({
    endpoints: use(tel, hubAuth, adminOnly).group({
      /** Switch HTTPS on the hub's port on or off; it applies to the next connection, with no restart. */
      setHttps: { body: z.object({ on: z.boolean() }), response: HttpsView, ws: 'setHttps' },
      /**
       * Make a one-tap sign-in link for a phone (the QR code in Settings › App): a random token that signs the admin who
       * made it in once, within a few minutes (`redeemPhoneSignIn`). The token is in this answer only.
       */
      createPhoneSignIn: { body: z.object({}), response: PhoneSignInMade, ws: 'createPhoneSignIn' },
    }),
  }),
);

/**
 * Workers (admins): the switch, the workers (local and remote), the pools and their queues, dead letters, join tokens
 * for remote workers, and how responsive the hub is.
 */
export const workersSlice = spec({
  endpoints: use(tel, hubAuth, adminOnly).group({
    /** The Workers page: the switch, the connected workers, the queue and the event loop's numbers. */
    workers: { body: z.object({}), response: WorkersView, ws: 'workers' },
    /** Turn handing heavy work to workers on or off; off, the hub does it itself, as before, and the local workers end. */
    setWorkers: { body: WorkersSetting, response: WorkersView, ws: 'setWorkers' },
    /** Pause a pool (its queued tasks wait; a person waiting has theirs done in the hub) or let it run again. */
    pauseWorkerPool: { body: z.object({ pool: WorkerPoolName, paused: z.boolean() }), response: WorkersView, ws: 'pauseWorkerPool' },
    /** Try a dead letter again (queued afresh), or drop it. */
    retryWorkerTask: { body: z.object({ id: z.string().min(1).max(64) }), response: WorkersView, ws: 'retryWorkerTask' },
    dropWorkerTask: { body: z.object({ id: z.string().min(1).max(64) }), response: WorkersView, ws: 'dropWorkerTask' },
    /** Make a join token for remote workers: the token is in the answer, once. */
    addWorkerToken: { body: WorkerTokenInput, response: WorkerTokenMade, ws: 'addWorkerToken' },
    /** Revoke a join token: no new worker joins with it, and workers connected with a reusable one are let go. */
    revokeWorkerToken: { body: z.object({ id: WorkerTokenId }), response: WorkersView, ws: 'revokeWorkerToken' },
    /** Remove a remote worker that joined: its key is no longer let in, and its connection is closed. */
    removeRemoteWorker: { body: z.object({ id: RemoteWorkerId }), response: WorkersView, ws: 'removeRemoteWorker' },
    /** Keep this many worker replicas of an installed system's instance (0 removes them): extra copies serving its heavy fns. */
    setSystemReplicas: { body: z.object({ system: SystemName, instance: InstanceName.optional(), count: z.number().int().min(0).max(16) }), response: WorkersView, ws: 'setSystemReplicas' },
  }),
});

/** Auto-pair secrets (admins): list them (no secret is ever shown) and revoke one. */
export const autoPairSlice = spec({
  endpoints: use(tel, hubAuth, adminOnly).group({
    autoPairs: { body: z.object({ system: SystemName.optional() }), response: z.array(AutoPairView), ws: 'autoPairs' },
    revokeAutoPair: { body: z.object({ id: AutoPairId }), response: z.object({ ok: z.boolean() }), ws: 'revokeAutoPair' },
  }),
});

// ─── Build 4 slices ───────────────────────────────────────────────────────────

/**
 * Visibility: whether the hub has more than one person (the controls show only then), a target's visibility, and
 * setting it (its owner or an admin). The hub enforces it everywhere; this slice only reads and writes it.
 */
export const accessSlice = spec({
  endpoints: use(tel, hubAuth).group({
    /** Whether the hub has more than one person (the web shows who-can-see controls only then). */
    accessInfo: { body: z.object({}), response: AccessInfo, ws: 'accessInfo' },
    /** Who can see each of up to 200 items, and whether the person may change it (its owner or an admin). */
    access: { body: z.object({ targets: z.array(AccessTarget).min(1).max(200) }), response: z.array(AccessView), ws: 'access' },
    setAccess: { body: z.object({ target: AccessTarget, sharing: Sharing.omit({ owner: true }) }), response: AccessView, ws: 'setAccess' },
  }),
});

/**
 * Per-person systems: their pages (each `connect` system with the asker's connections), connecting (the URL to send the
 * person to; the provider redirects back to the hub's `/connect/callback`; or `form` for a key form), changing a
 * connection's settings, fn switches and sharing, and disconnecting. Every person, own connections only.
 */
export const connectionsSlice = mergeSpecs(spec({
  endpoints: use(tel, hubAuth).group({
    /** The per-person systems the person may see, each with their own connections to it. */
    connectPages: { body: z.object({}), response: z.array(ConnectPage), ws: 'connectPages' },
    // HTTP only: the answer sets the cookie that ties the provider's sign-in to this browser (`/connect/callback` checks it)
    /** Connect the person's own account to a system: a provider sign-in URL to open (tied to this browser by a cookie), or the connection when a form is enough. */
    connect: {
      body: z.object({
        system: SystemName, instance: InstanceName.optional(), key: ConnectKey.optional(), form: Json.optional(),
        /** A sign-in the hub makes (`flow: 'provider'`): through fnloom Connect or the hub's own client (absent: its own when it has one). */
        via: z.enum(['fnloom', 'hub']).optional(),
        /** A path in the app to come back to after the sign-in; absent: the system's connect page. */
        returnTo: AppPath.optional(),
        /** Signing in to one of the person's own accounts again (it expired): the provider is pointed at it; absent: adding an account (the provider's account chooser). */
        renew: ConnectionId.optional(),
      }),
      response: z.union([z.object({ url: HttpUrl }), z.object({ connection: ConnectionView })]), ws: 'connect', httpOnly: true,
    },
    /** Sign in for a source kind that signs in (its provider and scopes): the URL to open, tied to this browser by a cookie. */
    connectSource: {
      body: z.object({
        kind: SourceKind, via: z.enum(['fnloom', 'hub']).optional(), returnTo: AppPath.optional(),
        /**
         * Sign in again to one of the person's own accounts with the kind's provider (from `sourceConnections`: a connect
         * page's account or another source's sign-in), asking for what it has and what the kind needs too; absent: add one.
         */
        renew: ConnectionId.optional(),
      }),
      response: z.object({ url: HttpUrl }), ws: 'connectSource', httpOnly: true,
    },
    /**
     * Sign in with a code through fnloom.com (a system's provider sign-in, `system`, or a source kind's, `kind`): the
     * code to show and the link to open on any device. The hub polls fnloom.com itself; `connectCodeStatus` says how
     * it stands. For a browser fnloom.com can't send back to the hub (a phone on plain http, a Tailscale address).
     */
    connectCode: {
      body: z.object({
        system: SystemName.optional(), kind: SourceKind.optional(), instance: InstanceName.optional(), key: ConnectKey.optional(),
        /** Signing in to one of the person's own accounts again: fnloom.com points the provider at it. */
        renew: ConnectionId.optional(),
      }).refine((b) => (b.system === undefined) !== (b.kind === undefined), 'Name the system or the source kind, one of them.'),
      response: CodeSignIn, ws: 'connectCode',
    },
    /** How the person's own code sign-in stands: waiting, connected (with the account), or ended and why. */
    connectCodeStatus: { body: z.object({ id: ConnectionId }), response: CodeSignInStatus, ws: 'connectCodeStatus' },
    /** Stop waiting for the person's own code sign-in: the code is forgotten and nothing connects. */
    cancelConnectCode: { body: z.object({ id: ConnectionId }), response: z.object({ ok: z.boolean() }), ws: 'cancelConnectCode' },
    /** A pasted token for a source kind that takes one (a self-hosted GitHub or GitLab at `baseUrl`), checked with the provider first. */
    connectToken: { body: z.object({ kind: SourceKind, token: z.string().min(1).max(4000), baseUrl: SecureBaseUrl.optional() }), response: ConnectionView, ws: 'connectToken' },
    /** The ways a person can sign in to a provider on this hub: fnloom Connect, the hub's own client. */
    signInWays: { body: z.object({ provider: ConnectProvider, scopes: z.array(z.string().max(300)).max(40).optional(), fnloomScopes: z.array(z.string().max(300)).max(40).optional() }), response: z.object({ fnloom: z.boolean(), hub: z.boolean(), why: z.string().optional() }), ws: 'signInWays' },
    /**
     * The person's own accounts with a source kind's provider, to pick one for a source: their connect pages' accounts
     * and other sources' sign-ins, each account once, with the scopes the kind needs that one wasn't granted.
     */
    sourceConnections: { body: z.object({ kind: SourceKind }), response: z.array(SourceSignIn), ws: 'sourceConnections' },
    updateConnection: { body: ConnectionChange, response: ConnectionView, ws: 'updateConnection' },
    disconnect: { body: z.object({ connection: ConnectionId }), response: z.object({ ok: z.boolean() }), ws: 'disconnect' },
    /** The person's own context sources that sign in with one of their accounts: what disconnecting it would pause, to say so first. */
    connectionSources: { body: z.object({ connection: ConnectionId }), response: z.array(ConnectionSource), ws: 'connectionSources' },
  }),
}), spec({
  /**
   * Admins: Settings › Sign-in apps. Per provider, sign in through fnloom.com (fnloom Connect, when it signs in to that
   * provider with the scopes needed here) or the hub's own OAuth app (a client id and secret an admin enters). Switching
   * asks the people who signed in the other way to connect again.
   */
  endpoints: use(tel, hubAuth, adminOnly).group({
    signInApps: { body: z.object({}), response: z.array(SignInAppView), ws: 'signInApps' },
    setSignInApp: { body: SignInAppInput, response: z.array(SignInAppView), ws: 'setSignInApp' },
    clearSignInApp: { body: z.object({ provider: ConnectProvider }), response: z.array(SignInAppView), ws: 'clearSignInApp' },
    /** "Check this app": ask the provider whether a client id and secret are good, with no one signing in. */
    checkSignInApp: { body: SignInAppCheckInput, response: SignInAppCheck, ws: 'checkSignInApp' },
  }),
}));

/** Pickers: options for a search-as-you-type multi-select, or the labels of values already picked. */
export const pickerSlice = spec({
  endpoints: use(tel, hubAuth).group({
    pick: { body: PickQuery, response: z.array(PickOption), ws: 'pick' },
  }),
});

/**
 * The calendar's other sources (`calendar.ts`): every read fn tagged `calendar` the signed-in person may use, and the
 * entries those asked give for a range, each asked as that person (a quiet read); a source that fails is named in
 * `problems` and the others still answer. A range longer than 100 days, or that ends before it starts, is refused.
 */
export const calendarSlice = spec({
  endpoints: use(tel, hubAuth).group({
    calendarEntries: { body: CalendarEntriesQuery, response: CalendarEntries, ws: 'calendarEntries' },
  }),
});

// ─── Build 5 slices ───────────────────────────────────────────────────────────

/**
 * Approvals by run: the approval of each named run the signed-in person may see, with its preview. The admin
 * runs list finds waiting runs (`status` is `awaiting-approval`, in any session or none); `approve` answers them.
 */
export const approvalsSlice = spec({
  endpoints: use(tel, hubAuth).group({
    /** The approvals of up to 200 runs: every one of a run the person may see, and of others only those they are an approver of. */
    approvals: { body: z.object({ runs: z.array(RunId).min(1).max(200) }), response: z.array(Approval), ws: 'approvals' },
  }),
});

/** Registries: the entries every connected system contributes to a registry, and the systems' pages, so the app loads their bundles. */
export const registriesSlice = spec({
  endpoints: use(tel, hubAuth).group({
    /** What connected systems the person may see add to a registry, leaving out systems only installed and items switched off. */
    contributions: { body: z.object({ registry: QualifiedName }), response: z.array(ContributionView), ws: 'contributions' },
    /** The pages of the live systems the person may see and open (item 9), for the nav and `/s/<system>/<page>`. */
    systemPages: { body: z.object({}), response: z.array(SystemPageView), ws: 'systemPages' },
    /**
     * The instances of a system the person sees, for its pages' pickers (a fleet: one fs per machine): each one's name,
     * what it said about itself, whether it is connected and its version. None for a system they may not see.
     */
    systemInstances: { body: z.object({ system: SystemName }), response: z.array(PageInstance), ws: 'systemInstances' },
  }),
});

/**
 * Fns (build 5 feedback): search fns and context in the hub's database, page a fn's examples, read a fn's facts (with
 * a call's cost estimate), send the browser's logs and traffic, and the auto classifier setting (admins).
 */
export const fnsSlice = mergeSpecs(
  spec({
    endpoints: use(tel, hubAuth).group({
      searchFns: { body: FnSearchQuery, response: FnSearchPage, ws: 'searchFns' },
      fnExamples: { body: FnExamplesQuery, response: FnExamplesPage, ws: 'fnExamples' },
      /** A fn's facts; with `args`, the cost estimate is for that call. */
      fnFacts: { body: z.object({ fn: QualifiedName, args: Json.optional() }), response: FnFacts, ws: 'fnFacts' },
      /**
       * The fns model names mean, by the hub's registry (cut names can't be read back by rule): for the LLM call view's
       * tool names. A name that means no fn the person may see is left out.
       */
      fnsOfModelNames: { body: z.object({ names: z.array(z.string().min(1).max(64)).min(1).max(200) }), response: z.record(z.string(), QualifiedName), ws: 'fnsOfModelNames' },
      /** The fns the signed-in person saved (they own), newest change first: their My fns page. */
      myFns: { body: z.object({}), response: z.array(MyFn), ws: 'myFns' },
      clientLogs: { body: ClientLogBatch, response: ClientLogReceipt, ws: 'clientLogs' },
    }),
  }),
  spec({
    endpoints: use(tel, hubAuth, adminOnly).group({
      /** The setting for classifying fns' facts automatically, with who set it. */
      autoClassifier: { body: z.object({}), response: AutoClassifierView, ws: 'autoClassifier' },
      setAutoClassifier: { body: AutoClassifier, response: AutoClassifierView, ws: 'setAutoClassifier' },
    }),
  }),
);

/**
 * The file explorer: browse and read a system's resources live (an fs instance's files), routed to the
 * system that serves the URI as the signed-in person may see it. Nothing is imported or stored in the hub.
 */
export const explorerSlice = spec({
  endpoints: use(tel, hubAuth).group({
    exploreRoots: { body: z.object({ system: SystemName, instance: InstanceName.optional() }), response: z.array(ResourceRoot), ws: 'exploreRoots' },
    exploreList: { body: z.object({ uri: ResourceUri, cursor: z.string().optional() }), response: page(ResourceStat), ws: 'exploreList' },
    /** One file's text (or bytes by content ref), with no resource made of it. */
    exploreRead: { body: z.object({ uri: ResourceUri, want: z.array(ReadWant).min(1) }), response: ResourceRead, ws: 'exploreRead' },
  }),
});

/**
 * Review and go live (build 7, admins): what a system declares, its install checks and pending changes; going live or
 * approving a pending review by the hash reviewed; test calls while installed; the refusals the hub logged.
 */
export const reviewSlice = spec({
  endpoints: use(tel, hubAuth, adminOnly).group({
    /** What the review page shows about one system: its stage, contract, fn facts, install checks, what is live and what waits, what is switched off, and its recent refusals. */
    systemReview: { body: z.object({ system: SystemName }), response: SystemReview, ws: 'systemReview' },
    /** Refused (409) when the system's contract hash is no longer `hash`. */
    goLive: { body: GoLiveRequest, response: z.object({ stage: SystemStage, hash: z.string() }), ws: 'goLive' },
    /** Approve the pending review (same body as going live), or drop it: the live version stays and the changes stay off. */
    approveReview: { body: GoLiveRequest, response: z.object({ hash: z.string() }), ws: 'approveReview' },
    /** Decline a system's pending changes: the live version stays and the changed items stay switched off. Refused (409) when nothing waits or the changes moved since `hash`. */
    rejectReview: { body: z.object({ system: SystemName, hash: z.string().min(1) }), response: z.object({ ok: z.boolean() }), ws: 'rejectReview' },
    /** Approve some pending changes and decline others (the rest keep waiting); refused (409) when they moved since `hash`. */
    decideReview: { body: ReviewDecision, response: ReviewDecided, ws: 'decideReview' },
    /** Run a fn of an installed system (or a pending item) as the admin, marked as a test. */
    testCall: { body: TestCallRequest, response: z.object({ run: RunId }), ws: 'testCall' },
    refusals: { body: RefusalQuery, response: RefusalPage, ws: 'refusals' },
  }),
});

/** The graph of systems' items and how they connect, as the signed-in person may see it. */
export const graphSlice = spec({
  endpoints: use(tel, hubAuth).group({
    graph: { body: GraphQuery, response: GraphPage, ws: 'graph' },
  }),
});

/**
 * What `hub/ctx_injections_list` takes: one agent's injections, one item's (with its targets), both, or every one; as a
 * new chat in `mode` with `fnMode` would get them (defaults: the agent's own mode, no fn setting).
 */
export const InjectionsQuery = z.object({
  agent: QualifiedName.optional(),
  context: QualifiedName.optional(),
  /** The chat mode to show it in (an item may be for one mode only, and fn names are spelled as that mode's tools). */
  mode: ChatModeType.optional(),
  /** The chat's fn setting (`read` leaves out items whose fns write). */
  fnMode: ChatFnMode.optional(),
});
export type InjectionsQuery = z.infer<typeof InjectionsQuery>;

/**
 * Injected context (admins): what is injected into each agent (`hub/llm` fn) as the model would read it, each item's
 * state and why it is left out, and for one item its targets and the agents each hits; and an admin's per-agent
 * switch and order for one item (`injectionSettings`).
 */
export const injectionsSlice = spec({
  endpoints: use(tel, hubAuth, adminOnly).group({
    /** One agent's injections (`agent`), one item's in every agent it reaches with its targets (`context`), both, or all. */
    injections: { body: InjectionsQuery, response: InjectionsPage, ws: 'injections' },
    /** Switch one item on or off for one agent and/or give it another order there (`order: null` goes back to the declared one). */
    setInjection: { body: SetInjection, response: InjectionView, ws: 'setInjection' },
  }),
});

// ─── Build 8 ──────────────────────────────────────────────────────────────────

/** The hub's display name: anyone may read it (the sign-in page shows it); admins set it. The hub's default time zone: admins read and set it. */
export const identitySlice = mergeSpecs(
  spec({
    endpoints: use(tel).group({
      /** The hub's display name, where it came from, and its version. */
      identity: { method: 'GET', response: HubIdentity, ws: 'identity' },
    }),
  }),
  spec({
    endpoints: use(tel, hubAuth, adminOnly).group({
      setHubName: { body: SetHubName, response: HubIdentity, ws: 'setHubName' },
      /** The hub's default time zone in use, where it came from, and the env's and the machine's. */
      hubTimeZone: { body: z.object({}), response: HubTimeZoneView, ws: 'hubTimeZone' },
      /** Set the hub's default time zone (a zone the hub doesn't know: 400), or clear it (`null`) to go back to `FNLOOM_TIME_ZONE` or the machine's. */
      setHubTimeZone: { body: SetHubTimeZone, response: HubTimeZoneView, ws: 'setHubTimeZone' },
    }),
  }),
);

/** Any item's version history (fns, types, context, kinds, commands, components, examples, providers, ...). */
export const versionsSlice = spec({
  endpoints: use(tel, hubAuth).group({
    itemVersions: { body: ItemVersionsQuery, response: ItemVersionsPage, ws: 'itemVersions' },
  }),
});

/** The data system: stored types and their records, as the signed-in person (`data.ts`). */
export const dataSlice = spec({
  endpoints: use(tel, hubAuth).group({
    dataSets: { body: DataSetQuery, response: DataSetPage, ws: 'dataSets' },
    records: { body: RecordQuery, response: RecordPage, ws: 'records' },
    record: { body: RecordGet, response: z.object({ record: DataRecord.optional() }), ws: 'record' },
    recordTable: { body: RecordTableQuery, response: ResultTable, ws: 'recordTable' },
    saveRecord: { body: RecordSave, response: DataRecord, ws: 'saveRecord' },
    updateRecord: { body: RecordUpdate, response: DataRecord, ws: 'updateRecord' },
    removeRecord: { body: RecordRemove, response: z.object({ removed: z.boolean() }), ws: 'removeRecord' },
    recordVersions: { body: RecordVersionsQuery, response: RecordVersionsPage, ws: 'recordVersions' },
  }),
});

/**
 * Widget pass: the actions offered on rows of some types, narrowed by a widget's list (`widgets.ts`), and a quiet read:
 * a read fn run as the signed-in person outside any session (a widget's pager, range, drill, refresh and live re-runs),
 * giving its output, on the instance `on` names for a fleet. A fn that is not a read is refused.
 */
export const rowActionsSlice = spec({
  endpoints: use(tel, hubAuth).group({
    rowActions: { body: RowActionsQuery, response: z.array(RowActionOption), ws: 'rowActions' },
    readFn: { body: ReadFnArgs, response: Json, ws: 'readFn' },
  }),
});

/**
 * Widget pass: a read fn's whole result as a CSV download (`GET /api/export`), run page by page as the signed-in person
 * and cut at the hub's row ceiling with a final line saying so. HTTP only (a raw stream).
 */
export const exportSlice = spec({
  endpoints: use(tel, hubAuth).group({
    /** Download a read fn's whole result as CSV, run page by page as the person; a file cut at the row ceiling ends with a line saying so. */
    export: { method: 'GET', query: ExportQuery, streamOut: 'text/csv', download: 'export.csv' },
  }),
});

/**
 * Saved llm fns (`llm-fns.ts`): the editor's endpoints, behind the hub natives (`hub/llm_save`, `hub/llm_try`,
 * `hub/llm_remove`), and the transcript of an agent run that isn't a chat (a saved llm fn's), for review.
 */
export const llmFnsSlice = spec({
  endpoints: use(tel, hubAuth).group({
    /** A saved llm fn's definition, for its editor, with whether the signed-in person may change it. */
    llmFnGet: { body: z.object({ fn: QualifiedName }), response: z.object({ spec: LlmFnSpec, owner: ActorId, editable: z.boolean() }), ws: 'llmFnGet' },
    /** Dry-run a definition: the prompt rendered with sample args, its fns, model and problems. Calls no model. */
    llmFnTry: { body: LlmFnTryArgs, response: LlmFnTry, ws: 'llmFnTry' },
    /**
     * Save a definition as the signed-in person (a `hub/llm_save` run in a turn of theirs). Problems come back as a
     * 400 listing them all; sharing with everyone waits for an admin (`waiting`), and the save happens once approved.
     */
    llmFnSave: { body: LlmFnSpec, response: z.object({ saved: LlmFnSaved.optional(), waiting: z.object({ run: RunId, message: z.string() }).optional() }), ws: 'llmFnSave' },
    llmFnRemove: { body: z.object({ fn: QualifiedName }), response: z.object({ fn: QualifiedName, version: z.number().int() }), ws: 'llmFnRemove' },
    /** Run a saved llm fn with these args as the signed-in person, in a turn of its own; its run, to follow. */
    llmFnRun: { body: z.object({ fn: QualifiedName, args: Json }), response: z.object({ run: RunId, turn: TurnId }), ws: 'llmFnRun' },
    /** An agent run's conversation, for review: its prompt, each model turn, each fn call with its run, and its answer. */
    runTranscript: { body: z.object({ run: RunId }), response: RunTranscript, ws: 'runTranscript' },
  }),
});

/**
 * The Vault (`vault.ts`): entries as the signed-in person sees them, declaring one, the set form (the only place a
 * secret's value comes in: it is sealed at once and never sent back), clearing, rules and hosts, removing, the audit and
 * the audited reveal (admins, or a person's own value; never while acting as someone else). No answer carries a
 * secret's value except `vaultReveal`'s.
 */
export const vaultSlice = spec({
  endpoints: use(tel, hubAuth).group({
    vaultList: { body: VaultListQuery, response: VaultList, ws: 'vaultList' },
    vaultGet: { body: z.object({ name: VaultName }), response: VaultEntryView, ws: 'vaultGet' },
    /** Declare an entry (pending until a value is set); an existing compatible one is linked instead. */
    vaultDeclare: { body: VaultDeclare, response: VaultEntryView, ws: 'vaultDeclare' },
    /** The set form: a value checked against the entry's type, sealed when secret, kept as a new version. */
    vaultSet: { body: VaultSet, response: VaultEntryView, ws: 'vaultSet' },
    vaultClear: { body: VaultClear, response: VaultEntryView, ws: 'vaultClear' },
    vaultShare: { body: VaultShare, response: VaultEntryView, ws: 'vaultShare' },
    /** An admin allows (adds to its hosts) or refuses a host a fn asked to send a secret to; both are audited. */
    vaultHostDecide: { body: VaultHostDecide, response: VaultEntryView, ws: 'vaultHostDecide' },
    vaultRemove: { body: z.object({ name: VaultName, force: z.boolean().optional() }), response: z.object({ removed: z.boolean() }), ws: 'vaultRemove' },
    vaultUses: { body: VaultUsesQuery, response: VaultUsesPage, ws: 'vaultUses' },
    /** The audited reveal: the value, after an audit row and a notice to the owner. */
    vaultReveal: { body: z.object({ name: VaultName, target: VaultTarget.default('shared') }), response: z.object({ value: Json }), ws: 'vaultReveal' },
    /** How each vault need of a fn stands for the signed-in person (its page, its card). */
    vaultFnNeeds: { body: z.object({ fn: QualifiedName }), response: z.array(VaultNeedState), ws: 'vaultFnNeeds' },
  }),
});

/**
 * Extensions and capabilities: the extensions the hub loaded (anyone may read it: the app loads their web bundles
 * before anyone signs in), and what this hub may do with any notices for its admins (signed in).
 */
export const extensionsSlice = mergeSpecs(
  spec({
    endpoints: use(tel).group({
      /** The extensions the hub loaded, each with its web bundle's URL and the capabilities its license turned on. */
      extensions: { method: 'GET', response: z.array(ExtensionView), ws: 'extensions' },
    }),
  }),
  spec({
    endpoints: use(tel, hubAuth).group({
      /** What this hub may do: its capabilities, its seats, and notices (a license that expired) for an admin's banner. */
      hubCapabilities: { method: 'GET', response: CapabilitiesView, ws: 'hubCapabilities' },
    }),
  }),
);

/**
 * Updates (admins; the owner on a personal hub): Settings › Updates, the check for new versions, the compatibility
 * check, installing, the installer's questions, the work an update waits for, required actions and rolling back.
 */
export const updatesSlice = spec({
  endpoints: use(tel, hubAuth, adminOnly).group({
    /** Settings › Updates: the version, settings, what was found, the update in progress, history and what it waits for. */
    updates: { body: z.object({}), response: UpdatesView, ws: 'updates' },
    /** Check for new versions now. */
    checkUpdates: { body: z.object({}), response: UpdatesView, ws: 'checkUpdates' },
    /** Change the update settings. */
    setUpdateSettings: { body: UpdateSettings.partial(), response: UpdatesView, ws: 'setUpdateSettings' },
    /** Check that the update found works with this hub's data, systems and computer (read-only). */
    checkCompatibility: { body: z.object({}), response: UpdatesView, ws: 'checkCompatibility' },
    /** Install the update found (`allowData`: yes to an installer that reads or changes data directly). */
    installUpdate: { body: z.object({ version: z.string(), allowData: z.boolean().default(false), dryRun: z.boolean().default(false) }), response: UpdatesView, ws: 'installUpdate' },
    /** Answer an installer's question (checked against its type). */
    answerUpdateAsk: { body: z.object({ ask: z.string(), answer: Json }), response: UpdatesView, ws: 'answerUpdateAsk' },
    /** Stop one run an update is waiting for. */
    stopUpdateWork: { body: z.object({ run: RunId }), response: UpdatesView, ws: 'stopUpdateWork' },
    /** Move one agent run from the old version to the new one now, at its step (a rolling update). */
    moveUpdateWork: { body: z.object({ run: RunId }), response: UpdatesView, ws: 'moveUpdateWork' },
    /** Stop everything left on the old version: what can move moves now, the rest stops (a rolling update). */
    finishUpdateDrain: { body: z.object({}), response: UpdatesView, ws: 'finishUpdateDrain' },
    /** Mark a required action done, or skip one that doesn't block. */
    updateActionDone: { body: z.object({ id: z.string(), skip: z.boolean().default(false) }), response: UpdatesView, ws: 'updateActionDone' },
    /** Go back to the version before (a short stop). */
    rollbackUpdate: { body: z.object({}), response: UpdatesView, ws: 'rollbackUpdate' },
    /** Put back the copy of the data made before the update that brought this version, and go back to the version before it (when going back alone is refused). */
    restoreUpdateBackup: { body: z.object({}), response: UpdatesView, ws: 'restoreUpdateBackup' },
  }),
});

/**
 * Whole-hub backups (admins; the owner on a personal hub): Settings › Updates › Backups and `fnloom backup`. A backup
 * is made by the hub while it runs, into its backups folder; putting one back is `fnloom restore`, on a stopped hub.
 */
export const backupsSlice = spec({
  endpoints: use(tel, hubAuth, adminOnly).group({
    /** The backups this hub made (newest first), the one being made, and where they go. */
    hubBackups: { body: z.object({}), response: HubBackupsView, ws: 'hubBackups' },
    /** Start a backup now (one at a time); the view shows it under way. */
    makeHubBackup: { body: MakeHubBackup, response: HubBackupsView, ws: 'makeHubBackup' },
  }),
});

/**
 * What anyone signed in may ask about updates (the chat fns `hub/update_status` and `hub/update_notes` read these):
 * the version, an update under way, and release notes. What was found and what is left to do are for admins.
 */
export const updateInfoSlice = spec({
  endpoints: use(tel, hubAuth).group({
    /** This hub's version, an update found (admins) or under way, the last one, and things left to do (admins). */
    updateStatus: { body: z.object({}), response: UpdateStatus, ws: 'updateStatus' },
    /** Release notes: one version's, or every version's after one. */
    updateNotes: { body: UpdateNotesQuery, response: UpdateNotesView, ws: 'updateNotes' },
  }),
});

/**
 * Settings › License (admins; the owner on a personal hub): the license entered on this hub, checking it again,
 * what its issuer offers for it, and installing that.
 */
export const hubLicenseSlice = spec({
  endpoints: use(tel, hubAuth, adminOnly).group({
    /** The license entered here, what is installed for it, and what is running. */
    hubLicense: { body: z.object({}), response: HubLicenseView, ws: 'hubLicense' },
    /** Enter a license (pasted, or the text of its file); it replaces the one entered before. */
    enterHubLicense: { body: z.object({ license: z.string().trim().min(1).max(20_000) }), response: HubLicenseView, ws: 'enterHubLicense' },
    /** Remove the license entered here (an extension's own setting, when set, still holds one). */
    removeHubLicense: { body: z.object({}), response: HubLicenseView, ws: 'removeHubLicense' },
    /** Check the license again now, with the issuer's list of licenses taken back when the hub can reach it. */
    checkHubLicense: { body: z.object({}), response: HubLicenseView, ws: 'checkHubLicense' },
    /** What the license's issuer offers for it, and the release this hub would install. */
    hubLicenseReleases: { body: z.object({}), response: LicenseReleasesView, ws: 'hubLicenseReleases' },
    /** Download, check and install a release (the one picked when none is named), then start the hub again when it can. */
    installHubExtension: { body: z.object({ version: z.string().max(40).optional() }), response: HubLicenseView, ws: 'installHubExtension' },
    /** Start the hub again, so an installed package is loaded (a short stop). */
    restartHub: { body: z.object({}), response: HubLicenseView, ws: 'restartHub' },
  }),
});

/**
 * Browse systems (admins; the owner on a personal hub): search every marketplace source this hub has on, and install
 * a listing. A package from the public marketplace installs only when its SHA-256 and the marketplace's signature
 * check out; a paid system is locked without its license capability.
 */
export const marketplaceSlice = spec({
  endpoints: use(tel, hubAuth, adminOnly).group({
    /** Listings matching the words (every listing when empty), from every source that is on, with what is installed here. */
    marketplaceSearch: {
      body: z.object({ text: z.string().max(200).default(''), limit: z.number().int().min(1).max(100).default(50) }),
      response: MarketplaceSearchView,
      ws: 'marketplaceSearch',
    },
    /**
     * One listing with its details (`MarketplaceDetailsView`): its fns by group with what each can do, its records,
     * source kinds, config fields and sign-ins (scopes in words), from the contract its package carries, and the README
     * and screenshots it ships under `marketplace/`. Locked and unpackaged listings come with a note instead.
     */
    marketplaceDetails: {
      body: MarketplaceDetailsRequest,
      response: MarketplaceDetailsView,
      ws: 'marketplaceDetails',
    },
    /**
     * Download and check a listing, and say what installing it would do (its contract and changes, what it asks for,
     * the scan of its code, the instance it would replace), for the admin to confirm before it installs.
     */
    marketplaceReview: {
      body: MarketplaceReviewRequest,
      response: MarketplaceReview,
      ws: 'marketplaceReview',
    },
    /**
     * Install a reviewed listing (or upgrade the installed instance to its newer version): a package installs only as
     * the bytes reviewed (`sha256`), and over a paired instance only with `replace`.
     */
    marketplaceInstall: {
      body: MarketplaceInstallRequest,
      response: z.object({ system: SystemName, instance: InstanceName, version: z.string() }),
      ws: 'marketplaceInstall',
    },
  }),
});

/**
 * The Setup guide and the topic tours (`guide.ts`): what the hub is set up with now, for the guide's steps (admin-only
 * facts left out for everyone else), and each person's own progress (steps marked, tours' furthest steps).
 */
export const guideSlice = spec({
  endpoints: use(tel, hubAuth).group({
    /** What the hub is set up with now: models, search by meaning, systems, context, fns, connections and chats. */
    guideFacts: { body: z.object({}), response: GuideFacts, ws: 'guideFacts' },
    /** Your guide progress: the steps you marked, how far each tour got, whether you put the first-sign-in card away. */
    myGuide: { body: z.object({}), response: GuideProgress, ws: 'myGuide' },
    /** Replace your guide progress; answers it as kept. */
    setMyGuide: { body: GuideProgress, response: GuideProgress, ws: 'setMyGuide' },
  }),
});

/** Your own ChatGPT plan (`chatgpt-plan.ts`): how it is, connecting it and disconnecting it. Every person, their own only. */
export const chatgptPlanSlice = spec({
  endpoints: use(tel, hubAuth).group({
    chatgptPlan: { body: z.object({}), response: ChatGPTPlanView, ws: 'chatgptPlan' },
    /** Start signing in with ChatGPT: the page to open. `other`: to another account than last time. */
    startChatgptSignIn: { body: z.object({ other: z.boolean().optional() }), response: ChatGPTSignInStart, ws: 'startChatgptSignIn' },
    chatgptSignIn: { body: z.object({ id: z.string() }), response: ChatGPTSignInStatus, ws: 'chatgptSignIn' },
    /** Finish a sign-in with the address the browser was sent back to, pasted from a browser the hub can't hear. */
    finishChatgptSignIn: { body: z.object({ id: z.string(), address: z.string().min(1).max(8_000) }), response: ChatGPTSignInStatus, ws: 'finishChatgptSignIn' },
    /** Give up on a sign-in that waits. */
    cancelChatgptSignIn: { body: z.object({ id: z.string() }), response: z.object({ ok: z.boolean() }), ws: 'cancelChatgptSignIn' },
    /** Disconnect it. `ended`: ChatGPT confirmed that the sign-in is over there too. */
    disconnectChatgptPlan: { body: z.object({}), response: z.object({ ended: z.boolean() }), ws: 'disconnectChatgptPlan' },
  }),
});

/**
 * The slices the web API joins, by type: written out so `hubWebSpec`'s declared type names each slice instead of
 * spelling every endpoint out (the inferred type grew past what the compiler will write, TS7056).
 */
export type HubWebSlices = readonly [
  typeof authSlice, typeof chatSlice, typeof runsSlice, typeof findSlice, typeof inboxSlice, typeof contentSlice,
  typeof systemsSlice, typeof settingsSlice, typeof adminSlice, typeof eventsSlice, typeof resourcesSlice,
  typeof contextSlice, typeof contextReviewSlice, typeof contextOwnersSlice, typeof contextSourcesSlice, typeof contextPlanSlice,
  typeof contextInsightSlice, typeof contextorSlice, typeof modelsSlice, typeof metricsSlice, typeof mcpsSlice,
  typeof packagingSlice, typeof querySlice, typeof suggestionsSlice, typeof autoPairSlice,
  typeof imageEmbeddingSlice, typeof embedderSlice, typeof outsideImagesSlice, typeof actionMessagesSlice, typeof httpsSlice, typeof chatSuggestionsSlice, typeof modelWaitSlice,
  typeof compactionSlice, typeof chatTransferSlice, typeof chatViewSlice, typeof accessSlice, typeof connectionsSlice, typeof pickerSlice, typeof calendarSlice, typeof approvalsSlice,
  typeof registriesSlice, typeof fnsSlice, typeof explorerSlice, typeof reviewSlice, typeof graphSlice,
  typeof injectionsSlice, typeof identitySlice, typeof versionsSlice, typeof dataSlice, typeof rowActionsSlice,
  typeof exportSlice, typeof llmFnsSlice, typeof vaultSlice, typeof extensionsSlice, typeof updatesSlice, typeof backupsSlice,
  typeof workersSlice, typeof hubLicenseSlice, typeof updateInfoSlice, typeof marketplaceSlice, typeof spendingSlice, typeof limitsSlice, typeof modelVisibilitySlice, typeof guideSlice,
  typeof hubEventsSlice, typeof chatgptPlanSlice,
];

/** The web API: every endpoint and event the browser uses, joined from the slices (a name used twice doesn't compile). */
export const hubWebSpec: MergedSpec<HubWebSlices> = mergeSpecs(
  authSlice, chatSlice, runsSlice, findSlice, inboxSlice, contentSlice, systemsSlice, settingsSlice, adminSlice, eventsSlice,
  resourcesSlice, contextSlice, contextReviewSlice, contextOwnersSlice, contextSourcesSlice, contextPlanSlice, contextInsightSlice, contextorSlice, modelsSlice, metricsSlice, mcpsSlice, packagingSlice,
  querySlice, suggestionsSlice, autoPairSlice, imageEmbeddingSlice, embedderSlice, outsideImagesSlice, actionMessagesSlice, httpsSlice, chatSuggestionsSlice, modelWaitSlice, compactionSlice, chatTransferSlice, chatViewSlice,
  accessSlice, connectionsSlice, pickerSlice, calendarSlice,
  approvalsSlice, registriesSlice, fnsSlice,
  explorerSlice,
  reviewSlice, graphSlice, injectionsSlice,
  identitySlice, versionsSlice, dataSlice, rowActionsSlice, exportSlice, llmFnsSlice, vaultSlice,
  extensionsSlice, updatesSlice, backupsSlice, workersSlice, hubLicenseSlice, updateInfoSlice, marketplaceSlice, spendingSlice, limitsSlice, modelVisibilitySlice, guideSlice,
  hubEventsSlice, chatgptPlanSlice,
);
export type HubWebSpec = typeof hubWebSpec;
