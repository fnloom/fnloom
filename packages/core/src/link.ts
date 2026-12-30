/**
 * The system link: how the hub and a system talk over the system's one WebSocket. Both directions are plain ayepi
 * request and response. `hubLinkSpec` is what a system calls on the hub; `systemLinkSpec` is what the hub calls on a
 * system (ayepi peers). Every endpoint has a short explicit `ws` id so frames stay small. Large content never rides
 * in a frame: it moves as a `ContentRef` fetched in chunks.
 */
import { ctx, endpoint, middleware, spec, use, type AnySpec } from '@ayepi/core';
import { telemetry } from '@ayepi/otel';
import { z } from 'zod';
import { LlmForward, LlmForwardChunk } from './llm.ts';
import { ImageEstimate, ImageForwardEvent, ImageForwardRequest, ModelForward, ModelForwardResult } from './model-calls.ts';
import { FleetInstance, PairingInfo } from './package.ts';
import { MACHINE_NAME_MAX } from './records/chat-instances.ts';
import { ProtocolRange } from './updates.ts';
import { AutoPairGrant, AutoPairProof } from './auto-pair.ts';
import { FnShare, FnUsable } from './access.ts';
import { ConnectAccountRequest, ConnectFinish, ConnectionAccount, ConnectResult, ConnectStart, ConnectionUpdate, InstanceConnect, RunConnection } from './connections.ts';
import { ProviderToken } from './connect-providers.ts';
import { SourceChanged, SourceChoicesAnswer, SourceChoicesRequest, SourceListAnswer, SourceListRequest, SourceReadAnswer, SourceReadRequest, SourceTokenRequest, SourceWatchRequest } from './source-systems.ts';
import { ProviderChat, ProviderChunk, ProviderDecide, ProviderDecideResult, ProviderEmbed, ProviderEmbedResult, ProviderModels, ProviderModelsResult } from './system-providers.ts';
import { ValidateAnswer, ValidateRequest } from './validation.ts';
import { ApprovedRun, ArgsCheckAnswer, ArgsCheckRequest, PairingGrant, PairingGrantRequest, PreviewRequest, ProposeRun, ProposedRun } from './approvals.ts';
import { HubModelInfo } from './admin.ts';
import { HostRefusal, PreviewAnswer } from './lifecycle.ts';
import { StoreBackupId, StoreLease, StoreLeaseId, StoreMoveId, StoreMoveProgress, StoreOpen, StoreResult, StoreRowsToken, StoreSnapshotName, StoreStatement, StoreStatusReport } from './stores.ts';
import { DecideAnswer, DecideRequest } from './decisions.ts';
import { QueryRows, QueryRunRequest, QueryValidateAnswer, QueryValidateRequest } from './query-source.ts';
import { DataRecord, RecordChange, RecordGet, RecordId, RecordPage, RecordQuery, RecordRemove, RecordSave, RecordsGet, RecordsRemove, RecordsSave, RecordsSaved, RecordTableQuery } from './data.ts';
import { MentionRequestId, MentionResourceHits, MentionResourceSearch } from './mention-search.ts';
import { FlagsAnswer } from './sensitivity.ts';
import { VaultReadAnswer, VaultReadRequest } from './vault.ts';
import { ClaimsAnswer, ClaimsRequest } from './claims.ts';
import { ResultTable } from './registries.ts';
import { FnExamplesPage, FnExamplesPatch, FnExamplesQuery, FnSearchPage, FnSearchQuery, KindEstimateAnswer, KindEstimateRequest } from './fn-facts.ts';
import { HookBlock, HookInput, ImportReport, KindDescription, KindFnShape, Manifest, ManifestPatch, MentionHover, MentionOption } from './manifest.ts';
import {
  ActorId, DeliveryId, Duration, FnKindName, HandlerCallId, InstanceName, Json, LocalName, MAIN_INSTANCE, JsonObject, PairingId, QualifiedName, RunId, SessionId, SystemName, Timestamp, Usd, page,
} from './primitives.ts';
import { HttpUrl } from './urls.ts';
import {
  HubCapabilityList, KindFnsPage, KindFnsQuery, PeopleNoticed, PeopleNoticeRequest, StartAsOwner, StartedRun, SystemAudited, SystemAuditRequest, SystemNotice,
} from './owner-runs.ts';
import { InstanceMode, TypeDefinitions } from './records/systems.ts';
import { GrantedHubMcp, McpConnectAnswer, MintMcpTokenArgs } from './records/mcps.ts';
import { SystemEvent } from './system-events.ts';
import { ConnectionProblem, EmitEventsAnswer, EmitEventsRequest, EventsOnNotice, HubEventsBatch } from './events.ts';
import { ContentRef, Link, ReadWant, ResourceChange, ResourceRead, ResourceRoot, ResourceStat, ResourceUri, Section, SectionKey } from './resources.ts';
import {
  AllowedOperations, BudgetLeft, HandlerAnswer, OutcomeWire, ProgressReport, RunInfo, RunSettled, RunUpdate, TimeInfo, UndoOutcome, UserInfo,
} from './run.ts';

// ─── Handshake ────────────────────────────────────────────────────────────────

/**
 * The version of this protocol: the newest this code speaks.
 *
 * - `1`: systems built with `@fnloom/sdk` up to 0.11, and hubs up to 0.11. Either refuses a call whose body has a
 *   top-level key its endpoint doesn't know (`key "…" does not belong to this endpoint`), so the other side sends it
 *   only the keys protocol 1 has (`fitLinkBody` over `LINK_V1_BODY_KEYS` or `LINK_V1_HUB_BODY_KEYS`) and none of
 *   the endpoints added since. Keys added deeper in a body reach it and are dropped there (its schemas strip what they
 *   don't know).
 * - `2`: both sides drop top-level keys they don't know too (`dropUnknownKeys`), so each sends the other every field;
 *   a field added later needs no new protocol as long as a side that doesn't know it can do without it.
 */
export const LINK_PROTOCOL = 2;

/**
 * The oldest link protocol this code still speaks. A change to the protocol keeps the previous one accepted for at
 * least one release, so systems built with an older SDK keep connecting while they are rebuilt.
 */
export const LINK_PROTOCOL_MIN = 1;

/** The link protocols this code speaks. */
export const LINK_PROTOCOLS: ProtocolRange = { min: LINK_PROTOCOL_MIN, max: LINK_PROTOCOL };

/** A protocol range as people read it: `1`, or `1–2`. */
export function protocolText(range: ProtocolRange): string {
  return range.min === range.max ? String(range.max) : `${String(range.min)}–${String(range.max)}`;
}

/**
 * The protocol a hub speaking `hub` and a system saying `hello` will both speak: the newest in both ranges, or undefined
 * when there is none (the hub refuses the hello, saying which it speaks). A system that gives no range speaks only its
 * `protocol`.
 */
export function agreedProtocol(hello: { readonly protocol: number; readonly protocols?: ProtocolRange | undefined }, hub: ProtocolRange = LINK_PROTOCOLS): number | undefined {
  const theirs = hello.protocols ?? { min: hello.protocol, max: hello.protocol };
  const top = Math.min(theirs.max, hub.max);
  return top >= Math.max(theirs.min, hub.min) ? top : undefined;
}

/**
 * The first link protocol whose systems and hubs drop top-level body keys they don't know instead of refusing the call
 * (`dropUnknownKeys` on both sides of the link).
 */
export const LINK_TOLERANT_PROTOCOL = 2;

/**
 * The top-level body keys of each endpoint a protocol-1 system serves (`systemLinkSpec` as `@fnloom/sdk` 0.9 to 0.11
 * built it; `null`: a body that is not an object, or none, which is never checked key by key). Pinned: a published
 * system can't change, so this never changes either.
 */
