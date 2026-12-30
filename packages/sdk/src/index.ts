/**
 * `@fnloom/sdk`: everything a system author touches. The contract builders here are pure and safe to import
 * anywhere (the browser included); the server runtime is in `@fnloom/sdk/server`.
 */
/** The statuses a run ends in (and the rest), for renderers that show something only once it has finished. */
export { SDK_VERSION, SHARED_IMPORTS_HUB, hubRangeFor } from './sdk-version.ts';
export { ACTIVE_RUN_STATUSES, SETTLED_RUN_STATUSES, isSettled, isUnsettled, type ActiveRunStatus, type SettledRunStatus } from '@fnloom/core';
/** Status words: core's templates, typed against a fn's args and result. */
export { DEFAULT_STATUS, type StatusTemplates, type StatusForms, type RunPhase } from '@fnloom/core';
export type { StatusInput, CheckedStatus, CheckedTemplate, OneTokens, ManyTokens, PathsOf, TokensOf } from './status.ts';
/** Parallel claims: what a fn's calls operate on, so an agent's calls that clash run one after another. */
export { fillClaims, type ClaimsRequest } from '@fnloom/core';
export type { ClaimsInput, CheckedClaim, ClaimTokens, ToolClaims } from './claims.ts';
export { g, json, partialOf, type OptionalField, wireType, parseValue, encodeValue, referencesOf, loadTypes, sampleOf, sampleArgs, type GinType, type Infer, type LoadedTypes } from './gin.ts';
export { ginOf, ginAs, modelArgsOf, toolArgsOf, type FlatArgs, type ToolArgs } from './zod-gin.ts';
export { calendarSource } from './calendar.ts';
export { ginOfA, type ANamedTypes } from './a-gin.ts';
export {
  RemoteAuthPer, HeaderName, HeaderValues, RemoteAuth, TypedAuth, RecordAuth, TYPED_AUTH_SECRETS, REMOTE_AUTH_SECRETS, connectFlowOf, RemoteCredentials, ConnectKeyRecord,
  accountLabel, connectForm, credentialHeaders, credentialsFromForm, instanceConnectOf, keyConnectOf, type FormFor, maskHeaders, readCredentials, secretHeaderNames, sharedHeaders, usesConnections,
} from './remote-auth.ts';
/** What an authoring fn answers, for a contract that declares one (the agent itself is `@fnloom/sdk/server`'s). */
export { authoredFn, type AuthoredFn } from './authored.ts';
export { isRecordMoved, RECORD_MOVED_ON } from './record-moved.ts';
export {
  fn, handler, linear, steps, noProgress, progressDecl, kindFn, validationOf,
  type FnValidators,
  type FnDef, type AnyFnDef, type FnTypes, type FnInput, type FnExampleOf, type NativeFnTypes, type KindFnInput, type KindFnTypes, type UntypedFn, type TypesOf, type Deps, type FnCheckInput, type FnCheckTypes, type CheckTypesOf,
  type HandlerDef, type Handlers, type HandlerFn, type HandlerArgs, type HandlersInRun, type HasRequiredHandlers,
  type ProgressDef, type NoProgress, type LinearProgress, type StepsProgress, type ProgressReporter, type ProgressState, type Outcome,
} from './fn.ts';
export {
  type, setting, attachment, kind, arg, context, hook, hookBlock, mention, sectioner, sectionKeys, action, agents,
  type AgentPattern, type AgentTarget, type InjectInput,
  type TypeDef, type AnyTypeDef, type ValueOf, type NamingKeys, type TextKeys, type UntrustedKeys, type RecordsInput, type ContextLinkDef, type ContextLinkTarget, type MethodImpl, type SettingDef, type AttachmentDef, type KindDef, type KindImpl, type KindEstimateInput,
  type KindCheckCtx, type KindRunCtx, type ArgDef, type ArgsOf, type ContextDef, type AnyContextDef, type ContextInput, type ContextImpl,
  type HookDef, type HookContribution, type HookImpl, type MentionDef, type MentionOption, type MentionCtx, type MentionImpl,
  type SectionerDef, type SectionerImpl, type ActionDef, type ActionImpl,
} from './declare.ts';
export type {
  FnRef, AnyFnRef, AgentRef, FnRefOf, TypeRef, AnyTypeRef, Methods, MethodName, MethodArgs, MethodRefs, KindRef, AnyKindRef, ContextRef, AnyContextRef,
  SettingRef, AttachmentRef, HookRef, AnyHookRef, MentionRef, SectionerRef, ActionRef, ProviderRef, PageRef, AnyPageRef,
} from './refs.ts';
export {
  Suspended, CallFailed, HandlerFailed,
  type Llm, type Files, type Resources, type Types, type Log, type Services, type SystemCtx, type SessionState, type Settled, type CallOptions, type Caller,
  type Callers, type FnCall, type BudgetInfo, type Resume, type FnCtx, type UndoCtx, type ValidateCtx, type AskerCtx, type ActionCtx, type RunStatusView, type SystemPlace,
  type Data, type StoredRecord, type StoredType, type RecordFind, type RecordSaveItem, type RecordSaveOutcome,
  type ForwardModality, type ModelInput, type ModelOutput, type ImageCallOptions, type PreviewCtx, type ClaimsCtx, type CheckCtx, type CheckProblems, type Proposals, type ProposeOptions, type Decisions, type DecideOptions, type Fleets, type FnSearch, type AiSource, type AdminNotices, type HubMcpGrants, type ResultUpdates, type InstanceConnects,
  type Own, type AnyOwn, type PayloadOf, type KindFn, type KindRuns, type StartAsOwner, type Notice, type NoticeLink, type OwnerRuns, type RunNotices, type PeopleNotice, type PeopleNoticed, type PeopleNoticeSkip, type PeopleNotices, type HubCapabilityNames, type AuditEntry, type AuditTrail, type VaultReader,
  type EventEmits, type EmitOptions, type EmitOutcome, type EventSwitches,
} from './ctx.ts';
export { ResultBlock, ResultBlockType, ResultColumnInfo, ResultFn, NextPage } from './results.ts';
export type { CheckImpl, FnImpl } from './impl.ts';
export type { ProvidedBytes, ProvidedRead, ResourceProvider } from './resources.ts';
export { embedLaneOf, provider, providerDecl, type ProviderDef, type ProviderInput, type ProviderImpl } from './providers.ts';
export { EMBED_LANES, EmbedLane } from '@fnloom/core';
export { HUB_MCP_PRESETS, type McpPresetDecl, type McpPresetInput } from '@fnloom/core';
export { ConnectionNeeded, type SourceCtx, type SourceFile, type SourceImpl, type SourceWatchCtx } from './sources.ts';
export { ACCOUNT_ARG_DOCS, accountArg, accountsOf, accountWords, hasScopes, type AccountListing } from './accounts.ts';
export {
  store, type StoreDb, type StoreMigrationRow, type StoreTransaction, type StoreTransactionBuilder, type StoreVectors, type SystemStore, type VectorHit,
} from './store.ts';
export {
  system, isSystemContract, CONTRACT_SECTIONS,
  type ContractShape, type ContractSection, type EmptyContract, type Merge, type SystemRefs, type SystemContract, type AnyContract, type ConfigOf, type OwnOf,
  type ConnectImpl, type EventHandlers, type ListenHandler, type OwnEvents, type ListenPatterns, type ListenPayload, type RecordChangedHandler, type Lifecycle, type SystemImpl, type SystemInfo, type RegistryDef, type QueryImpl,
} from './system.ts';
export {
  hub, ADMIN_ENDPOINTS, ADMIN_READ_ENDPOINTS, HUB_READ_ENDPOINTS, HUB_WRITE_ENDPOINTS, HUB_PERSON_ENDPOINTS, HUB_EXPLORE_ENDPOINTS, HUB_DATA_ENDPOINTS, HUB_CONTEXT_ENDPOINTS, ContextUndo, PLAN_APPROVE_UNDO, FIND_KINDS, LlmPayloadType, ModelChoiceType, ChatModeType, ContextorType, FnErrorType,
  StoredFn, SaveFnArgs, SAVE_FN_TAKEN, RemovedFn, SavedFn, AllowedRuns, HUB_CONTEXT_KEYS, PLAN_AGENT_BASE,
  adminEndpointFn, mcpPreset, EVENTS_MCP, type McpPresetOptions, type EndpointLike, type EndpointExample, type EndpointResult,
  type HubContextKey, type HubContextRefs, type AdminFnName, type AdminReadFnName, type HubReadFnName, type HubWriteFnName, type HubPersonFnName, type HubExploreFnName, type HubContextFnName, type HubContract,
} from './hub.ts';
export { APP_PATH, safeHref, RESOURCE_LINK } from './links.ts';
export {
  event, eventText, EVENT_TEXT_MAX, EVENT_SHORT_TEXT_MAX, kitEvents, eventDecl, payloadOf, listenPattern, type EventInput, type EventDef, type AnyEventDef, type EventRef, type AnyEventRef, type EventKey, type EmitPayload,
  type EventPayloadOf, type KitEventDef, type AnyKitEventDef, type KitEvents, type ListenEntry, type ListenPattern, type ListenEvent,
} from './event.ts';
export {
  EVENTS_FEATURE, EventDecl, EventView, EventPattern, matchesEventPattern, type EventAudienceDecl, type EventAudienceRule, type EventSubject, type EventSensitivity, type EmitResult,
} from '@fnloom/core';
export { agent, type AgentInput, type AgentFnTypes, type AgentInjected, type LlmPayload, type LlmKind } from './agent.ts';
export {
  manifestOf, manifestBody, fnDecl, canonicalJson, contractHash, sha256, fnsMissingExamples, checkExamples, MissingExamplesError, type ManifestOptions,
} from './manifest.ts';
export {
  client, RESOURCE_VIEWER, RESOURCE_VIEWER_MODES, INPUT_ANSWERS, VALUE_EDITOR, ACCESS_INFO, SHARE_EDITOR, VISUALS, RESULT_VIEW, CHAT_HOST, APP_COMPONENTS,
  type ApprovalView, type ApprovalViewOf, type ApprovalOutcome, type ApprovalAnswerOptions,
  type ResultView, type ResultViewOf, type ResultViewProps, type ResultLook, type ResultControls, type ResultItemView, type ResultItemEntry, type RunOutcome, type ChatHost, type ChatStart,
  HUB_IMAGE_ACTIONS, imageAction, type ImageActionInput, type AttachOptions, type ImageWhere, type ImageActionView, type ImageActionHost, type ImageActionEntry, type ImageProps, type ImageMarkupProps,
  type InputAnswer, type InputAnswers, type ValueEditorProps, type DataViewProps, type ShareEditorProps,
  type Renderer, type Delivery, type FnView, type SystemClient, type WithSystem, type AttachmentView, type InputView, type MentionView, type ResourceView,
  type ConfigView, type ConfigViewOf, type FnViewOf, type AttachmentViewOf, type InputViewOf, type AnyViews, type WireViews, type Mount, type InputMount, type ClientRenderers, type ClientModule, type ResourceViewerProps,
  PAGE_HOST, CONFIG_HOST, type ConfigHost, CODE_HIGHLIGHTER, type CodeHighlighter, type CodeToken, type CodeTokenKind, type PageView, type PageViewOf, type PageHost, type PageLocation, type PageQuery, type QueryBinding, type HubClient, type SharedComponents,
  type MarkdownProps, type InputProps, type IconProps, type EmptyProps, type LoadStateProps, type ReasoningProps, type TypingProps, type FrameProps, type RecordPickerProps, type EventsProps, type SharingProps,
  type ResourceViewerEntry, type ResourceViewerMode, type BareViewer, type VisualView, type VisualEntry, VISUAL_EMITS, type VisualEmits, type VisualPalette, type VisualRange, type VisualRowOpener, type VisualImageKind, type VisualImageExport, type VisualImageSlot, VISUAL_IMAGE, VISUAL_DRILLABLE, type VisualTheme, visualTheme, type VisualOption, type VisualSource,
} from './client.ts';
export type {
  PageRuns, PageRunsOptions, PageInbox, PageNotify, PageFormat, PartTone, ButtonProps, SelectChoice, SelectProps, TextareaProps, DialogProps, PopoverProps, FormProps, BannerProps, BadgeProps, SkeletonProps, FnPillProps, ApprovalProps,
  ConversationCall, ConversationPiece, ConversationEntry, ConversationProps, ComposerProps,
} from './page-parts.ts';
export {
  APP_PARTS, type AppParts, type AppPartComponents, type AppPlace,
  type TabChoice, type TabsProps, type SegmentChoice, type SegmentedProps, type SwitchProps, type ChipInputProps, type PeoplePickerProps, type IconButtonProps, type CardProps, type FnListProps, type FactItem, type FactsProps, type ConfirmProps, type SignInAppProps,
} from './app-parts.ts';
export {
  HUB_VISUALS, WINDOW_ARGS, BUILT_IN_CONTRIBUTIONS, channel, visual, ginTypeFacts, resultFacts, rankedVisuals, argsOf, pagingOf, rangeOf,
  rowActionOptions, boundArgs, ginTypeOf, returnsTable,
  type ChannelOptions, type VisualInput, type VisualContribution, type RankedVisual, type ArgInfo, type RowFn,
} from './widgets.ts';
export { expectType, type Equal, type Simplify } from './util.ts';
