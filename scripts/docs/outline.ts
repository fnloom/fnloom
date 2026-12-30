/**
 * The authoring guide's outline: its topics in the order an author follows (the folder and the contract, its parts,
 * the server, the run context, the client, packaging and testing), each with its prose file and the exports its
 * reference documents. `compose.ts` refuses an export no topic places, so a new SDK export breaks
 * `npm run docs:authoring -- --check` until it is placed here.
 */
import type { Topic } from './compose.ts';

/** The gin builder and its options, documented from `@aeye/gin` beside the SDK's own gin helpers. */
export const GIN_EXTERNALS = ['TypeBuilder', 'BoolOptions', 'NumOptions', 'TextOptions', 'ListOptions', 'DateOptions', 'TimestampOptions', 'ColorOptions', 'FieldOptions'] as const;

/** The guide's topics, in order. */
export const OUTLINE: readonly Topic[] = [
  { id: 'start', title: 'Start here', exports: [] },
  { id: 'folder', title: 'The system folder and the template', exports: [] },
  {
    id: 'contract',
    title: 'The contract',
    exports: ['system', 'SystemContract', 'SystemRefs', 'ContractShape', 'ContractSection', 'CONTRACT_SECTIONS', 'isSystemContract', 'EmptyContract', 'Merge', 'AnyContract', 'ConfigOf', 'SystemInfo', 'RegistryDef'],
  },
  {
    id: 'gin',
    title: 'Types with gin',
    exports: ['g', 'GinType', 'Infer', 'json', 'parseValue', 'encodeValue', 'wireType', 'referencesOf', 'loadTypes', 'LoadedTypes', 'ginOf', 'ginAs', 'modelArgsOf', 'toolArgsOf', 'ToolArgs', 'FlatArgs', 'ginOfA', 'ANamedTypes', 'sampleOf', 'sampleArgs', 'partialOf', 'OptionalField'],
    external: GIN_EXTERNALS,
  },
  {
    id: 'named-types',
    title: 'Named types and methods',
    exports: ['type', 'TypeDef', 'AnyTypeDef', 'ValueOf', 'NamingKeys', 'TypeRef', 'AnyTypeRef', 'Methods', 'MethodName', 'MethodArgs', 'MethodRefs', 'MethodImpl'],
  },
  { id: 'data', title: 'Stored types and the data system', exports: ['TextKeys', 'UntrustedKeys', 'RecordsInput', 'Data', 'StoredRecord', 'StoredType', 'RecordFind', 'RecordSaveItem', 'RecordSaveOutcome', 'isRecordMoved', 'RECORD_MOVED_ON'] },
  {
    id: 'store',
    title: 'A store of the system’s own',
    exports: [
      'store', 'StoreDb', 'StoreMigrationRow', 'SystemStore', 'StoreTransaction', 'StoreTransactionBuilder', 'StoreVectors', 'VectorHit',
      'migration', 'Migration', 'MigrationDb', 'MigrationVectors', 'MigrationFailed', 'MigrationRefused', 't', 'StoreServeOptions', 'STORE_DRIVER_MODULES',
      'storeTables', 'StoreSource', 'storeWorkBackend', 'workMigrations', 'workTables', 'WorkTables', 'WorkStoreSource', 'StoreWorkOptions', 'StoreWorkBackend', 'StoreWorkQueue',
      'StoreWorkStore', 'StoreWorkPubSub', 'StoreDeadLetter',
    ],
  },
  { id: 'query', title: 'Query sources', exports: ['QueryImpl'] },
  {
    id: 'fns',
    title: 'Fns',
    exports: [
      'fn', 'FnInput', 'FnExampleOf', 'FnDef', 'AnyFnDef', 'FnTypes', 'NativeFnTypes', 'TypesOf', 'Deps', 'FnRef', 'AnyFnRef', 'FnValidators', 'ValidateCtx', 'PreviewCtx',
      'DEFAULT_STATUS', 'StatusTemplates', 'StatusForms', 'RunPhase', 'StatusInput', 'CheckedStatus', 'CheckedTemplate', 'OneTokens', 'ManyTokens', 'PathsOf', 'TokensOf',
      'accountArg', 'ACCOUNT_ARG_DOCS', 'accountsOf', 'accountWords', 'AccountListing', 'hasScopes',
      'fillClaims', 'ClaimsRequest', 'ClaimsInput', 'CheckedClaim', 'ClaimTokens', 'ToolClaims', 'ClaimsCtx', 'ALL_CLAIMS',
      'FnCheckInput', 'FnCheckTypes', 'CheckTypesOf', 'CheckCtx', 'CheckProblems', 'CheckImpl',
      'fnsMissingExamples', 'checkExamples', 'MissingExamplesError', 'calendarSource',
    ],
  },
  {
    id: 'handlers-progress',
    title: 'Handlers and progress',
    exports: [
      'handler', 'HandlerDef', 'Handlers', 'HandlerFn', 'HandlerArgs', 'HandlersInRun', 'HasRequiredHandlers',
      'linear', 'steps', 'noProgress', 'progressDecl', 'ProgressDef', 'NoProgress', 'LinearProgress', 'StepsProgress', 'ProgressReporter', 'ProgressState',
    ],
  },
  { id: 'state-forms', title: 'Session state, forms and display', exports: ['SessionState'] },
  {
    id: 'outcomes',
    title: 'Outcomes: done, invalid input, failed, paused, cancelled, undo',
    exports: ['ResultBlock', 'ResultBlockType', 'ResultColumnInfo', 'ResultFn', 'NextPage', 'resultBlock', 'ResultBlockOptions', 'rendererFolder', 'RendererPlace', 'Outcome', 'Resume', 'Suspended', 'ACTIVE_RUN_STATUSES', 'SETTLED_RUN_STATUSES', 'isSettled', 'isUnsettled', 'ActiveRunStatus', 'SettledRunStatus'],
  },
  {
    id: 'kinds-agents',
    title: 'Kinds and agents',
    exports: [
      'kind', 'KindDef', 'KindImpl', 'KindEstimateInput', 'KindCheckCtx', 'KindRunCtx', 'KindRef', 'AnyKindRef', 'kindFn', 'KindFnInput', 'KindFnTypes', 'UntypedFn',
      'agent', 'AgentInput', 'AgentFnTypes', 'AgentInjected', 'LlmPayload', 'LlmKind', 'AgentRef', 'FnRefOf',
      'authoringAgent', 'AuthoringAgent', 'AuthoringAgentInput', 'authoringTool', 'AuthoringTool', 'AuthoringToolInput', 'AuthoringSession', 'AuthoringStage', 'AUTHORING_STAGES', 'ShowArgs', 'AuthoringText',
      'ToolStage', 'SkippableStage', 'DraftCheck', 'Disclosure', 'authoredFn', 'AuthoredFn', 'AuthoringError', 'authoringEnv',
    ],
  },
  { id: 'settings-attachments', title: 'Settings and attachments', exports: ['setting', 'SettingDef', 'SettingRef', 'attachment', 'AttachmentDef', 'AttachmentRef'] },
  {
    id: 'context',
    title: 'Context and commands',
    exports: [
      'CONTEXT_FOLDER', 'readContextFolder', 'parseContextFile', 'ContextFile', 'ContextFolder', 'ContextFolderError', 'formatContextProblem', 'contextProblem', 'positionOf',
      'contextChange', 'watchContextFolder', 'ContextWatchEvents', 'ContextWatchOptions',
      'context', 'ContextInput', 'ContextDef', 'AnyContextDef', 'ContextImpl', 'ContextLinkDef', 'ContextLinkTarget', 'arg', 'ArgDef', 'ArgsOf', 'ContextRef', 'AnyContextRef',
      'InjectInput', 'AgentTarget', 'AgentPattern', 'agents'],
  },
  { id: 'hooks', title: 'Hooks', exports: ['hook', 'HookDef', 'HookImpl', 'HookContribution', 'hookBlock', 'HookRef', 'AnyHookRef'] },
  { id: 'mentions', title: 'Mentions', exports: ['mention', 'MentionDef', 'MentionImpl', 'MentionOption', 'MentionCtx', 'MentionRef'] },
  { id: 'actions', title: 'Actions', exports: ['action', 'ActionDef', 'ActionImpl', 'ActionCtx', 'ActionRef'] },
  { id: 'providers', title: 'Model providers', exports: ['provider', 'ProviderInput', 'ProviderDef', 'ProviderImpl', 'ProviderRef', 'embedLaneOf', 'EmbedLane', 'EMBED_LANES'] },
  {
    id: 'resources',
    title: 'Resources, embedders and sectioners',
    exports: ['ResourceProvider', 'ProvidedRead', 'ProvidedBytes', 'sectioner', 'SectionerDef', 'SectionerImpl', 'SectionerRef', 'sectionKeys'],
  },
  {
    id: 'hub',
    title: 'The hub contract',
    exports: [
      'hub', 'HubContract', 'HUB_CONTEXT_KEYS', 'HubContextKey', 'HubContextRefs', 'ADMIN_ENDPOINTS', 'AdminFnName', 'adminEndpointFn', 'EndpointLike', 'EndpointExample', 'EndpointResult', 'HUB_READ_ENDPOINTS', 'HubReadFnName', 'HUB_WRITE_ENDPOINTS', 'HubWriteFnName', 'HUB_PERSON_ENDPOINTS', 'HubPersonFnName', 'HUB_EXPLORE_ENDPOINTS', 'HubExploreFnName', 'HUB_DATA_ENDPOINTS', 'HUB_CONTEXT_ENDPOINTS', 'HubContextFnName', 'ADMIN_READ_ENDPOINTS', 'AdminReadFnName', 'FIND_KINDS',
      'LlmPayloadType', 'ModelChoiceType', 'ChatModeType', 'ContextorType', 'FnErrorType', 'StoredFn', 'SaveFnArgs', 'SAVE_FN_TAKEN', 'SavedFn', 'RemovedFn', 'AllowedRuns', 'ContextUndo', 'PLAN_APPROVE_UNDO', 'PLAN_AGENT_BASE',
    ],
  },
  {
    id: 'server',
    title: 'The server: serve and the implementation',
    exports: [
      'serve', 'ServeOptions', 'McpServe', 'RunningSystem', 'RunningStatus', 'SystemImpl', 'FnImpl', 'ConnectImpl', 'SourceImpl', 'SourceCtx', 'SourceWatchCtx', 'SourceFile', 'ConnectionNeeded', 'loggedHost', 'LoggedHost', 'systemFields', 'systemState', 'defaultStateFolder', 'SYSTEM_ENV', 'placeFolders', 'sdkEnv', 'SdkEnv',
      'RESTART_CODE', 'SystemHost', 'LinkHost', 'LinkHostDeps', 'SystemStopped', 'SystemPatch',
      'PairingDisplay', 'PairingShown', 'pairingDisplayFor', 'LogPairingDisplay', 'TerminalPairingDisplay', 'PAIRING_QR_MODES', 'PairingQrMode', 'codeBanner', 'terminalQr', 'QrRenderer',
    ],
  },
  {
    id: 'ctx',
    title: 'The run context and services',
    exports: [
      'FnCtx', 'Services', 'SystemCtx', 'SystemPlace', 'UndoCtx', 'AskerCtx', 'BudgetInfo', 'RunStatusView', 'Llm', 'ForwardModality', 'ModelInput', 'ModelOutput', 'ImageCallOptions', 'Files', 'Resources', 'Types', 'Log',
      'Proposals', 'ProposeOptions', 'Decisions', 'DecideOptions', 'Fleets', 'FnSearch', 'VaultReader',
      'AiSource', 'AdminNotices', 'HubMcpGrants', 'ResultUpdates', 'hubAi', 'hubAiOf', 'hubModelId', 'roleModelId', 'aeyeModelOf', 'ModelLink', 'HubModelLink',
      'harnessAi', 'harnessAiOf', 'HarnessAi', 'HarnessProvider', 'HarnessProviderConfig', 'HarnessMetadata', 'HubLlm', 'HubLlmError', 'HubModels', 'HUB_MODEL', 'wireRequest',
    ],
  },
  { id: 'calling', title: 'Calling other fns', exports: ['Callers', 'Caller', 'CallOptions', 'FnCall', 'Settled', 'CallFailed', 'HandlerFailed'] },
  { id: 'lifecycle', title: 'Config, events, lifecycle and data', exports: ['ConfigView', 'ConfigViewOf', 'ConfigHost', 'CONFIG_HOST', 'Lifecycle', 'EventHandlers', 'RecordChangedHandler'] },
  {
    id: 'events',
    title: 'Hub events: emitting and listening',
    exports: [
      'event', 'eventText', 'EVENT_TEXT_MAX', 'EVENT_SHORT_TEXT_MAX', 'kitEvents', 'eventDecl', 'payloadOf', 'EventInput', 'EventDef', 'AnyEventDef', 'EventRef', 'ListenHandler', 'EventEmits', 'EmitOptions', 'EmitOutcome', 'EventSwitches',
      'AnyEventRef', 'EventKey', 'EmitPayload', 'EventPayloadOf', 'KitEventDef', 'AnyKitEventDef', 'KitEvents', 'ListenEntry', 'ListenPattern', 'listenPattern', 'ListenEvent',
      'OwnEvents', 'ListenPatterns', 'ListenPayload',
      'EVENTS_FEATURE', 'EventDecl', 'EventView', 'EventPattern', 'matchesEventPattern', 'EventAudienceDecl', 'EventAudienceRule', 'EventSubject', 'EventSensitivity', 'EmitResult',
    ],
  },
  {
    id: 'owner-runs',
    title: 'Runs a system starts by itself, and notices',
    exports: [
      'OwnOf', 'Own', 'AnyOwn', 'KindRuns', 'KindFn', 'PayloadOf', 'StartAsOwner', 'OwnerRuns', 'RunNotices', 'Notice', 'NoticeLink', 'PageRef', 'AnyPageRef',
      'PeopleNotices', 'PeopleNotice', 'PeopleNoticed', 'PeopleNoticeSkip', 'HubCapabilityNames', 'AuditTrail', 'AuditEntry',
    ],
  },
  {
    id: 'remote',
    title: 'Remote services: fleets, sign-in and connections per instance',
    exports: [
      'RemoteAuth', 'RemoteAuthPer', 'TypedAuth', 'RecordAuth', 'HeaderName', 'HeaderValues', 'REMOTE_AUTH_SECRETS', 'TYPED_AUTH_SECRETS', 'connectFlowOf', 'RemoteCredentials', 'ConnectKeyRecord',
      'InstanceConnects', 'instanceConnectOf', 'keyConnectOf', 'connectForm', 'FormFor', 'usesConnections', 'credentialsFromForm', 'readCredentials', 'credentialHeaders', 'sharedHeaders', 'accountLabel', 'secretHeaderNames', 'maskHeaders',
    ],
  },
  {
    id: 'client',
    title: 'The client: renderers, inputs, resource views and pages',
    exports: [
      'client', 'ClientRenderers', 'ClientModule', 'Renderer', 'FnView', 'FnViewOf', 'AttachmentView', 'AttachmentViewOf', 'InputView', 'InputViewOf', 'MentionView', 'ResourceView',
      'SystemClient', 'WithSystem', 'Delivery', 'ResourceViewerEntry', 'BareViewer', 'ResourceViewerMode', 'RESOURCE_VIEWER_MODES', 'RESOURCE_VIEWER', 'ResourceViewerProps', 'INPUT_ANSWERS', 'VALUE_EDITOR', 'ACCESS_INFO', 'SHARE_EDITOR', 'ShareEditorProps', 'InputAnswer', 'InputAnswers', 'ValueEditorProps', 'DataViewProps', 'buildClient', 'BuildClientOptions', 'sharedModules', 'inlineCss', 'SHARED_IMPORTS', 'SharedImport', 'sharedModuleCode', 'exportNames', 'clientUiComponents',
      'AnyViews', 'WireViews', 'Mount', 'InputMount', 'VisualOption', 'VisualSource', 'VISUALS',
      'ApprovalView', 'ApprovalViewOf', 'ApprovalOutcome', 'ApprovalAnswerOptions', 'ResultView', 'ResultViewOf', 'RESULT_VIEW', 'APP_COMPONENTS', 'ResultViewProps', 'ResultLook', 'ResultControls', 'ResultItemView', 'ResultItemEntry', 'CHAT_HOST', 'ChatHost', 'RunOutcome', 'ChatStart',
      'AttachOptions', 'ImageWhere', 'ImageActionView', 'ImageActionHost', 'ImageActionEntry', 'ImageProps', 'ImageMarkupProps', 'HUB_IMAGE_ACTIONS', 'imageAction', 'ImageActionInput', 'HUB_MCP_PRESETS', 'McpPresetDecl', 'McpPresetInput', 'mcpPreset', 'McpPresetOptions', 'EVENTS_MCP',
      'PageView', 'PageViewOf', 'PageHost', 'PAGE_HOST', 'PageLocation', 'PageQuery', 'QueryBinding', 'HubClient', 'SharedComponents', 'CODE_HIGHLIGHTER', 'CodeHighlighter', 'CodeToken', 'CodeTokenKind',
      'FrameProps', 'InputProps', 'MarkdownProps', 'IconProps', 'EmptyProps', 'LoadStateProps', 'ReasoningProps', 'TypingProps', 'RecordPickerProps', 'EventsProps', 'SharingProps',
      'PageRuns', 'PageRunsOptions', 'PageInbox', 'PageNotify', 'PageFormat', 'PartTone', 'ButtonProps', 'SelectChoice', 'SelectProps', 'TextareaProps', 'DialogProps', 'PopoverProps', 'FormProps', 'BannerProps', 'BadgeProps', 'SkeletonProps',
      'FnPillProps', 'ApprovalProps', 'ConversationCall', 'ConversationPiece', 'ConversationEntry', 'ConversationProps', 'ComposerProps',
      'APP_PARTS', 'AppParts', 'AppPartComponents', 'AppPlace', 'TabChoice', 'TabsProps', 'SegmentChoice', 'SegmentedProps', 'SwitchProps', 'ChipInputProps', 'PeoplePickerProps', 'IconButtonProps', 'CardProps', 'FnListProps', 'FactItem', 'FactsProps', 'ConfirmProps', 'SignInAppProps',
      'safeHref', 'RESOURCE_LINK', 'APP_PATH',
    ],
  },
  {
    id: 'widgets',
    title: 'Visuals and widgets',
    exports: [
      'HUB_VISUALS', 'BUILT_IN_CONTRIBUTIONS', 'visual', 'VisualInput', 'channel', 'ChannelOptions', 'resultFacts', 'ginTypeFacts', 'rankedVisuals', 'VisualContribution', 'RankedVisual',
      'VisualView', 'VisualEntry', 'VisualPalette', 'VisualRange', 'VisualRowOpener', 'VisualImageKind', 'VisualImageExport', 'VisualImageSlot', 'VISUAL_IMAGE', 'VISUAL_DRILLABLE', 'VISUAL_EMITS', 'VisualEmits', 'visualTheme', 'VisualTheme',
      'argsOf', 'ArgInfo', 'WINDOW_ARGS', 'pagingOf', 'rangeOf', 'rowActionOptions', 'RowFn', 'boundArgs', 'returnsTable', 'ginTypeOf',
    ],
  },
  {
    id: 'packaging',
    title: 'Packaging: system.json, build, pack, install',
    exports: [
      'readPackageManifest', 'findPackageManifest', 'parsePackageManifest', 'checkPackage', 'packageProblems', 'PackageManifestError', 'builtPackageManifest',
      'packedPackageManifest', 'packageFileProblems', 'packageManifestText', 'BuiltEntries', 'authoredNameWarnings', 'authoredTexts', 'declaredNames', 'AuthoredText', 'SDK_VERSION', 'SHARED_IMPORTS_HUB', 'hubRangeFor',
    ],
  },
  {
    id: 'testing',
    title: 'Testing',
    exports: ['FakeHub', 'FakeHubOptions', 'FakeProcess', 'TEST_USER', 'TEST_PLACE', 'NO_ASKS', 'HubBody', 'SystemBody', 'streamOf', 'liveEnv', 'liveModels', 'expectType', 'Equal', 'Simplify', 'MemoryKeyStore', 'MemoryJournal', 'FakeHubFns', 'KeptFn', 'FakeHubWidgets', 'HUB_WIDGET_FNS', 'FakeTableSource',
      'FakeModelLink', 'fakeHubAi', 'replyChunks', 'FakeModelOptions', 'FakeReply', 'checkContextFolder', 'contextFolderLinks', 'CheckedContext', 'KnownNames',
      'testHub', 'TestSystem', 'TestHubOptions', 'callFn', 'CallNotDone', 'TestCall', 'TestRun', 'TestOutcome', 'HubCalls', 'FnNameOf', 'FnArgsOf', 'FnResultOf', 'KindNameOf', 'KindPayloadOf', 'KindProps',
      'mockModel', 'toolCall', 'ScriptStep', 'examplesChecked', 'DIALECT_MODELS', 'ModelRecording', 'RecordedModelLink', 'RecordingOptions', 'realModel', 'RealModelTest', 'RealModelOptions', 'liveTurn', 'OpenRouterModelLink', 'OpenRouterOptions',
      'preview', 'PreviewOptions', 'SavedShot', 'renderHtml', 'galleryHtml', 'PreviewIndex', 'PREVIEW_INDEX', 'PREVIEW_THEMES', 'PreviewTheme', 'contextFolder', 'TestedContext', 'OtherNames', 'kitEnv',
      'scratchFolder', 'ScratchFolder', 'ScratchOptions', 'FakeRecords', 'StoredTypeDecl', 'FakeStoreEndpoints', 'FakeEmit',
      'NO_STORE', 'testStore', 'localStoreConnect', 'openMemoryStore', 'StoreConnection', 'WORK_BACKEND_CHECKS', 'WorkBackendCheck', 'WorkBackendMaker', 'CheckClock'],
  },
  { id: 'mistakes', title: 'Common mistakes', exports: [] },
  { id: 'examples', title: 'Worked examples', exports: [], each: 'all' },
  {
    id: 'internals',
    title: 'Runtime internals',
    reach: false,
    reference: true,
    exports: [
      'manifestOf', 'manifestBody', 'fnDecl', 'validationOf', 'providerDecl', 'canonicalJson', 'contractHash', 'sha256', 'ManifestOptions',
      'ProviderServer', 'ProviderServerParts', 'providerErrorKind',
      'KeyStore', 'FileKeyStore', 'StoredKeyPair', 'KEY_FILE', 'AUTO_PAIR_FILE', 'makeKeyPair', 'signNonce', 'verifyNonce', 'isPublicKey',
      'OutcomeJournal', 'FileJournal', 'contentHash', 'contentHasher', 'ContentHasher', 'StateConflict', 'LinkGap', 'InvalidValue',
      'LinkTransport', 'LinkSocket', 'WsLinkTransport', 'linkUrl', 'HubAccess', 'HubLink', 'NodeFiles', 'FilesFactory', 'FilesScope', 'fileUri', 'uriInstance', 'mimeOf', 'NodeProcess', 'ProcessControl',
      'NodeStarter', 'NodeStarterOptions', 'ProcessStarter', 'ProcessCommand', 'ProcessExit', 'SupervisedProcess', 'scrubbedEnv', 'BASIC_ENV', 'SHARED_ENV', 'permissionArgs', 'ProcessGrants', 'CrashPolicy', 'CrashPolicyOptions', 'ExitDecision', 'STATUS_LOG', 'statusOfLine',
      'AccessDeniedReader', 'AccessDenied', 'AllowlistProxy', 'AllowlistProxyOptions', 'ProxyRefusal', 'hostAllowed', 'proxyEnv', 'NETWORK_GUARD', 'NETWORK_GUARD_FILES', 'guardedEnv', 'NetworkGate', 'NETWORK_ALLOW_VAR', 'endpointOf', 'endpointText', 'endpointsText', 'guardNetwork', 'hostKey', 'networkRefusedLine', 'parseEndpoints', 'refusedOfLine', 'Endpoint', 'GuardOptions', 'Refused',
      'McpFace', 'McpLimits', 'readClientBundle', 'CLIENT_ENTRY', 'ClientBundle',
      'LlmWire', 'LlmWireOptions', 'UNSENDABLE_CONTENT', 'messageFromWire', 'requestFromWire', 'filledWire', 'deferredProblems', 'isObjectSchema', 'schemaFromWire', 'lenientJson', 'plannedOf', 'AnswerDecoder',
      'usageToWire', 'usageFromWire', 'chunkToWire', 'chunkFromWire', 'ChunkWriter', 'ChunkReader', 'responseToWire', 'decisionInputToWire', 'decisionInputFromWire',
      'addressVerdict', 'followRedirects', 'isLocalName', 'isPrivateAddress', 'systemLookup', 'REDIRECT_STATUSES', 'AddressRefusal', 'AddressRules', 'AddressVerdict',
      'FollowedResponse', 'HostLookup', 'PinnedConnect', 'pinnedConnect', 'RedirectOptions', 'RedirectProblems',
      'localStorePaths', 'LocalStorePaths', 'fileHash',
    ],
  },
  { id: 'core-types', title: 'Core types', exports: [], reference: true, each: 'top' },
];