export const LINK_V1_BODY_KEYS: Readonly<Record<string, readonly string[] | null>> = {
  paired: ['pairing'],
  run: ['approved', 'args', 'budget', 'configVersion', 'connection', 'deadline', 'fn', 'handlers', 'kind', 'payload', 'resume', 'run'],
  control: ['action', 'run'],
  undo: ['fn', 'fnPayload', 'kind', 'payload', 'run'],
  handler: ['args', 'call', 'handler', 'key', 'run'],
  child: ['key', 'parent', 'run', 'update'],
  check: ['kind', 'payload'],
  context: ['actor', 'args', 'name', 'session', 'time', 'user'],
  roots: null,
  list: ['cursor', 'uri'],
  stat: ['uri'],
  read: ['uri', 'want'],
  sections: ['sectioner', 'uri', 'version'],
  watch: ['on', 'uris'],
  content: ['length', 'offset', 'ref'],
  hook: ['hook', 'message'],
  mentions: ['actor', 'provider', 'query', 'request', 'session', 'time', 'user'],
  mentionHover: ['actor', 'provider', 'session', 'target', 'time', 'user'],
  mentionText: ['actor', 'provider', 'session', 'target', 'time', 'user'],
  event: null,
  action: ['action', 'actor', 'delivery', 'input', 'run', 'session', 'time', 'user'],
  form: ['delivery', 'run', 'value'],
  restart: ['reason'],
  stop: ['reason', 'timeout'],
  configure: ['previous', 'value', 'version'],
  export: ['timeout'],
  validate: null,
  preview: ['args', 'fn', 'kind', 'payload', 'run', 'user'],
  estimate: ['args', 'history', 'kind', 'payload'],
  providerChat: ['model', 'provider', 'request', 'run', 'stream'],
  providerEmbed: ['inputs', 'model', 'provider'],
  providerDecide: ['input', 'model', 'provider', 'questions'],
  providerModels: ['provider'],
  connectStart: ['connection', 'instance', 'key', 'owner', 'redirect', 'state'],
  connectFinish: ['answer', 'connection', 'instance', 'key', 'owner', 'redirect'],
  connectAccount: ['connection', 'owner', 'token'],
  disconnect: ['credentials', 'id', 'owner'],
  sourceList: ['connection', 'kind', 'page', 'source'],
  sourceRead: ['connection', 'file', 'kind', 'listedAt', 'maxBytes', 'maxTotalBytes', 'source'],
  sourceChoices: ['connection', 'field', 'kind', 'location', 'parent'],
  sourceWatch: ['connection', 'kind', 'on', 'source'],
  flags: ['args', 'fn', 'kind', 'payload', 'run', 'user'],
  claims: ['args', 'caller', 'fn', 'session', 'user'],
  checkArgs: ['args', 'deadline', 'fn', 'run', 'user'],
  storeProbe: ['to'],
  storeMove: ['from', 'move', 'to'],
  storeMoveEnd: ['from', 'move', 'outcome', 'to'],
  storeDiscard: null,
};

/**
 * The top-level body keys of each endpoint a protocol-1 hub serves (`hubLinkSpec` as the 0.11 hub has it; `null` as
 * in `LINK_V1_BODY_KEYS`). What a system built with this SDK sends a hub that speaks only protocol 1. Pinned.
 */
export const LINK_V1_HUB_BODY_KEYS: Readonly<Record<string, readonly string[] | null>> = {
  hello: [
    'autoPair', 'boot', 'contractHash', 'instance', 'instances', 'manifestHash', 'name', 'pairingToken', 'protocol',
    'protocols', 'publicKey', 'role', 'sdk', 'version',
  ],
  prove: ['signature'],
  pairingInfo: ['configSecrets', 'configType', 'description', 'instance', 'pairing', 'store'],
  manifest: [
    'about', 'actions', 'attachments', 'capability', 'client', 'config', 'configComponent', 'configSecrets', 'connect',
    'context', 'contributes', 'description', 'events', 'fns', 'grants', 'groups', 'hash', 'hooks', 'kinds', 'mentions',
    'name', 'pages', 'providers', 'registries', 'requires', 'resources', 'runtime', 'sectioners', 'settings',
    'sources', 'store', 'types', 'vault', 'version',
  ],
  patch: ['hash', 'lists', 'remove', 'roots', 'upsert'],
  call: ['args', 'background', 'budget', 'fn', 'handlers', 'key', 'on', 'parent'],
  handle: ['args', 'handler', 'run'],
  control: ['action', 'run'],
  progress: ['progress', 'run'],
  allow: ['operations', 'run'],
  undoWith: ['run', 'undo'],
  updateResult: ['result', 'run'],
  attach: ['item', 'run'],
  types: ['names', 'run'],
  fnShape: ['name'],
  resourcesChanged: ['changes'],
  llm: ['model', 'request', 'run', 'stream'],
  model: null,
  modelImage: [
    'background', 'count', 'drafts', 'fidelity', 'format', 'image', 'mask', 'modality', 'model', 'prompt', 'quality',
    'references', 'run', 'seed', 'size',
  ],
  modelEstimate: [
    'background', 'count', 'drafts', 'fidelity', 'format', 'image', 'mask', 'modality', 'model', 'prompt', 'quality',
    'references', 'run', 'seed', 'size',
  ],
  resource: ['run', 'sections', 'uri', 'want'],
  resourceSections: ['run', 'uri'],
  content: ['length', 'offset', 'ref', 'run'],
  upload: ['chunk', 'last', 'mime', 'upload'],
  setting: ['run', 'setting'],
  stateGet: ['owner'],
  stateSet: ['clear', 'owner', 'patch', 'version'],
  log: ['fields', 'key', 'level'],
  connectionUpdate: ['connection', 'update'],
  sourceChanged: ['source'],
  sourceToken: ['source'],
  instanceConnect: ['flow', 'share', 'title'],
  shareFn: ['fn', 'run', 'share'],
  usableFns: ['fns', 'run'],
  propose: ['approver', 'args', 'ask', 'chat', 'fn', 'for', 'key', 'parent', 'preview'],
  decide: ['candidates', 'max', 'question', 'run'],
  fleet: [],
  searchFns: [
    'available', 'effects', 'filters', 'instance', 'items', 'kinds', 'limit', 'match', 'modes', 'names', 'niches',
    'off', 'offset', 'order', 'returnNotApplicable', 'run', 'scopes', 'semanticOver', 'statuses', 'systems', 'text',
    'types', 'visibility',
  ],
  fnExamples: ['fn', 'limit', 'offset', 'query'],
  examples: ['fn', 'remove', 'upsert'],
  models: [],
  grantPairing: ['run', 'subject'],
  notifyAdmins: ['body', 'title'],
  notify: ['notice', 'run'],
  kindFns: ['changedSince', 'cursor', 'kind', 'limit'],
  startRun: ['args', 'fn', 'key', 'maxSpend', 'priority'],
  notifyOwner: ['fn', 'notice'],
  reportRefusal: ['attempt', 'detail', 'instance', 'rule'],
  mentionResources: ['limit', 'query', 'request', 'roots'],
  records: ['query', 'run', 'search', 'type'],
  record: ['id', 'run', 'type'],
  recordTable: ['limit', 'offset', 'query', 'run', 'search', 'type'],
  saveRecord: ['expect', 'id', 'owner', 'run', 'type', 'value'],
  removeRecord: ['id', 'run', 'type'],
  vaultRead: ['host', 'names', 'run'],
  storeOpen: [],
  storeRun: ['lease', 'params', 'sql'],
  storeBegin: [],
  storeCommit: ['lease'],
  storeRollback: ['lease'],
  storeSnapshot: [],
  storeRestore: ['snapshot'],
  storeStatus: ['engine', 'error', 'measure', 'migrations', 'state'],
  storeExport: ['move'],
  storeDownload: ['length', 'move', 'offset'],
  storeUpload: ['chunk', 'move', 'offset'],
  storeUploadDone: ['bytes', 'hash', 'move'],
  storeMoveProgress: ['move', 'progress'],
};

/**
 * The body a side of the link may send a peer that speaks `protocol` on `endpoint`: all of `data` from protocol 2 on;
 * for protocol 1, only the top-level keys that peer knows (`keys`: `LINK_V1_BODY_KEYS` for a system,
 * `LINK_V1_HUB_BODY_KEYS` for a hub), or `undefined` when it has no such endpoint.
 */
export function fitLinkBody(protocol: number, endpoint: string, data: unknown, keys: Readonly<Record<string, readonly string[] | null>> = LINK_V1_BODY_KEYS): { data: unknown } | undefined {
  if (protocol >= LINK_TOLERANT_PROTOCOL) return { data };
  if (!Object.hasOwn(keys, endpoint)) return undefined;
  const known = keys[endpoint];
  if (known === null || known === undefined || typeof data !== 'object' || data === null || Array.isArray(data)) return { data };
  return { data: Object.fromEntries(Object.entries(data).filter(([key]) => known.includes(key))) };
}

/** Whether `error` is a peer refusing a call for a top-level key its endpoint doesn't know (a protocol-1 peer). */
export function refusedUnknownKey(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'VALIDATION' && error.message.includes('does not belong to this endpoint');
}

/** The first call from a system. A new name starts pairing; a known name gets a challenge. */
export const Hello = z.object({
  /** The newest link protocol the system speaks (an older hub reads only this). */
  protocol: z.number().int().min(1),
  /** Every link protocol the system speaks; absent for a system built before ranges (it speaks `protocol` alone). */
  protocols: ProtocolRange.optional(),
  /** The version of `@fnloom/sdk` the system was built with; absent for a system built before it was sent. */
  sdk: z.string().optional(),
  name: SystemName,
  version: z.string(),
  /** Which copy of the system this is (`FNLOOM_INSTANCE`); a system that runs one copy is `main`. */
  instance: InstanceName.default(MAIN_INSTANCE),
  /** Whether the system runs one instance or a fleet (`system.json`'s `instances`); absent for a system without one. */
  instances: InstanceMode.optional(),
  /** New per process start, to tell a restart from a reconnect. */
  boot: z.string(),
  /** The name of the machine it runs on (its host name), shown with the instance; absent from older systems. */
  machine: z.string().max(MACHINE_NAME_MAX).optional(),
  /** The system's public key (Ed25519, SPKI DER as base64). */
  publicKey: z.string(),
  manifestHash: z.string(),
  /**
   * The hash of its contract parts (the SDK's `contractHash`), which a pairing token granted to an approved
   * install (`boundTo.manifestHash`) must match.
   */
  contractHash: z.string().optional(),
  pairingToken: z.string().optional(),
  /** An auto-pair secret: re-pairs this instance with the new key once the challenge is signed. */
  autoPair: AutoPairProof.optional(),
  /**
   * `worker`: a worker replica of the system (`FNLOOM_SYSTEM_ROLE=worker`), an extra copy that serves only the fns its
   * contract routes to replicas (`routing: { to: 'replicas' }`), so heavy calls spread over several processes or
   * machines. The hub sends it nothing else. Absent: an ordinary instance.
   */
  role: z.enum(['worker']).optional(),
  /**
   * What the system serves beyond what its protocol says: `query` (`QUERY_FEATURE`): it checks and runs queries over
   * its queryable types (`queryValidate`, `queryRun`). Absent from older systems, which are sent none of it.
   */
  features: z.array(z.string().min(1).max(40)).max(20).optional(),
});
export type Hello = z.infer<typeof Hello>;

/** The hub's answer to `hello`: sign this nonce, or wait for an admin to approve the pairing. */
export const HelloReply = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('challenge'), nonce: z.string() }),
  z.object({
    kind: z.literal('pairing'),
    pairing: PairingId,
    /** Shown by the system so the admin can compare it (absent when a token is being checked). */
    code: z.string().optional(),
    /** Where the admin approves it. */
    url: z.string(),
    expiresAt: Timestamp,
  }),
]);
export type HelloReply = z.infer<typeof HelloReply>;

/** The system's signature over the challenge nonce. */
export const ChallengeAnswer = z.object({ signature: z.string() });
export type ChallengeAnswer = z.infer<typeof ChallengeAnswer>;

/** Size limits that keep system traffic small. */
export const LinkLimits = z.object({
  /** Largest frame; bigger content goes as a `ContentRef`. */
  maxFrame: z.number().int().min(1024),
  maxChunk: z.number().int().min(1024),
  heartbeat: Duration,
});
export type LinkLimits = z.infer<typeof LinkLimits>;

/** A system's config value as the hub holds it. */
export const ConfigValue = z.object({ value: Json, version: z.number().int().min(1) });
export type ConfigValue = z.infer<typeof ConfigValue>;

/** The hub accepts the system. */
export const Welcome = z.object({
  /**
   * The instance the hub knows this key as. An admin may rename an instance as they approve its pairing, so a system
   * takes its name from here rather than from what it asked for.
   */
  instance: InstanceName,
  /** The system's config, if a valid one is set. Without one the system waits, unusable. */
  config: ConfigValue.optional(),
  /** Why it is starting, so the SDK runs the right lifecycle events. */
  start: z.object({ first: z.boolean(), upgradedFrom: z.string().optional() }),
  /** A short-lived token for HTTP (asset upload, presigned content). */
  token: z.string(),
  /** The hub's copy is stale: send the manifest. */
  sendManifest: z.boolean(),
  limits: LinkLimits,
  /** A new auto-pair secret: when one was granted at pairing, or rotated because the last one was used. */
  autoPair: AutoPairGrant.optional(),
  /**
   * Where the instance's store lives (`stores.ts`): with the system unless the admin chose otherwise. A system whose
   * contract declares no store ignores it. An external database's connection comes revealed.
   */
  store: StoreOpen.optional(),
  /** The link protocol the hub and the system agreed on (absent from a hub that speaks one protocol). */
  protocol: z.number().int().min(1).optional(),
  /**
   * What this hub has beyond the protocol (`HUB_FEATURES`): `events` when it keeps hub events, so a system's `ctx.emit`
   * and `on` handlers work; `refs` when it knows stored types' refs and indexes and queryable types (`REFS_FEATURE`).
   * Absent (an older hub): none, emits are quiet no-ops, and a manifest comes without them. No protocol change needed.
   */
  features: z.array(z.string()).optional(),
});
export type Welcome = z.infer<typeof Welcome>;

/** Who is on the other end of a link connection, once the handshake is done: the system, its instance and this process start. */
export const LinkSession = z.object({ system: SystemName, instance: InstanceName, boot: z.string() });
export type LinkSession = z.infer<typeof LinkSession>;

/**
 * The link's session guard. Every hub link endpoint except the handshake requires it; its impl (in the hub's link
 * module) refuses a connection that hasn't finished the handshake and provides `link` to handlers.
 */
export const linkSession = middleware('linkSession', { provides: ctx<{ link: LinkSession }>() });

/**
 * Request telemetry on the system link (`@ayepi/otel`): every call a system makes on the hub gets a request id, trace
 * context for the logs inside it, and request and response lines. The hub binds it on the link server.
 */
export const linkTel = telemetry({ name: 'linkTel' });

// ─── Running ──────────────────────────────────────────────────────────────────

/** What a resuming run gets back: its resume state and the results of calls that already finished, by key. */
export const ResumeWire = z.object({
  state: Json,
  calls: z.record(z.string(), RunSettled),
  reason: z.enum(['resumed', 'restart']),
});
export type ResumeWire = z.infer<typeof ResumeWire>;

/** The hub's request to run a fn. */
export const RunRequest = z.object({
  /** Who and when: the person, their current time, this system and the caller. */
  run: RunInfo,
  /** The fn's local name (`read`, `Entry.reveal`). */
  fn: z.string(),
  kind: FnKindName,
  payload: Json.optional(),
  args: Json,
  budget: BudgetLeft,
  /** The optional handlers the caller can answer. */
  handlers: z.array(z.string()),
  resume: ResumeWire.optional(),
  deadline: Timestamp,
  /** The config version to run with. The system already has the value, so requests stay small. */
  configVersion: z.number().int().min(0),
  /** The person's connection a per-person fn acts as (`connect` systems), with its credentials revealed. */
  connection: RunConnection.optional(),
  /** The approval this run went ahead on, for a fn with `approval` or `flags` (`ctx.approved`), so it can check what it runs. */
  approved: ApprovedRun.optional(),
});
export type RunRequest = z.infer<typeof RunRequest>;

/** A run's session state, or an action's: who is asking decides which declared fields are visible. */
export const StateOwner = z.union([z.object({ run: RunId }), z.object({ delivery: DeliveryId })]);
export type StateOwner = z.infer<typeof StateOwner>;

/**
 * Who is asking, for requests a person causes (mentions, actions, dynamic context): their session, their actor, and
 * the same who-and-when a run gets, so a system never guesses at the person or their "today".
 */
export const Asker = z.object({ session: SessionId, actor: ActorId, user: UserInfo, time: TimeInfo });
export type Asker = z.infer<typeof Asker>;

/**
 * What an installed system's logger puts before each line it prints, when the hub asks it to (`FNLOOM_LOG_MARK`): this
 * character, the line's number and this character again. The hub reads what the process prints, and so tells the lines
 * it also gets over the link from the rest. The logger prints a mark with no number once, when it is made.
 */
export const LOG_MARK = '\u001e';

/** A log line forwarded from a system. */
export const LogLine = z.object({
  level: z.enum(['debug', 'info', 'warn', 'error']), key: z.string(), fields: JsonObject,
  /** When it was logged, for one kept while the hub couldn't be reached. Absent: just now. */
  at: Timestamp.optional(),
  /** Its number among the lines the logger printed marked (`LOG_MARK`). */
  seq: z.number().int().optional(),
});
export type LogLine = z.infer<typeof LogLine>;

/** What can be done to a running run: stop it for good, or pause it to resume later. */
export const RunControlAction = z.enum(['cancel', 'pause']);
export type RunControlAction = z.infer<typeof RunControlAction>;

/** Cancel or pause a run. The hub sends it to the system running the run; a system sends it for its own child calls. */
export const RunControl = z.object({ run: RunId, action: RunControlAction });
export type RunControl = z.infer<typeof RunControl>;

/** Whether a cancel or pause was taken up, and why not. */
export const ControlReply = z.object({ accepted: z.boolean(), reason: z.string().optional() });
export type ControlReply = z.infer<typeof ControlReply>;

/** Why a system is told to stop. */
export const StopReason = z.enum(['restart', 'upgrade', 'shutdown', 'removed']);
export type StopReason = z.infer<typeof StopReason>;

// ─── What a system calls on the hub ──────────────────────────────────────────

/** What a system tells its hub's admins (`notifyAdmins`): a short title and a plain-words body. */
export const AdminNotice = z.object({ title: z.string().min(1).max(120), body: z.string().max(2000) });
export type AdminNotice = z.infer<typeof AdminNotice>;

const linked = use(linkTel, linkSession).group({
  manifest: { body: Manifest, response: ImportReport, ws: 'mf' },
  patch: { body: ManifestPatch, response: ImportReport, ws: 'mp' },
  /** A call from inside a run. Queued like every run; replies when it settles (or goes to the background). */
  call: {
    body: z.object({
      parent: RunId,
      fn: QualifiedName,
      args: Json,
      key: z.string(),
      budget: z.object({ cost: Usd.optional(), time: Duration.optional() }).optional(),
      /** The optional handlers this caller supplies; the hub relays them back over `handler`. */
      handlers: z.array(z.string()),
      background: z.boolean(),
      /** Which instance of a fleet runs the child (`ctx.call(ref, args, { on })`); absent, the hub picks (`InstanceRouter`). */
      on: InstanceName.optional(),
    }),
    response: RunSettled,
    ws: 'call',
  },
  /** A run calls one of its caller's handlers (`ctx.handlers.confirm(...)`). The hub relays it to whoever answers. */
  handle: { body: z.object({ run: RunId, handler: z.string(), args: Json }), response: HandlerAnswer, ws: 'ha' },
  /** Cancel or pause a child run this system called (`FnCall.cancel()` / `pause()`). */
  control: { body: RunControl, response: ControlReply, ws: 'cl' },
  /** Report how far one of this system's runs has got (`ctx.progress`): a fraction with a message, or a named step's status. Ignored once the run has settled. */
  progress: { body: z.object({ run: RunId, progress: ProgressReport }), ws: 'pg' },
  /** Change what may be done to one of this system's running runs now (`ctx.allow`): cancel, pause, send to the background. Operations left out keep their value. */
  allow: { body: z.object({ run: RunId, operations: AllowedOperations.partial() }), ws: 'al' },
  /** Record the payload that undoes one of this system's runs (`ctx.undoWith`); the last one sent wins, and the hub hands it back in `undo`. */
  undoWith: { body: z.object({ run: RunId, undo: Json }), ws: 'uw' },
  /**
   * Replace the saved result of a finished run of one of this system's fns (`ctx.updateResult`): a choice made on its
   * card changed what the run produced. The hub checks the value with the fn's result type, keeps it, and tells every
   * chat showing the run to read it again. Only the system's own runs, and only finished (`done`) ones.
   */
  updateResult: { body: z.object({ run: RunId, result: Json }), response: z.object({ revision: z.number().int().min(1) }), ws: 'ur' },
  /** Attach to the run's assistant message: a system attachment (its data checked by the hub too) or a link. */
  attach: {
    body: z.object({
      run: RunId,
      item: z.union([z.object({ attachment: QualifiedName, data: Json, title: z.string() }), z.object({ link: Link })]),
    }),
    ws: 'at',
  },
  /**
   * Named type definitions another system declared, with every named type they reference (dependencies first), so a
   * system can load and use them. Names the hub doesn't know, or `run`'s person (the system itself without a run) may
   * not see, come back in `missing`.
   */
  types: { body: z.object({ names: z.array(QualifiedName).min(1), run: RunId.optional() }), response: TypeDefinitions, ws: 'ty' },
  /**
   * Widget pass: another system's fn as a kind's check sees it (`KindCheckCtx.fn`): its args, result and description,
   * absent when the hub doesn't know it or the system may not see it.
   */
  fnShape: {
    body: z.object({ name: QualifiedName }),
    response: z.object({ fn: KindFnShape.optional() }),
    ws: 'fsh',
  },
  /** Resources this instance serves changed under a watched root: the hub indexes them again and passes the change on. Changes to URIs another instance serves are ignored. */
  resourcesChanged: { body: z.object({ changes: z.array(ResourceChange) }), ws: 'rc' },
  /** The LLM forward behind `ctx.llm` and the aeye provider systems use. */
  llm: { body: LlmForward, streamOut: LlmForwardChunk, ws: 'llm' },
  /**
   * Every other modality through the hub provider (embeddings, images, transcription, speech): one `ModelCall` each,
   * budgeted and attributed to `run`. Nothing a system does reaches a provider any other way.
   */
  model: { body: ModelForward, response: ModelForwardResult, ws: 'mdl' },
  /**
   * An image call whose drafts stream back while it runs (`ctx.llm.image(input, { onDraft })`): each draft as a content
   * ref, then the result. Recorded and budgeted like `model`.
   */
  modelImage: { body: ImageForwardRequest, streamOut: ImageForwardEvent, ws: 'mdi' },
  /**
   * What an image call would cost, on which model and provider, and how that model takes a mask, before anything is
   * sent (`ctx.llm.estimateImage`): aeye's own priced estimate. No model is called and nothing is recorded or charged.
   */
  modelEstimate: { body: ImageForwardRequest, response: ImageEstimate, ws: 'mde' },
  /** Resource access for `ctx.resources`, routed to whichever system serves the URI. */
  resource: {
    body: z.object({
      uri: ResourceUri,
      want: z.array(ReadWant),
      run: RunId.optional(),
      /** Only these sections' text (`ctx.resources.text(uri, sections)`). */
      sections: z.array(SectionKey).min(1).optional(),
    }),
    response: ResourceRead,
    ws: 'rs',
  },
  /** A resource's sections (`ctx.resources.sections`), as `run`'s person may read it. */
  resourceSections: { body: z.object({ uri: ResourceUri, run: RunId.optional() }), response: z.array(Section), ws: 'rsc' },
  /** A slice of stored content, read as `run`'s person (the system itself without a run). */
  content: { body: z.object({ ref: ContentRef, offset: z.number().int().min(0), length: z.number().int().min(1), run: RunId.optional() }), response: z.object({ chunk: z.string() }), ws: 'ct' },
  /** Upload content (base64 chunks); the last chunk returns the ref. */
  upload: { body: z.object({ upload: z.string(), chunk: z.string(), last: z.boolean(), mime: z.string() }), response: z.object({ ref: ContentRef.optional() }), ws: 'up' },
  /** A setting's value for the person one of this system's runs is for (`ctx.setting`): their own, else the first of their groups' that is set; absent when none is. */
  setting: { body: z.object({ run: RunId, setting: QualifiedName }), response: z.object({ value: Json.optional() }), ws: 'st' },
  /** Session state: the hub reads and writes only the fields the fn or action declared, matched by name and type. */
  stateGet: { body: z.object({ owner: StateOwner }), response: z.object({ values: JsonObject, version: z.number().int() }), ws: 'sg' },
  /** Refused with `conflict` if another write came in after `version` (the SDK retries). */
  stateSet: {
    body: z.object({ owner: StateOwner, patch: JsonObject, clear: z.array(z.string()), version: z.number().int().optional() }),
    response: z.union([z.object({ version: z.number().int() }), z.object({ conflict: z.literal(true) })]),
    ws: 'ss',
  },
  log: { body: LogLine, ws: 'lg' },
  /** Refreshed credentials for a person's connection, or that it expired. */
  connectionUpdate: { body: ConnectionUpdate, ws: 'cu' },
  /** A source this system watches (`sourceWatch`) changed at the service: the hub syncs it soon. */
  sourceChanged: { body: SourceChanged, ws: 'sch' },
  /**
   * A fresh token for a source this system watches (its connection's, refreshed by the hub). Refused unless the source
   * is of a kind this system offers and the hub asked it to watch; `CONNECTION_NEEDED` when the person must sign in again.
   */
  sourceToken: { body: SourceTokenRequest, response: ProviderToken, ws: 'stk' },
  /** Build 9: how people connect to this instance now (an instance-scoped `connect` system), sent on start and on every config change. */
  instanceConnect: { body: InstanceConnect, ws: 'ic' },
  /** A running fn gives a fn of its system (one it added) to its run's person, with who else may use it. */
  shareFn: { body: FnShare, ws: 'sh' },
  /** Which of the named fns of its system a running fn's person may use now (the rest are left out). */
  usableFns: { body: FnUsable, response: z.object({ fns: z.array(LocalName) }), ws: 'uf' },
  /** Add a run of one of its own fns that waits for approval, with its preview (`ctx.propose`). */
  propose: { body: ProposeRun, response: ProposedRun, ws: 'po' },
  /** Ask the admin's decision model to choose between candidates (`ctx.decide`); `off` when none is set. */
  decide: { body: DecideRequest, response: DecideAnswer, ws: 'de' },
  /** Every paired instance of the asking system, with its config (secrets kept back) and its own types. */
  fleet: { body: z.object({}), response: z.array(FleetInstance), ws: 'fl' },
  /**
   * Search fns and context in the hub's database (`ctx.searchFns`), as `run`'s person sees them (as the system
   * itself without one: its own fns and what is public). How `get_input` and `get_query` find saved fns.
   */
  searchFns: { body: FnSearchQuery.extend({ run: RunId.optional() }), response: FnSearchPage, ws: 'sf' },
  /** A page of a fn's examples, the most relevant to `query` first (`ctx.fnExamples`). */
  fnExamples: { body: FnExamplesQuery, response: FnExamplesPage, ws: 'fx' },
  /** Add, replace or remove examples of the system's own fn while running (`RunningSystem.examples`). */
  examples: { body: FnExamplesPatch, response: z.object({ added: z.number().int().min(0), removed: z.number().int().min(0) }), ws: 'xp' },
  /**
   * The models the system may use, with the roles they fill, for its aeye (`ctx.ai()` / `hubAi()`). The hub
   * answers calls outside runs too, charged to the system's own budget and limits, and records every one.
   */
  models: { body: z.object({}), response: z.array(HubModelInfo), ws: 'mo' },
  /**
   * An approved install run (`fs/install_system`, approver `admins`) asks for a one-time pairing token bound
   * to its subject. Refused unless `run` is this system instance's running, approved run whose stored preview has an
   * equal `subject`.
   */
  grantPairing: { body: PairingGrantRequest, response: PairingGrant, ws: 'gp' },
  /**
   * Tell the hub's admins something about this system that needs a person (`ctx.notifyAdmins`), e.g. a hosted
   * system disabled after too many crashes. Each admin gets an inbox item that links to the system's page.
   */
  notifyAdmins: { body: AdminNotice, ws: 'na' },
  /**
   * The hub MCPs that name this system among their grantees and are on (`ctx.hubMcps`), for its config page: each
   * with its address, the person its calls run as and what it exposes. Never a secret.
   */
  hubMcps: { body: z.object({}), response: z.array(GrantedHubMcp), ws: 'hmc' },
  /**
   * A short-lived session token for one of those MCPs, with its full address (`ctx.connectHubMcp`), for a session the
   * system starts or keeps running (`hub/mint_mcp_token` from outside a run). Answered with why not when the MCP is
   * gone or off, the system isn't a grantee, or `person` isn't the MCP's own person.
   */
  mcpConnect: { body: MintMcpTokenArgs, response: McpConnectAnswer, ws: 'hmt' },
  /**
   * Tell the person a run of this system is for something (`ctx.notify`): an inbox item and a push, to them only.
   * Refused unless the run is this instance's and still acting.
   */
  notify: { body: z.object({ run: RunId, notice: SystemNotice }), ws: 'nf' },
  /**
   * Capability `runs` (owner-runs.ts): the fns of one of this system's kinds, with owner, title, version and payload, a
   * page at a time (`ctx.runs.kindFns`).
   */
  kindFns: { body: KindFnsQuery, response: KindFnsPage, ws: 'kf' },
  /**
   * Capability `runs`: start a run of a fn of one of this system's kinds, as its owner, outside any run and chat
   * (`ctx.runs.start`). Refused unless the owner can still use the hub, the system is live and the owner may run it.
   */
  startRun: { body: StartAsOwner, response: StartedRun, ws: 'sru' },
  /** Capability `runs`: tell the owner of a fn of one of this system's kinds something (`ctx.runs.notify`), never anyone else. */
  notifyOwner: { body: z.object({ fn: QualifiedName, notice: SystemNotice }), ws: 'nfo' },
  /**
   * Capability `notify` (owner-runs.ts): tell people the system names something (`ctx.notifyPeople`): people or groups
   * (expanded to their members), only those who may see records of `audience` (one of the system's own types), each
   * as their own notification choice and the admin's daily limit allow. Answers whom it told and whom it skipped, and why.
   */
  notifyPeople: { body: PeopleNoticeRequest, response: PeopleNoticed, ws: 'nfp' },
  /** The hub's capabilities by name (`ctx.hubCapabilities`), so a system can offer what the hub has (`audit.systems`). */
  hubCapabilities: { body: z.object({}), response: HubCapabilityList, ws: 'hcp' },
  /**
   * Capability `audit`: an entry for the hub's audit log (`ctx.audit`). Kept (`recorded: true`) when the hub has the
   * `audit.systems` capability (its audit log keeps systems' entries); otherwise answered `recorded: false`, never
   * refused for that.
   */
  systemAudit: { body: SystemAuditRequest, response: SystemAudited, ws: 'sau' },
  /**
   * Capability `events`: emit events the system's contract declares (`ctx.emit`, batched). Each is checked against its
   * declared payload type, stamped with its source (the run's person and chat, never the caller's word) and stored, or
   * dropped and counted (off, over its rate, invalid, too big, a duplicate) and answered so: never refused for being off.
   * Only to a hub whose welcome names the `events` feature.
   */
  emitEvents: { body: EmitEventsRequest, response: EmitEventsAnswer, ws: 'eve' },
  /**
   * A person's connection failed even after a refresh (a 401, a revoked grant): the hub marks it as needing to be
   * connected again and fires `hub/connection.needs_reconnect` once, until it is (`ctx.connectionProblem`). Refused unless
   * the connection is this system's (and this instance's, for an instance-scoped one). Only to a hub whose welcome names
   * the `events` feature; an older hub hears it as `connectionUpdate` with `expired`.
   */
  connectionProblem: { body: ConnectionProblem, ws: 'cpb' },
  /**
   * A host reports what its supervisor refused on the machine for an instance it hosts (`HostRefusal`: a host
   * outside `grants.network`, a path outside `grants.files`). Refused unless that instance's `host` is this one.
   */
  reportRefusal: { body: HostRefusal, ws: 'rx' },
  // Build 8
  /**
   * Search the hub's resources for an `@` search the hub sent this system (`MentionResourceSearch.request`), as the
   * person who is mentioning. Refused when the request is unknown, stale or another system's.
   */
  mentionResources: { body: MentionResourceSearch, response: MentionResourceHits, ws: 'mr' },
  /** The data system (`data.ts`), as the run's person (`run`), or as the system outside a run. Capability `data`. */
  records: { body: RecordQuery, response: RecordPage, ws: 'rq' },
  record: { body: RecordGet, response: z.object({ record: DataRecord.optional() }), ws: 'rg' },
  recordTable: { body: RecordTableQuery, response: ResultTable, ws: 'rtb' },
  saveRecord: { body: RecordSave, response: DataRecord, ws: 'rsv' },
  removeRecord: { body: RecordRemove, response: z.object({ removed: z.boolean() }), ws: 'rrm' },
  /**
   * The same, for many records of one type in one call (hub feature `dataBatch`): the records found (the rest are gone
   * or not the asker's), each save's outcome in order (one refused leaves the others done), and the ids removed.
   */
  recordsGet: { body: RecordsGet, response: z.object({ records: z.array(DataRecord) }), ws: 'rgx' },
  recordsSave: { body: RecordsSave, response: RecordsSaved, ws: 'rsx' },
  recordsRemove: { body: RecordsRemove, response: z.object({ removed: z.array(RecordId) }), ws: 'rrx' },
  /**
   * Capability `vault`: entries' values for a run's person (theirs, a group's, else the shared one), or outside a run the
   * shared values of the entries `grants.vault` names. A name outside the grant (and the run's fn's needs), an entry the
   * person may not use, or a secret for a `host` not on its hosts is refused before anything is read, and recorded.
   */
  vaultRead: { body: VaultReadRequest, response: VaultReadAnswer, ws: 'vr' },
  // System stores (`stores.ts`). All but `storeStatus` are for a store kept on the hub, and refused for any other.
  /** Open the instance's store on the hub (its file is made the first time); answers once it is open. */
  storeOpen: { body: z.object({}), response: z.object({ bytes: z.number().int().min(0) }), ws: 'sto' },
  /**
   * Run one compiled statement on the instance's store: alone (waiting for an open transaction to end), or inside its
   * transaction when `lease` is given (which renews the lease). Refused: ATTACH, DETACH, load_extension, VACUUM,
   * transaction statements, and pragmas outside a small allowed list.
   */
  storeRun: { body: StoreStatement, response: StoreResult, ws: 'stq' },
  /**
   * The next page of a statement's rows (`StoreResult.more`, asked with `page`), with `more` again while rows are left.
   * Refused (`ROWS_GONE`) once they were read, or left unread past `STORE_ROWS_KEEP`, or the store closed.
   */
  storeMore: { body: z.object({ token: StoreRowsToken }), response: StoreResult, ws: 'stqm' },
  /** Begin a transaction on the store; the hub rolls it back when its lease lapses with no statement. */
  storeBegin: { body: z.object({}), response: StoreLease, ws: 'stb' },
  /** Commit the transaction `lease` holds on the instance's store. */
  storeCommit: { body: z.object({ lease: StoreLeaseId }), ws: 'stc' },
  /** Roll back the transaction `lease` holds on the instance's store. */
  storeRollback: { body: z.object({ lease: StoreLeaseId }), ws: 'str' },
  /** Copy the store aside (`VACUUM INTO`) before migrations run; the hub keeps the last few. */
  storeSnapshot: { body: z.object({}), response: z.object({ snapshot: StoreSnapshotName }), ws: 'stn' },
  /** Put a snapshot back in place of the store (a migration failed part-way). */
  storeRestore: { body: z.object({ snapshot: StoreSnapshotName }), ws: 'stx' },
  /** The instance's store state and migrations, whatever its placement: the hub holds calls until it says `ready`. */
  storeStatus: { body: StoreStatusReport, ws: 'sts' },
  // Moving a store (`stores.ts`): the system copies it, and these carry a SQLite copy to and from the hub. Each is
  // refused unless the asking instance has that move going on now.
  /** Make a whole copy of the store the hub keeps (`VACUUM INTO`) for a move from the hub: its size and sha-256. */
  storeExport: { body: z.object({ move: StoreMoveId }), response: z.object({ bytes: z.number().int().min(0), hash: z.string().regex(/^[0-9a-f]{64}$/) }), ws: 'ste' },
  /** A chunk of that copy, base64. */
  storeDownload: { body: z.object({ move: StoreMoveId, offset: z.number().int().min(0), length: z.number().int().min(1).max(4_000_000) }), response: z.object({ chunk: z.string() }), ws: 'std' },
  /** A chunk of the copy for a move to the hub, base64, at its offset. */
  storeUpload: { body: z.object({ move: StoreMoveId, offset: z.number().int().min(0), chunk: z.string().max(6_000_000) }), ws: 'stu' },
  /** The copy is all sent: the hub checks its size and sha-256 against these, and refuses it if they differ. */
  storeUploadDone: { body: z.object({ move: StoreMoveId, bytes: z.number().int().min(0), hash: z.string().regex(/^[0-9a-f]{64}$/) }), ws: 'stud' },
  /** How far the copy has got, for the admin's view of the move. */
  storeMoveProgress: { body: z.object({ move: StoreMoveId, progress: StoreMoveProgress }), ws: 'stmp' },
});

/** What a system calls on the hub. */
export const hubLinkSpec = spec({
  endpoints: {
    ...use(linkTel).group({
      hello: { body: Hello, response: HelloReply, ws: 'hi' },
      prove: { body: ChallengeAnswer, response: Welcome, ws: 'pr' },
      /**
       * While waiting for pairing: what the pairing page shows (description, instance, config type), so the admin can
       * set config as they approve. Only the socket that started the pairing may send it.
       */
      pairingInfo: { body: PairingInfo, ws: 'pi' },
    }),
    ...linked,
  },
});
export type HubLinkSpec = typeof hubLinkSpec;

// ─── What the hub calls on a system ──────────────────────────────────────────

/** What the hub calls on a system, served by the system over its own connection. */
export const systemLinkSpec = spec({
  endpoints: {
    /** The pairing was approved: say hello again to get a challenge. */
    paired: endpoint({ body: z.object({ pairing: PairingId }), ws: 'pd' }),
    run: endpoint({ body: RunRequest, response: OutcomeWire, ws: 'run' }),
    control: endpoint({ body: RunControl, response: ControlReply, ws: 'ctl' }),
    /**
     * Undo a finished run with the undo payload it registered. `run` is the run as it ran (who it was for); a fn of a
     * kind also carries its kind and the fn's payload, since the kind's system undoes it.
     */
    undo: endpoint({
      body: z.object({ run: RunInfo, fn: z.string(), kind: FnKindName, fnPayload: Json.optional(), payload: Json }),
      response: UndoOutcome,
      ws: 'un',
    }),
    /**
     * Relay a handler call to the system whose run supplied the handler. `run` is that (calling) run and `key` the
     * call key it made the call under, so concurrent calls supplying the same handler stay apart.
     */
    handler: endpoint({ body: z.object({ call: HandlerCallId, run: RunId, key: z.string(), handler: z.string(), args: Json }), response: HandlerAnswer, ws: 'hd' }),
    /**
     * About a child call this system made: the hub created its run (`update` absent), or the run changed. Lets
     * `FnCall.run` resolve as soon as the child exists and `FnCall.watch` follow it.
     */
    child: endpoint({ body: z.object({ parent: RunId, key: z.string(), run: RunId, update: RunUpdate.optional() }), ws: 'ch' }),
    /**
     * The hub moved a running run's deadline: `null` holds it (the run waits for a person, whose time doesn't count),
     * a time sets it again, later by the wait. A system that doesn't know this endpoint keeps the request's deadline.
     */
    deadline: endpoint({ body: z.object({ run: RunId, at: Timestamp.nullable() }), ws: 'dl' }),
    /** Check a payload for one of this system's kinds: its problems, or, when there are none, what a fn of it takes and returns (`KindDescription`). */
    check: endpoint({ body: z.object({ kind: z.string(), payload: Json }), response: z.object({ problems: z.array(z.string()), description: KindDescription.optional() }), ws: 'ck' }),
    /** Dynamic context for a `/command` or a load. `session` is absent for a load outside a session. */
    context: endpoint({ body: Asker.partial({ session: true }).extend({ name: z.string(), args: z.record(z.string(), z.string()) }), response: z.object({ text: z.string() }), ws: 'cx' }),
    /** The resource roots this system serves. The hub asks when the system links and its manifest says it serves resources, and watches the roots marked `watch`. */
    roots: endpoint({ response: z.array(ResourceRoot), ws: 'ro' }),
    /** A page of the resources under a URI, continued with `cursor`. */
    list: endpoint({ body: z.object({ uri: ResourceUri, cursor: z.string().optional() }), response: page(ResourceStat), ws: 'ls' }),
    /** One resource's stat (name, type, version), absent when there is no such resource. */
    stat: endpoint({ body: z.object({ uri: ResourceUri }), response: z.object({ stat: ResourceStat.optional() }), ws: 'sa' }),
    /** Read a resource: the parts `want` names (text, bytes, links). Long text and bytes come back as content refs the hub fetches with `content`. */
    read: endpoint({ body: z.object({ uri: ResourceUri, want: z.array(ReadWant) }), response: ResourceRead, ws: 'rd' }),
    /** Cut a resource, at a version, into sections with one of this system's sectioners. */
    sections: endpoint({ body: z.object({ sectioner: z.string(), uri: ResourceUri, version: z.string() }), response: z.array(Section), ws: 'sc' }),
    /** Start or stop watching resources; while on, the system reports what changes with `resourcesChanged`. */
    watch: endpoint({ body: z.object({ uris: z.array(ResourceUri), on: z.boolean() }), ws: 'wa' }),
    /** A slice of content this system holds (a long read's text or bytes), base64. */
    content: endpoint({ body: z.object({ ref: ContentRef, offset: z.number().int().min(0), length: z.number().int().min(1) }), response: z.object({ chunk: z.string() }), ws: 'ct' }),
    /** Run one of this system's message hooks on a message a person sent in a chat; the blocks it returns go with the message. */
    hook: endpoint({ body: z.object({ hook: z.string(), message: HookInput }), response: z.array(HookBlock), ws: 'hk' }),
    /** `@` search. */
    mentions: endpoint({
      // build 8: `request` ties a resource search the system makes for these options to the person asking (`mentionResources`)
      // optional until the hub lane mints one for every search; a system without one can't search resources for it
      body: Asker.extend({ provider: z.string(), query: z.string(), request: MentionRequestId }),
      response: z.array(MentionOption),
      ws: 'mn',
    }),
    /** A mention's hover card, asked for when a person hovers it. */
    mentionHover: endpoint({ body: Asker.extend({ provider: z.string(), target: Json }), response: z.object({ hover: MentionHover.optional() }), ws: 'mh' }),
    /** A mention's text for the LLM, asked for when the message is sent. */
    mentionText: endpoint({ body: Asker.extend({ provider: z.string(), target: Json }), response: z.object({ text: z.string() }), ws: 'mt' }),
    event: endpoint({ body: SystemEvent, ws: 'ev' }),
    /**
     * A record of one of the system's own stored types was created, changed or removed by someone or something else (the
     * Data page, `hub/records_save`, another system), so it can keep what it derives from them right (`RecordChange`).
     * Sent only to a system whose manifest says it handles them (`Manifest.recordChanges`), over link protocol 2 or
     * newer; fire and forget, never retried. Not in protocol 1 (`LINK_V1_BODY_KEYS`), so an older SDK never gets it.
     */
    recordChanged: endpoint({ body: RecordChange, ws: 'rch' }),
    /**
     * Hub events the system listens to (manifest `listens`), a batch at a time from its durable consumer: answering OK
     * takes them, a failure has them sent again (at least once; `event.id` is the idempotency key). Sent only to a system
     * whose manifest has `listens` (an SDK that knows events), never over protocol 1.
     */
    hubEvents: endpoint({ body: HubEventsBatch, ws: 'hev' }),
    /** Which of the system's declared events are on now (`ctx.events.on`): after its manifest is taken, and on every change. */
    eventsOn: endpoint({ body: EventsOnNotice, ws: 'eon' }),
     /**
     * A query source (`query-source.ts`): check a query the hub wrote over this system's queryable types, as the person
     * may run it. Sent only to a system whose hello lists the `query` feature; not in protocol 1.
     */
    queryValidate: endpoint({ body: QueryValidateRequest, response: QueryValidateAnswer, ws: 'qv' }),
    /** A query source: run a checked query, read only, within its timeout, as the person; the rows it read. */
    queryRun: endpoint({ body: QueryRunRequest, response: QueryRows, ws: 'qr' }),
    /** Deliver a stored action. Replies with the result; the hub keeps it with the delivery. */
    action: endpoint({ body: Asker.extend({ delivery: DeliveryId, action: z.string(), input: Json, run: RunId.optional() }), response: z.object({ result: Json }), ws: 'ac' }),
    /**
     * One of the actions the system's config component may send (`ConfigComponentDecl.actions`), sent by an admin from
     * a config page: answered at once, before the system has a valid config, with no session or delivery.
     */
    configAction: endpoint({ body: z.object({ action: z.string(), input: Json, actor: ActorId }), response: z.object({ result: Json }), ws: 'cfa' }),
    /** Deliver a form submission to the run waiting in `ctx.form()`. */
    form: endpoint({ body: z.object({ delivery: DeliveryId, run: RunId, value: Json }), ws: 'fm' }),
    /** Restart: the system shuts down and its process exits with the restart code, so whatever supervises it starts it again. */
    restart: endpoint({ body: z.object({ reason: z.string() }), ws: 'rt' }),
    /** Stop for a reason; the system runs `lifecycle.stopping` first, within `timeout`. */
    stop: endpoint({ body: z.object({ reason: StopReason, timeout: Duration }), ws: 'sp' }),
    /** The config changed (or was set for the first time). The system runs `lifecycle.configured`. */
    configure: endpoint({ body: ConfigValue.extend({ previous: Json.optional() }), ws: 'cf' }),
    /**
     * The hub is about to copy the instance's data folder for an export: the system runs `lifecycle.exporting` (flush,
     * checkpoint) within `timeout`, then answers with where its data folder is, so the hub copies the folder it uses.
     */
    export: endpoint({ body: z.object({ timeout: Duration }), response: z.object({ data: z.string() }), ws: 'ex' }),
    // Build 4
    /** Run a fn's validation hook (`FnDecl.validate`): its input before the run, its result after it succeeds. */
    validate: endpoint({ body: ValidateRequest, response: ValidateAnswer, ws: 'vl' }),
    /** What a run of a fn with `approval.preview` would do, asked before the person decides. */
    preview: endpoint({ body: PreviewRequest, response: PreviewAnswer, ws: 'pv' }),
    /** What a fn of one of the system's kinds would cost (`KindDecl.estimates`). */
    estimate: endpoint({ body: KindEstimateRequest, response: KindEstimateAnswer, ws: 'es' }),
    /** A chat call for one of the system's providers (manifest `providers`). */
    providerChat: endpoint({ body: ProviderChat, streamOut: ProviderChunk, ws: 'pc' }),
    providerEmbed: endpoint({ body: ProviderEmbed, response: ProviderEmbedResult, ws: 'pe' }),
    /** A decision call for one of the system's providers' decision models (aeye's `decide`). */
    providerDecide: endpoint({ body: ProviderDecide, response: ProviderDecideResult, ws: 'pdc' }),
    /** Which of a provider's models it serves now (its aeye `listModels`); the hub offers only the declared ones. */
    providerModels: endpoint({ body: ProviderModels, response: ProviderModelsResult, ws: 'pml' }),
    /** Per-person systems (`connect`): where to send the person to connect (OAuth), then finish with what came back. */
    connectStart: endpoint({ body: ConnectStart, response: z.object({ url: HttpUrl }), ws: 'cs' }),
    connectFinish: endpoint({ body: ConnectFinish, response: ConnectResult, ws: 'cn' }),
    /** A sign-in the hub made for a provider-flow system: the account and its settings' choices, read with the fresh token. */
    connectAccount: endpoint({ body: ConnectAccountRequest, response: ConnectionAccount, ws: 'cac' }),
    /** The person disconnected: revoke the credentials at the provider where it can. */
    disconnect: endpoint({ body: RunConnection.pick({ id: true, owner: true, credentials: true }), ws: 'dc' }),
    // Source kinds a system offers (manifest `sources`, `source-systems.ts`)
    /** One page of a source's files; ask again with `next` until there is none. */
    sourceList: endpoint({ body: SourceListRequest, response: SourceListAnswer, ws: 'sls' }),
    /** One file's bytes: inline when small, else a content ref the hub fetches with `content`. */
    sourceRead: endpoint({ body: SourceReadRequest, response: SourceReadAnswer, ws: 'srd' }),
    /** The values to pick from for one of a kind's location fields (the add-source wizard). */
    sourceChoices: endpoint({ body: SourceChoicesRequest, response: SourceChoicesAnswer, ws: 'sco' }),
    /** Start or stop watching a source's change feed; while on, the system sends `sourceChanged`. */
    sourceWatch: endpoint({ body: SourceWatchRequest, ws: 'swa' }),
    // Build 8
    /** Which sensitive files a run of a fn with `flags` would touch (`sensitivity.ts`), asked before the mode gate. */
    flags: endpoint({ body: PreviewRequest, response: FlagsAnswer, ws: 'fg' }),
    /** What an agent's call of a fn with `dynamicClaims` operates on (`claims.ts`), asked before the call becomes a run. */
    claims: endpoint({ body: ClaimsRequest, response: ClaimsAnswer, ws: 'pcl' }),
    /**
     * Check a native fn's args before the policies and any approval (`FnDecl.check`): its implementation's `check(args,
     * ctx)`, whose read-only calls are children of the queued run. Problems settle the run as invalid input.
     */
    checkArgs: endpoint({ body: ArgsCheckRequest, response: ArgsCheckAnswer, ws: 'cka' }),
    // Moving a store (`stores.ts`). The copy runs in the system, which reaches its own file, an external database, and
    // the hub's file over the link.
    /**
     * Whether the store could move to `to`: the target is reachable, empty, and can hold the store's vectors (pgvector,
     * SQL Server 2025, each vector set within the engine's size). Problems in plain words; empty when it can.
     */
    storeProbe: endpoint({ body: z.object({ to: StoreOpen }), response: z.object({ problems: z.array(z.string()) }), ws: 'spb' }),
    /**
     * Close the store and copy it from `from` to `to`, reporting progress (`storeMoveProgress`). Answers once the copy
     * is whole and checked; on a failure the copy is thrown away, the store opens on `from` again, and it is refused.
     */
    storeMove: endpoint({
      body: z.object({ move: StoreMoveId, from: StoreOpen, to: StoreOpen }),
      response: z.object({ tables: z.number().int().min(0), rows: z.number().int().min(0), bytes: z.number().int().min(0) }),
      ws: 'smv',
    }),
    /**
     * End a move: `switched` keeps the old copy with the system as a backup (when it was with the system) and opens
     * the store on `to`; `aborted` throws the new copy away and opens it on `from` again.
     */
    storeMoveEnd: endpoint({
      body: z.object({ move: StoreMoveId, outcome: z.enum(['switched', 'aborted']), from: StoreOpen, to: StoreOpen }),
      response: z.object({ backups: z.array(z.object({ id: StoreBackupId, bytes: z.number().int().min(0) })) }),
      ws: 'sme',
    }),
    /** Delete a store's files with the system: one backup, or the store itself (the instance is removed, "delete it"). */
    storeDiscard: endpoint({ body: z.discriminatedUnion('what', [z.object({ what: z.literal('store') }), z.object({ what: z.literal('backup'), backup: StoreBackupId })]), ws: 'sdc' }),
  },
});
export type SystemLinkSpec = typeof systemLinkSpec;

/**
 * The code a system answers `export` with when it could not get its data ready in time (its `lifecycle.exporting`
 * failed or ran late). The hub refuses the export then, since a copy made meanwhile might not be whole.
 */
export const EXPORT_NOT_READY = 'EXPORT_NOT_READY';

/**
 * A link socket's frame fitter for the endpoints of `served`: a call frame whose body has top-level keys its endpoint
 * doesn't take comes back without them; any other frame (a raw body, an answer, another spec's endpoint) as it came.
 * ayepi refuses such a call (`key "…" does not belong to this endpoint`), so each side of the link passes what it
 * receives through this first and a field the other side added later can't break it (link protocol 2).
 */
export function dropUnknownKeys(served: AnySpec): (raw: string) => string {
  const keys = new Map<string, ReadonlySet<string>>();
  const shape = (schema: unknown): string[] => (schema instanceof z.ZodObject ? Object.keys(schema.shape) : []);
  for (const [name, def] of Object.entries(served.endpoints)) {
    const { body, params, query, files, ws } = def.cfg;
    if (body !== undefined && !(body instanceof z.ZodObject)) continue;
    keys.set(ws ?? name, new Set([...shape(body), ...shape(params), ...shape(query), ...Object.keys(files ?? {})]));
  }
  return (raw) => {
    let frame: unknown;
    try { frame = JSON.parse(raw); } catch { return raw; }
    if (typeof frame !== 'object' || frame === null || !('type' in frame) || typeof frame.type !== 'string' || 'method' in frame) return raw;
    const known = keys.get(frame.type);
    const data = 'data' in frame ? frame.data : undefined;
    if (known === undefined || typeof data !== 'object' || data === null || Array.isArray(data)) return raw;
    const entries = Object.entries(data);
    if (entries.every(([key]) => known.has(key))) return raw;
    return JSON.stringify({ ...frame, data: Object.fromEntries(entries.filter(([key]) => known.has(key))) });
  };
}
