/**
 * What implementations receive: the run context (`FnCtx`), typed by the fn it runs, and the services every run,
 * hook, mention, action and lifecycle event gets. These are interfaces; the serve runtime provides them.
 */
import type {
  ActorId, AllowedOperations, ImageEstimate, ConnectionUpdate, ContentRef, DeliveryId, Detail, InstanceName, ModelForward, ModelForwardResult, ErrorClass, FnError, InputProblem, Json, Link, ModelChoice, Operations, QualifiedName,
  ResourceHit, ResourceLink, ResourceStat, ResourceUri, RunId, RunInfo, RunStatus, RunUpdate, Section, SectionKey, SessionId, TimeInfo, Usd,
  Duration, RunConnection, ShareRule, TypeDefinitions, UserInfo, ApprovalPreview, DecideAnswer, DecideCandidate, FleetInstance, ProposalApprover, ProposedRun, FnSearchQuery, FnSearchPage, FnExamplesQuery, FnExamplesPage,
  ApprovedRun, AdminNotice, DataRecord, GrantedHubMcp, McpConnectAnswer, MintMcpTokenArgs, ListQuery, RecordId, ResultTable, InstanceConnect, ProposalAsk, StartedRun, Timestamp, NotificationTone, LimitHit, EmitResult, EventId,
} from '@fnloom/core';
import type { z } from 'zod';
import type { FnTypes, HandlerArgs, Handlers, HandlersInRun, HasRequiredHandlers, Outcome, ProgressReporter, Deps } from './fn.ts';
import type { GinType } from './gin.ts';
import type { AnyEventRef, EmitPayload, EventKey } from './event.ts';
import type { AnyFnRef, AnyKindRef, AnyPageRef, AttachmentRef, FnRef, KindRef, SettingRef } from './refs.ts';
import type { HarnessAi } from './server/llm.ts';
import type { StoreDb, SystemStore } from './store.ts';

// ─── Services ─────────────────────────────────────────────────────────────────

/** The modalities that go through the hub's `model` endpoint (chat has its own, `llm`). */
export type ForwardModality = ModelForward['modality'];
/** What a non-chat model call takes, by modality: core's `ModelForward`, without what the runtime fills in. */
export type ModelInput<M extends ForwardModality> = Omit<Extract<ModelForward, { modality: M }>, 'modality' | 'run'>;
/** What a non-chat model call gives back, by modality: core's `ModelForwardResult`, with its `ModelCall` id and cost. */
export type ModelOutput<M extends ForwardModality> = Omit<Extract<ModelForwardResult, { modality: M }>, 'modality'>;

/** How an image call reports while it runs. */
export interface ImageCallOptions {
  /** A partial picture, as it streams (`index` counts them from 0). */
  readonly onDraft?: (draft: ContentRef, index: number) => void;
}

/**
 * Model calls. They always go through the hub, which picks the model, enforces budgets and records every call, of
 * every modality, as a `ModelCall` attributed to the run.
 */
export interface Llm {
  text(input: { prompt: string; system?: string; model?: ModelChoice }): Promise<string>;
  /** An answer checked against a gin type. */
  object<T>(input: { prompt: string; output: GinType<T>; system?: string; model?: ModelChoice }): Promise<T>;
  stream(input: { prompt: string; system?: string; model?: ModelChoice }): AsyncIterable<string>;
  /** One vector per text, in order. */
  embed(texts: string[]): Promise<number[][]>;
  /**
   * Images made from a prompt, or with `image` an edit of a picture (with its `mask`, `references`, `fidelity`), stored
   * with the hub: pass the refs on, or read them with `ctx.resources`. `onDraft` gets each partial picture while the
   * model works, where the provider streams them (ask for them with `drafts`).
   */
  image(input: ModelInput<'image'>, options?: ImageCallOptions): Promise<ModelOutput<'image'>>;
  /** What an image call would cost, and on which model, before it runs (aeye's priced estimate; no model is called). */
  estimateImage(input: ModelInput<'image'>): Promise<ImageEstimate>;
  /** The words spoken in stored audio, with timed segments when the model gives them. */
  transcribe(input: ModelInput<'transcribe'>): Promise<ModelOutput<'transcribe'>>;
  /** Spoken audio of a text, stored with the hub. */
  speak(input: ModelInput<'speech'>): Promise<ModelOutput<'speech'>>;
}

/**
 * Which instance of its system this process is, and the folders it keeps things in. An installed system's folders
 * are outside its package, so upgrades and rollbacks keep them; `dataDir` is exported with the instance's data.
 */
export interface SystemPlace {
  /** This instance's name: `main`, or its name in a fleet (`laptop`). */
  readonly instance: InstanceName;
  /** The system's own data (files, a SQLite database): what it stores there and how is its own business. */
  readonly dataDir: string;
  /** What can be made again (client builds, indexes): never exported, and may be cleared. */
  readonly cacheDir: string;
}

/** File operations, limited to what the system allows. */
export interface Files {
  read(path: string): Promise<Uint8Array>;
  readText(path: string): Promise<string>;
  write(path: string, data: Uint8Array | string): Promise<void>;
  list(path: string): Promise<ResourceStat[]>;
  remove(path: string): Promise<void>;
  /** Upload to the hub so it can be attached or passed by ref. */
  share(path: string): Promise<ContentRef>;
  /**
   * Upload bytes the run has in memory (a fetched page, a rendered picture) to the hub, with their MIME type, for a
   * ref to attach or pass on: `share` without a file on disk. In chunks the hub allows; stops with the run.
   */
  upload(bytes: Uint8Array, mime: string): Promise<ContentRef>;
  /** The bytes of content the hub holds, by its ref, with their hash checked. Stops with the run. */
  download(ref: ContentRef): Promise<Uint8Array>;
}

/** Reading resources. The hub routes each URI to the system that serves it. */
export interface Resources {
  stat(uri: ResourceUri): Promise<ResourceStat | undefined>;
  text(uri: ResourceUri, sections?: SectionKey[]): Promise<string>;
  /** A resource's raw bytes (an image, a PDF, a zip), unconverted; a text-only resource gives its text as UTF-8. */
  bytes(uri: ResourceUri): Promise<Uint8Array>;
  links(uri: ResourceUri): Promise<ResourceLink[]>;
  sections(uri: ResourceUri): Promise<Section[]>;
  /**
   * Search resources by words and meaning. Only in a mention provider's `search`: the hub ties it to the person's `@`
   * search and searches as them. Elsewhere it refuses (`LinkGap`); a fn declares `hub.fns.search_resources` as a dep.
   */
  search(query: string, options?: { roots?: ResourceUri[]; limit?: number }): Promise<ResourceHit[]>;
}

/** A record of a stored type, its value decoded to the type. */
export type StoredRecord<T> = Omit<DataRecord, 'value'> & { readonly value: T };

/** A stored type as `ctx.data` takes it: the type's ref (`contract.types.Note`, or another system's). */
export type StoredType<T> = GinType<T> & { readonly name: QualifiedName };

/** Which records `ctx.data.find` and `ctx.data.table` give: filters and sorts on the type's top-level fields, and search. */
export interface RecordFind {
  /** Filters (all must hold), sort keys and a page, on the type's top-level fields; the hub refuses an unknown field. */
  readonly query?: ListQuery;
  /** Ranks by text over the type's `records.search.text` fields, and by meaning when the type is embedded. */
  readonly search?: string;
}

/**
 * The data system: records of stored types (`type({ records })`), kept, checked, versioned and searched by the hub.
 * In a run it acts as the run's person (a `person` type gives only their records); outside a run, as the system.
 * Every read is a query with a page: never load a whole set to filter it in code. Needs the `data` hub grant.
 *
 * ```ts
 * const saved = await ctx.data.save(contract.types.Note, { title: 'Milk', body: 'Buy oat milk.' });
 * const { items } = await ctx.data.find(contract.types.Note, { search: 'launch plan', query: { limit: 5 } });
 * ```
 */
export interface Data {
  /** One page of records, best match first when searching, else by the query's sort (newest change first). */
  find<T>(type: StoredType<T>, find?: RecordFind): Promise<{ readonly items: StoredRecord<T>[]; readonly cursor?: string }>;
  /** One record by id; `undefined` when it is gone or not the asker's to see. */
  get<T>(type: StoredType<T>, id: RecordId): Promise<StoredRecord<T> | undefined>;
  /** The same records as a `ResultTable` (one column per field, then `id`), offset-paged: what widgets draw. */
  table<T>(type: StoredType<T>, find?: Omit<RecordFind, 'query'> & { readonly query?: Omit<ListQuery, 'cursor' | 'limit'>; readonly offset?: number; readonly limit?: number }): Promise<ResultTable>;
  /**
   * Add a record (no `id`) or replace one. `expect` fails the save when the record moved past that version (someone
   * else changed it meanwhile). A `value` type has one record: leave `id` out. `owner`: outside a run, the person a new
   * record of one of this system's own person-owned types belongs to (a timer's record of something that never became
   * a run); the hub refuses it in a run or for another system's type.
   */
  save<T>(type: StoredType<T>, value: T, options?: { readonly id?: RecordId; readonly expect?: number; readonly owner?: ActorId }): Promise<StoredRecord<T>>;
  /** Remove a record (its versions stay); false when there was none. */
  remove(type: StoredType<unknown>, id: RecordId): Promise<boolean>;
  /**
   * Several records of one type by id, in one call: a map from id to record, without the ones that are gone or not
   * the asker's to see. Reading a page of ids this way is one hub call instead of one per id.
   */
  getMany<T>(type: StoredType<T>, ids: readonly RecordId[]): Promise<ReadonlyMap<RecordId, StoredRecord<T>>>;
  /**
   * Several saves of one type, in one call, each as `save` takes it. Each save is its own: one refused (its `expect`
   * moved on, a value the type refuses) gives `{ ok: false, refused }` with the code and words `save` would have thrown
   * with, and the others are still done. The outcomes come in the order of `items`.
   */
  saveMany<T>(type: StoredType<T>, items: readonly RecordSaveItem<T>[]): Promise<RecordSaveOutcome<T>[]>;
  /** Remove several records of one type, in one call; gives the ids that were there. */
  removeMany(type: StoredType<unknown>, ids: readonly RecordId[]): Promise<RecordId[]>;
}

/** One save of `ctx.data.saveMany`: the value, and the options `save` takes. */
export interface RecordSaveItem<T> {
  readonly value: T;
  readonly id?: RecordId;
  readonly expect?: number;
  readonly owner?: ActorId;
}

/** How one save of `ctx.data.saveMany` went: the saved record, or why the hub refused it (`code` as `save` throws it, e.g. `RECORD_MOVED_ON`). */
export type RecordSaveOutcome<T> =
  | { readonly ok: true; readonly record: StoredRecord<T> }
  | { readonly ok: false; readonly refused: { readonly code: string; readonly message: string; readonly status?: number | undefined } };

/** Named types any system declared, from the hub. */
export interface Types {
  /**
   * The definitions of these named types and of every named type they reference, dependencies first, with the names
   * the hub doesn't know. Parse them with gin to read or check values of another system's types.
   */
  definitions(names: readonly QualifiedName[]): Promise<TypeDefinitions>;
}

/** Structured logging: a stable dotted key, then fields. */
export interface Log {
  debug(key: string, fields?: Record<string, Json>): void;
  info(key: string, fields?: Record<string, Json>): void;
  warn(key: string, fields?: Record<string, Json>): void;
  error(key: string, fields?: Record<string, Json>, error?: unknown): void;
}

/**
 * aeye through the hub, in any context: `await ctx.ai()` is an `@aeye/ai` instance whose provider is the hub, with the
 * hub's models (and a `role/<role>` model per role) listed, so aeye's selection, tools, structured output, prompts,
 * agents, images, speech and embeddings work as usual. Name a model the aeye way (`metadata: { model: 'role/chat' }`)
 * or let aeye pick. The hub decides access and budgets: in a run the run pays; elsewhere (hooks, lifecycle, timers) the
 * system's own budget does, and every call is a `ModelCall` attributed to the system.
 */
export interface AiSource {
  ai(): Promise<HarnessAi>;
}

/** Telling the hub's admins something that needs a person, e.g. a hosted system disabled after too many crashes. */
export interface AdminNotices {
  /** Each admin gets an inbox item (title and plain-words body) that links to this system's page. */
  notifyAdmins(notice: AdminNotice): Promise<void>;
}

/**
 * The hub MCPs an admin lets this system give its sessions (the MCP's grantees name the system): `hubMcps` lists the
 * enabled ones for a config page (each with its address, the person its calls run as and what it exposes), and
 * `connectHubMcp` gives a short-lived session token with the MCP's address, for a session the system starts, and again
 * before it expires while the session runs. Pass the session's person in `person`: the hub refuses a session of anyone
 * but the MCP's own person, since every call runs as them. The token's `label` shows on the runs its calls make.
 */
export interface HubMcpGrants {
  hubMcps(): Promise<GrantedHubMcp[]>;
  connectHubMcp(input: MintMcpTokenArgs): Promise<McpConnectAnswer>;
}

/**
 * Changing what a finished run of this system produced: a run's card lets a person make a choice (pick an option, mark a step done), the card sends an action or
 * runs a fn, and that replaces the earlier run's saved result, so the card, the chat and anyone reading the run see the
 * result as it is now. Only the system's own runs, only finished ones, and the value must fit the fn's result type.
 */
export interface ResultUpdates {
  /**
   * Replace the saved result of a finished (`done`) run of one of this system's fns: `fn` is that run's fn (its result
   * type checks the value, here and in the hub). Every chat showing the run redraws it. Resolves with how many times
   * the result has been changed since the run finished; rejects for a run that isn't this system's or isn't done.
   */
  updateResult<R>(fn: FnRef<QualifiedName, unknown, R, Handlers>, run: RunId, result: R): Promise<number>;
}

/**
 * Saying how people connect to this instance of an instance-scoped system (`connect.scope: 'instance'`: an MCP server,
 * an API service). The hub shows a card per instance on the Connections page, and a fn that runs on the instance is
 * unavailable to a person without a connection when `flow` is set. Say it at start and whenever the config changes;
 * the latest is sent again on every reconnect.
 */
export interface InstanceConnects {
  instanceConnect(connect: z.input<typeof InstanceConnect>): Promise<void>;
}

// ─── Runs of a system's own kinds, and notices to people ───────────────────────

/**
 * What a ctx knows of its own contract: the refs of its kinds and of its pages, and its store's tables. `SystemImpl<Defs>`
 * types every ctx it hands out with its own (`OwnOf`), so another system's kind, fn or page doesn't fit where only its
 * own do, and `ctx.store` is typed by the system's table interface (`implement<Db>`), or absent without a store.
 */
export interface Own<K extends AnyKindRef = AnyKindRef, P extends AnyPageRef = AnyPageRef, S = SystemStore<StoreDb> | undefined, E extends AnyEventRef = AnyEventRef> {
  readonly kinds: K;
  readonly pages: P;
  /** The refs of its declared events: what `ctx.emit` and `ctx.events.on` take (by ref or local name). */
  readonly events: E;
  /**
   * What `ctx.store` is (a type only): the store over the system's own tables (`SystemStore<Db>`) for a contract that
   * declares one; for one that doesn't, the plain context's (it is `undefined` at run time).
   */
  readonly store: S;
}

/** What any context's own refs and store may be: the bound every `O` takes, so one with a typed store fits too. */
export type AnyOwn = Own<AnyKindRef, AnyPageRef, unknown>;

/** The payload type of a kind ref. */
export type PayloadOf<K> = K extends KindRef<QualifiedName, infer P> ? P : never;

/** The brand only `kindFns` puts on a fn it lists, so a `KindFn` can't be built by hand. */
export const KIND_FN: unique symbol = Symbol('harness.kindFn');

/** A fn of one of this system's kinds, as the hub lists it. Only `kindFns` makes one (branded), so it can't be built by hand. */
export interface KindFn<K extends AnyKindRef> {
  readonly [KIND_FN]: K['name'];
  readonly fn: QualifiedName;
  readonly kind: K['name'];
  /** The person who owns it: whom its runs are started as, and whom `runs.notify` reaches. */
  readonly owner: ActorId;
  /** What people call it ("Weekly sales summary"). */
  readonly title: string;
  /** Its version, from 1, counting every save. */
  readonly version: number;
  /** Parsed by the kind's payload type. */
  readonly payload: PayloadOf<K>;
  /** Removed since `changedSince` (its last payload is given). */
  readonly removed: boolean;
  readonly updatedAt: Timestamp;
}

/** How `runs.start` starts a run. */
export interface StartAsOwner {
  /** Checked by the hub against the args the kind's `describe` gives the fn. */
  readonly args: Json;
  /** Required: the same key is the same run, so a retried or doubled start never runs twice. */
  readonly key: string;
  /** Default `background`, so people's chats go first. */
  readonly priority?: 'background' | 'interactive';
  /** Lowers the turn's per-turn budget. */
  readonly maxSpend?: Usd;
  /**
   * The IANA time zone the run happens in, such as a schedule's own: its `ctx.run.time` and `ctx.run.user.timeZone`.
   * The owner's zone when left out.
   */
  readonly timeZone?: string;
  /**
   * The event the run reacts to (a hook's firing): the hub stamps the run's turn with it, so every event the run or a
   * run below it causes carries the chain's depth and this fn as its hook.
   */
  readonly cause?: EventId;
}

/** Where a notice leads: a run of the person's, or one of this system's own pages (a ref, with more path and a query). */
export type NoticeLink<O extends AnyOwn = Own> =
  | { readonly run: RunId }
  | { readonly page: O['pages']; readonly path?: readonly string[]; readonly query?: Readonly<Record<string, string>> };

/** A notice to one person: the owner of a kind fn (`runs.notify`) or the person a run is for (`ctx.notify`). */
export interface Notice<O extends AnyOwn = Own> {
  readonly title: string;
  /** At most `NOTIFICATION_BODY` (160) characters; longer is clamped on a word boundary. */
  readonly body: string;
  /** How it went, for the inbox icon; default `info`. */
  readonly tone?: NotificationTone;
  /** Where it leads. Absent: from a run, that run; from `runs.notify`, the system's main page. */
  readonly link?: NoticeLink<O>;
  /** A second link, shown as a button in the inbox and as a push action. */
  readonly also?: { readonly label: string; readonly link: NoticeLink<O> };
  /** A later notice with the same key replaces this one while it is unread (and is its push tag). */
  readonly key?: string;
}

/**
 * Runs of this system's own kinds' fns, started by the system itself as each fn's owner, and notices to those owners.
 * Needs the `runs` grant (the review flags it: "Starts runs on its own, as the owners of its fns, and notifies them").
 *
 * ```ts
 * const { items } = await ctx.runs.kindFns(contract.kinds.schedule);
 * const started = await ctx.runs.start(items[0], { args: { at }, key: `schedule:${items[0].fn}@${at}` });
 * await ctx.runs.notify(items[0], { title: 'Weekly summary ran', body: '12 rows', link: { run: started.run } });
 * ```
 */
export interface KindRuns<O extends AnyOwn = Own> {
  /** The fns of one of this system's kinds, with owner, title, version and parsed payload, a page at a time. */
  kindFns<K extends O['kinds']>(kind: K, query?: { readonly changedSince?: Timestamp; readonly cursor?: string }): Promise<{ readonly items: Array<KindFn<K>>; readonly cursor?: string }>;
  /**
   * Start a run of the fn, as its owner, outside any run and any chat (a sessionless turn). Refused (with the reason)
   * unless the owner can still use the hub, the system is live and the owner may run it. The same `key` is the same run.
   */
  start(fn: KindFn<O['kinds']>, options: StartAsOwner): Promise<StartedRun>;
  /** Notify the fn's owner (inbox and push), never anyone else. */
  notify(fn: KindFn<O['kinds']>, notice: Notice<O>): Promise<void>;
}

/** `ctx.runs`: in a system's context (hooks, events, lifecycle, timers), never in a run's. */
export interface OwnerRuns<O extends AnyOwn = Own> {
  /** Runs of this system's own kinds' fns, as their owners, and notices to those owners. Needs the `runs` grant. */
  readonly runs: KindRuns<O>;
}

/** `ctx.notify`: in a run's context only. */
export interface RunNotices<O extends AnyOwn = Own> {
  /** Notify the person this run is for (inbox and push), never anyone else. The run's settled event says it did (`notified`). */
  notify(notice: Notice<O>): Promise<void>;
}

/** Why `notifyPeople` didn't tell someone (`PeopleNoticeSkip`). */
export type PeopleNoticeSkip = 'not-a-person' | 'cannot-see' | 'not-within' | 'off' | 'rate' | 'unknown';

/** A notice to people this system names (`ctx.notifyPeople`). */
export interface PeopleNotice<O extends AnyOwn = Own> {
  /** People or groups (each group stands for its members), at most `NOTIFY_PEOPLE_MAX` (50). */
  readonly to: readonly ActorId[];
  /** As `ctx.notify`'s; a run link must be a run of every person told. Absent link: the system's main page. */
  readonly notice: Notice<O>;
  /** One of this system's own types (`board/task`): only people who may see its records are told. */
  readonly audience: QualifiedName;
  /**
   * People and groups (groups standing for their members, at most 200) the people told must be among, such as a
   * board's members: anyone else is skipped (`not-within`). Absent: no such limit.
   */
  readonly within?: readonly ActorId[];
}

/** Whom `notifyPeople` told, each person once, and whom it skipped, with why. */
export interface PeopleNoticed {
  readonly sent: ActorId[];
  readonly skipped: Array<{ readonly actor: ActorId; readonly why: PeopleNoticeSkip }>;
}

/**
 * Notices to people this system names, beyond the run's person and its fns' owners (a task's assignee, a group, a
 * board's members). Needs the `notify` grant (the review says "Notifies other people who can see its records"). Each
 * person's own notification choice and the hub's daily limit apply: someone who turned them off, or had enough today,
 * is skipped; Inbox only or quiet hours keep it off their devices.
 *
 * ```ts
 * const { sent, skipped } = await ctx.notifyPeople({ to: [task.assignee], audience: 'tasks/task', notice: { title: 'Assigned to you', body: task.title } });
 * ```
 */
export interface PeopleNotices<O extends AnyOwn = Own> {
  notifyPeople(input: PeopleNotice<O>): Promise<PeopleNoticed>;
}

/** The hub's capabilities (base, no grant): `people.manage`, `audit.systems` and the rest it has turned on. */
export interface HubCapabilityNames {
  hubCapabilities(): Promise<string[]>;
}

/** An entry for the hub's audit log (`ctx.audit`). */
export interface AuditEntry {
  /** What happened: lower case words joined by dots (`task.state`, `board.member-added`). */
  readonly action: string;
  /** What it happened to: its type and id. */
  readonly target: { readonly type: string; readonly id: string };
  /** Whom the system acted for, when not the run's person (or, outside a run, anyone). */
  readonly actor?: ActorId;
  /** A little more (at most `AUDIT_DETAIL_MAX`, 4000, characters of JSON). */
  readonly detail?: Json;
}

/**
 * The hub's audit log. Needs the `audit` grant. Kept (`recorded: true`) on a hub with the `audit.systems` capability
 * (its audit log keeps systems' entries; `audit.export` alone is an audit log that doesn't); elsewhere answered
 * `recorded: false`, so a system can call it whatever hub it runs on.
 */
export interface AuditTrail {
  audit(entry: AuditEntry): Promise<{ readonly recorded: boolean }>;
}

/** How an emit goes (`ctx.emit`). */
export interface EmitOptions {
  /** The event this one follows from, when the system knows it (an `on` handler reacting to one). */
  readonly cause?: EventId;
  /** The key reactions keep in order (default: the event's subject). */
  readonly subjectKey?: string;
  /** A second emit of the event with this key within a day is dropped (a sync loop that may see an item again). */
  readonly dedupe?: string;
}

/** What became of an emit: stored with its id, or not (off, a hub without events, its events grant not live yet, dropped, and why). */
export interface EmitOutcome {
  readonly stored: boolean;
  readonly id?: EventId;
  readonly why?: EmitResult['why'] | 'no-events' | 'not-granted';
}

/**
 * Which of the system's declared events are on now, so it can skip building a costly payload for one that is off.
 * Typed as `ctx.emit` is: only the contract's own events, by ref or local name.
 */
export interface EventSwitches<E extends AnyEventRef = AnyEventRef> {
  /** Whether the event is declared, the hub keeps events, and the admin has it on. */
  on(event: E | EventKey<E>): boolean;
}

/**
 * Emitting the system's declared events (the contract's `events`, the `events` grant). The payload is checked against
 * the event's type here, then by the hub, which stamps the run, its person and chat (inside a run), keeps the event in
 * its log and hands it to whoever may listen. An event that is off, or a hub without events, is a quiet no-op
 * (`stored: false`); a payload that doesn't fit, or an undeclared event, throws.
 *
 * Typed by the contract (`E`, its events' refs): `emit` takes only the system's own events, by ref
 * (`contract.events['task.state_changed']`) or local name (`'task.state_changed'`), and the payload is exactly that
 * event's type: every required field, no others, enums as their values. Another system's event, an undeclared name or
 * a payload that doesn't fit is a compile error; the checks at run time stay for JavaScript callers. A context typed
 * without a contract (`SystemCtx` as is) takes any event's ref, its payload typed by it, and no names.
 *
 * ```ts
 * if (ctx.events.on(tasks.events['task.state_changed'])) {
 *   await ctx.emit(tasks.events['task.state_changed'], { task: task.id, name: task.name, from, to });
 * }
 * ```
 */
export interface EventEmits<E extends AnyEventRef = AnyEventRef> {
  emit<R extends E | EventKey<E>>(event: R, payload: NoInfer<EmitPayload<E, R>>, options?: EmitOptions): Promise<EmitOutcome>;
  readonly events: EventSwitches<E>;
}

/** What every run, undo and action gets from the hub. */
export interface Services extends SystemPlace, AiSource, AdminNotices, ResultUpdates {
  /** LLM calls through the hub, counted against the run's budget. */
  readonly llm: Llm;
  readonly files: Files;
  /**
   * Plain fetch (`serve`'s `fetch` option, else the global one). It checks no address: a process the hub or fs hosts
   * is held to its `grants.network` hosts by its supervisor's proxy, and a system that fetches a URL someone else
   * named (a page, an API service's base URL) checks every hop itself with `addressVerdict` and `followRedirects`.
   */
  readonly fetch: typeof fetch;
  /** Resources from any system the actor may see. */
  readonly resources: Resources;
  /** Named types from any system, with what they reference. */
  readonly types: Types;
  /** Records of stored types, as the run's person. */
  readonly data: Data;
  /** Attach something to the assistant message this run belongs to. The data is checked. */
  attach<A>(attachment: AttachmentRef<QualifiedName, A>, data: A, title: string): void;
  /**
   * Attach a link to a resource, URL, file or run. A file (`{ file: await ctx.files.share(path), title: 'report.pdf' }`)
   * is sent to the person: the chat shows it as a download, kept as a hub resource of theirs, and the model reads only
   * its name, type, size and uri, never its contents. Return those details as the fn's result, not the file.
   */
  link(link: Link): void;
  /** The effective value of an actor setting for the run's user (merged with their groups). */
  setting<V>(setting: SettingRef<QualifiedName, V>): Promise<V | undefined>;
  /** Entries of the hub's vault, as the run's person may use them (`VaultReader`). */
  readonly vault: VaultReader;
  readonly log: Log;
}

/**
 * `ctx.vault`: entries of the hub's vault, read for the run's person: their own
 * value, else a group's, else the shared one. The hub refuses (and records) a name the system's `grants.vault` doesn't
 * name (`*`: what the run's fn declares in its `needs`, or what is about to be sent to a `host`), an entry the person may
 * not use, and a secret for a host not on its hosts. Never log or return what you read: the hub masks it back into its
 * placeholder if you do, and the run carries a warning.
 */
export interface VaultReader {
  /** One entry's value (any gin shape); undefined for an optional need with no value. Throws when refused. */
  get(name: string, options?: { readonly host?: string }): Promise<Json | undefined>;
  /** Several at once: the values by name, and why any optional one has none. */
  read(names: readonly string[], options?: { readonly host?: string }): Promise<{ readonly values: Readonly<Record<string, Json>>; readonly missing: Readonly<Record<string, string>> }>;
  /**
   * A value with every placeholder (`⟦vault:<name>⟧`) in its strings replaced by that entry's text, for sending to `host`
   * (each secret's hosts must cover it), and the plain values it used (to mask them in what comes back).
   */
  reveal<T extends Json>(value: T, options?: { readonly host?: string }): Promise<{ readonly value: T; readonly secrets: readonly string[] }>;
}

// ─── Runs that wait for a person, and the decision model ────────────────────────

/** What a proposed run waits on. */
export interface ProposeOptions {
  /** What the run would do, as whoever approves it sees it: the SQL, the rows it touches, a type diff. */
  readonly preview: ApprovalPreview;
  /**
   * Who answers: the person of the run proposing it (the default inside a run, and outside one when `for` names
   * them), or an admin (the default outside a run otherwise, such as a schema change found at start).
   */
  readonly approver?: ProposalApprover;
  /** Makes a retried proposal the same run. Default: a hash of the fn, its args and the proposing run. */
  readonly key?: string;
  /**
   * Outside a run, the person the proposal waits for (the owner of a Claude session this system keeps a record of).
   * The hub accepts it only when that person owns a record of one of this system's stored types naming `key`, or a
   * run of it, so pass `key` too (`proposalKeyFor`); without one, `propose` throws.
   */
  readonly for?: ActorId;
  /** The harness chat whose thread shows the card too (it is always in the approver's inbox). */
  readonly chat?: SessionId;
  /**
   * A form the approver fills before approving (a question, an MCP elicitation): its value, checked against
   * `ask.type`, is set as `args[ask.into]` of the run that then goes ahead.
   */
  readonly ask?: ProposalAsk;
}

/**
 * Adding a run that waits for approval. The run is of one of this system's own fns; the hub makes it, shows the
 * preview to its approver, and runs it like any queued run once approved. A decline settles it `cancelled` with the
 * reason. Inside a run the new run is that run's child, in its turn and session.
 */
export interface Proposals {
  /** Propose a run of a fn of this system's contract, with typed args. */
  propose<A>(fn: FnRef<QualifiedName, A, unknown, Handlers>, args: NoInfer<A>, options: ProposeOptions): Promise<ProposedRun>;
  /** Propose a run of a fn this system added at runtime, by local name, with its args as JSON. */
  propose(fn: string, args: Json, options: ProposeOptions): Promise<ProposedRun>;
}

/** What `decide` takes besides the question and candidates. */
export interface DecideOptions {
  /** The most it may pick (default 1: the one to reuse, or none). */
  readonly max?: number;
}

/**
 * Asking the admin's decision model to choose: reuse one of the candidates (a saved query, a saved form) or make
 * something new. The answer is `off` when no decision model is set and `failed` when its call failed; go by the
 * candidates' own scores then. The call is a model call of this run.
 */
export interface Decisions {
  decide(question: string, candidates: readonly DecideCandidate[], options?: DecideOptions): Promise<DecideAnswer>;
}

/**
 * What a `preview` gets: the system context, the run waiting for approval and whom it is for. A preview must not
 * change anything: it reads what the run would touch and says so.
 */
export interface PreviewCtx<Cfg = unknown, O extends AnyOwn = Own> extends SystemCtx<Cfg, O> {
  readonly run: RunId;
  readonly user: UserInfo;
  /**
   * A per-person fn's connection the run will act as (as `FnCtx.connection`), so the preview can read what the run
   * would touch at the service (the guests a calendar change would tell); undefined for other fns.
   */
  readonly connection?: RunConnection | undefined;
  /**
   * The run is the chat's own (a live chat turn's call), not a scheduled or background run, a nested agent's or an MCP
   * call (`RunInfo.inChat`). False when the hub doesn't say (an older hub).
   */
  readonly inChat?: boolean | undefined;
}

/**
 * What a fn's args check gets (`fn({ check })`, `check(args, ctx)`): the run waiting to be decided and whom it is for,
 * the system's config, named types, its log, and callers for only the deps its check declares (`calls`), each a read.
 * Nothing here changes anything, spends or asks anyone: a check reads what the args name and says what is wrong.
 * `signal` aborts at `deadline`, when the hub stops waiting and lets the call go on unchecked.
 *
 * ```ts
 * check: async (args, ctx) => {
 *   const target = await ctx.fns.getFn({ fn: args.fn });
 *   return target.available ? [] : [{ path: 'fn', message: `${args.fn} can't run now: pick another fn.` }];
 * },
 * ```
 */
export interface CheckCtx<D extends Deps = Deps, Cfg = unknown> {
  readonly system: string;
  readonly config: Cfg;
  /** The queued run whose args are checked; the check's calls are its children. */
  readonly run: RunId;
  /** The person the run is for: the deps answer as them. */
  readonly user: UserInfo;
  /** The deps the check declares, called as the run (each a `read` fn; any other call is refused). */
  readonly fns: Callers<D>;
  readonly types: Types;
  readonly log: Log;
  /** When the hub stops waiting for the answer. */
  readonly deadline: Timestamp;
  readonly signal: AbortSignal;
}

/** What a fn's args check found: problems by path, `[]` when the args are fine. */
export type CheckProblems = readonly InputProblem[];

/**
 * What a fn's `claims(args, ctx)` gets: the system context, the person whose turn made the call, the agent run that
 * made it and its chat. The call isn't a run yet, so it has no run of its own.
 */
export interface ClaimsCtx<Cfg = unknown, O extends AnyOwn = Own> extends SystemCtx<Cfg, O> {
  readonly user: UserInfo;
  /** The agent run that made the call. */
  readonly caller: RunId;
  readonly session: SessionId | undefined;
}

/** What hooks, mentions, actions, dynamic context, events and lifecycle events get. */
/**
 * This system's fleet: every paired instance, whether it is online, its config (secret fields as `SECRET_KEPT`) and
 * the types it owns, so one instance can pick which of them a request is for and forward the call with `on`.
 */
export interface Fleets {
  fleet(): Promise<FleetInstance[]>;
}

/**
 * Searching what the hub keeps, in the hub's database: fns and context by words, meaning or both, with filters by kind,
 * system, instance, sharing, types and mode (`searchFns`), and a page of one fn's examples (`fnExamples`). In a run
 * the hub answers as the run's person sees them; outside one, as the system itself.
 */
export interface FnSearch {
  searchFns(query: FnSearchQuery): Promise<FnSearchPage>;
  fnExamples(query: FnExamplesQuery): Promise<FnExamplesPage>;
}

export interface SystemCtx<Cfg = unknown, O extends AnyOwn = Own> extends SystemPlace, Proposals, Fleets, FnSearch, AiSource, AdminNotices, HubMcpGrants, ResultUpdates, InstanceConnects, OwnerRuns<O>, PeopleNotices<O>, HubCapabilityNames, AuditTrail, EventEmits<O['events']> {
  readonly system: string;
  /** The system's current config. */
  readonly config: Cfg;
  readonly llm: Llm;
  readonly resources: Resources;
  readonly types: Types;
  /** Records of stored types, as the system itself (no run, so no person: `person` types are refused). */
  readonly data: Data;
  /**
   * The system's own store (`store()` in its contract): Kysely over its tables plus `vectors(name)`, open and migrated
   * before anything runs. `undefined` for a system that declares none. Typed by the tables given to `implement<Db>`.
   */
  readonly store: O['store'];
  readonly log: Log;
  readonly signal: AbortSignal;
}

// ─── Session state ────────────────────────────────────────────────────────────

/**
 * A system's scratch pad for one session. Each fn, action and renderer sees only the fields it declared, matched by
 * name and type. Changes are recorded on the run, so undoing a turn puts state back, and they reach renderers live.
 */
export interface SessionState<S extends object> {
  /** The current values. A field nothing has set yet is absent. */
  get(): Promise<Readonly<Partial<S>>>;
  set(patch: Partial<S>): Promise<void>;
  /** Read, change and write in one step, so concurrent runs don't overwrite each other. */
  update(change: (current: Readonly<Partial<S>>) => Partial<S>): Promise<void>;
  /** Remove fields. */
  clear(...fields: Array<keyof S & string>): Promise<void>;
}

// ─── Calling fns ──────────────────────────────────────────────────────────────

/** How a call ended, without throwing. */
export type Settled<R> =
  | { status: 'done'; result: R }
  | { status: 'failed'; error: FnError }
  | { status: 'cancelled' };

/** Options for calling a dep. */
export interface CallOptions<H extends Handlers> {
  /** Names the call within this run. A resumed run gets a finished call's result back by key. Default: the dep name and a counter. */
  key?: string;
  /** Give the child less than what's left. */
  budget?: { cost?: Usd; time?: Duration };
  /** Don't wait: the call continues even if this run finishes. */
  background?: boolean;
  handlers?: HandlerArgs<H>;
  /** Which instance of a fleet runs the call (`laptop`); absent, the hub picks by the args' resource URIs, the session's pin or the system's default. */
  on?: InstanceName;
}

/** Calls a dep. When the dep has required handlers, the options (with those handlers) are required too. */
export type Caller<A, R, H extends Handlers> =
  HasRequiredHandlers<H> extends false
    ? (args: A, options?: CallOptions<H>) => FnCall<R>
    : (args: A, options: CallOptions<H> & { handlers: HandlerArgs<H> }) => FnCall<R>;

/** Callers for a fn's deps, by local name. */
export type Callers<D extends Deps> = {
  readonly [K in keyof D]: D[K] extends FnRef<QualifiedName, infer A, infer R, infer H> ? Caller<A, R, H> : never;
};

/**
 * A call in flight. Await it for the result; it rejects with `CallFailed` on failure or cancel. When this run is
 * paused while waiting, it rejects with `Suspended`: let that propagate.
 */
export interface FnCall<R> extends PromiseLike<R> {
  readonly key: string;
  /** Resolves when the hub has created the child run. */
  readonly run: Promise<RunId>;
  /** Like awaiting the call, but never throws. */
  readonly settled: Promise<Settled<R>>;
  cancel(): Promise<void>;
  pause(): Promise<void>;
  /** Live status and progress of the child. */
  watch(listener: (update: RunUpdate) => void): () => void;
}

/** Thrown into code waiting on a call when its run is being paused. Don't catch it. */
export class Suspended extends Error {
  override readonly name = 'Suspended';
  readonly run: RunId;
  constructor(run: RunId) {
    super(`Run ${run} is pausing.`);
    this.run = run;
  }
}

/** Thrown when a called fn fails or is cancelled. `run` is the child run, when the hub reported it. */
export class CallFailed extends Error {
  override readonly name = 'CallFailed';
  readonly run: RunId | undefined;
  readonly error: FnError | { class: 'cancelled' };
  constructor(run: RunId | undefined, error: FnError | { class: 'cancelled' }) {
    super(error.class === 'cancelled' ? `Run ${run ?? '(not started)'} was cancelled.` : error.message);
    this.run = run;
    this.error = error;
  }
}

/** Thrown when a handler the run called (`ctx.handlers.confirm(...)`) gave no answer: refused, failed or timed out. */
export class HandlerFailed extends Error {
  override readonly name = 'HandlerFailed';
  readonly handler: string;
  readonly error: FnError;
  constructor(handler: string, error: FnError) {
    super(`Handler ${handler}: ${error.message}`);
    this.handler = handler;
    this.error = error;
  }
}

// ─── Running a fn ─────────────────────────────────────────────────────────────

/** What is left of the budgets that apply to this turn, for information. The hub enforces LLM spend itself. */
export interface BudgetInfo {
  /** The least that is left across every budget that applies. */
  remaining(): { cost: Usd; time: Duration };
  /** Which budget is the tightest right now (`session`, `user`, `group: Design team`). */
  limitedBy(): string;
  /** Report a cost the hub can't see (a paid API call), so budgets stay exact. */
  spend(cost: Usd, what: string): void;
}

/** What a resuming run receives. */
export interface Resume<S> {
  readonly state: S;
  /** Results of calls that finished, by call key, so they aren't made again. */
  readonly calls: Readonly<Record<string, Settled<Json>>>;
  readonly reason: 'resumed' | 'restart';
}

/**
 * What a fn's validation hooks get (`fn({ validate })`): the system's context, the run being checked (who it is for,
 * its session and time), and for an output check which attempt this is (1 for the first result).
 */
export interface ValidateCtx<Cfg = unknown, O extends AnyOwn = Own> extends SystemCtx<Cfg, O> {
  readonly run: RunInfo;
  /** The attempt whose result is checked; 1 for an input check. */
  readonly attempt: number;
}

/**
 * What a run gets besides its args. Typed by its fn: only its deps can be called, only its handlers exist, only its
 * progress steps can be reported, and the outcome helpers take its result, undo and resume types.
 */
export interface FnCtx<T extends FnTypes, Cfg = unknown, O extends AnyOwn = Own> extends Services, Proposals, Decisions, Fleets, FnSearch, RunNotices<O>, PeopleNotices<O>, HubCapabilityNames, AuditTrail, EventEmits<O['events']> {
  /** The system's config, as it was when this run started. */
  readonly config: Cfg;
  /** Which run this is, whom it acts for, and where it sits in the tree. */
  readonly run: RunInfo;
  /** The system's own store, as in `SystemCtx.store`. */
  readonly store: O['store'];
  readonly budget: BudgetInfo;
  /** Aborts on cancel or timeout. */
  readonly signal: AbortSignal;
  readonly fns: Callers<T['deps']>;
  readonly handlers: HandlersInRun<T['handlers']>;
  readonly progress: ProgressReporter<T['progress']>;
  readonly state: SessionState<T['state']>;
  /** Wait for the run's renderer to submit its form. Only fns that declare a `form` type have it. */
  readonly form: [T['form']] extends [never] ? undefined : () => Promise<T['form']>;
  /**
   * The person's connection this run acts as (a per-person system's fn, `connect` in the contract): its credentials
   * and settings, which the hub picked (the caller's own, else one shared with them). `undefined` otherwise. A person
   * may connect several accounts: the hub picks the one the call's `connectAccount` arg names, else their default.
   * `connection.account` is the account picked; `connection.accounts` all of the person's own (`accountsOf`).
   */
  readonly connection: RunConnection | undefined;
  /**
   * The approval this run went ahead on, for a fn with `approval`: who approved it and the preview they saw, so the
   * run can check it does what was approved (an install runs only the hashes on its card). `undefined` otherwise.
   */
  readonly approved: ApprovedRun | undefined;
  /**
   * Hand the hub refreshed credentials for this run's connection, or say they can't be refreshed (`expired`, with
   * why in plain words). Resolves once the hub has them; throws when the run has no connection.
   */
  updateConnection(update: ConnectionUpdate['update']): Promise<void>;
  /**
   * Say this run's connection failed even after a refresh (a 401, a revoked grant), with why in plain words: the hub
   * marks it as needing to be connected again, tells its person, and fires `hub/connection.needs_reconnect` once until
   * they do. Use this for every such failure instead of declaring an event of your own. Throws when the run has no
   * connection. On a hub without events it is told as an expired connection.
   */
  connectionProblem(problem: string): Promise<void>;
  /**
   * Give a fn of this system (one this run added, a saved form) to the run's person, with who else may use it. They
   * own it from then on and can change that on the fn's page. Resolves once the hub has it.
   */
  shareFn(fn: string, share: ShareRule): Promise<void>;
  /**
   * Which of the named fns of this system the run's person may use now, by the hub's current visibility (groups
   * included). Ask this rather than a copy of who was given a fn: its owner or an admin can change that at any time.
   */
  usableFns(fns: readonly string[]): Promise<string[]>;
  /** Set when this run is resuming after a pause or a hub restart. */
  readonly resume: Resume<T['resume']> | undefined;
  /** Called when the run is asked to pause: return the state to resume from. Only fns with a resume type can pause. */
  onPause(hook: () => T['resume'] | Promise<T['resume']>): void;
  /** Narrow what can be done to this run right now ("no cancelling during the commit"). */
  allow(operations: Partial<AllowedOperations>): void;
  /** Record an undo payload before finishing (after the first irreversible step). The last one wins. */
  undoWith(payload: T['undo']): void;
  done(result: T['result'], extra?: { undo?: T['undo']; cost?: Usd }): Outcome<T>;
  /**
   * The args were wrong in a way the fn's types can't say (a path outside the root, an end before the start): the
   * caller's mistake, not a failure. An agent gets the problems back and tries again; the chat shows the run calmly as
   * "Thinking harder", never as an error. Give a message, or problems by path (a dotted path into the args, `''` for the whole).
   */
  invalid(problems: string | readonly InputProblem[], extra?: { cost?: Usd }): Outcome<T>;
  /**
   * Show the agent another fn with this result (`fs/search` showing `fs/read`): its card at `detail` (default
   * `signature`) follows the tool reply, and it stays near the top of the next selection. Applies when the run is done.
   */
  expose(fn: AnyFnRef, detail?: Detail): void;
  /** `limit`: the limit that stopped it (`core/limits.ts`), so the chat names it and links to where it is changed. */
  fail(cls: ErrorClass, message: string, extra?: { code?: string; data?: Json; undo?: T['undo']; cost?: Usd; limit?: LimitHit }): Outcome<T>;
  pause(state: T['resume'], extra?: { cost?: Usd }): Outcome<T>;
  cancelled(extra?: { partial?: T['result']; undo?: T['undo']; cost?: Usd }): Outcome<T>;
}

/** What an undo implementation gets; `S` is what its `store` is (`Own['store']`). */
export interface UndoCtx<Cfg = unknown, S = Own['store']> extends Services {
  readonly config: Cfg;
  /** The system's own store, as in `SystemCtx.store`. */
  readonly store: S;
  readonly run: RunInfo;
  readonly signal: AbortSignal;
}

/** What a person-facing implementation (mentions, actions, dynamic context) knows about who is asking. */
export interface AskerCtx {
  readonly session: SessionId;
  readonly user: UserInfo;
  readonly time: TimeInfo;
}

/** What an action's implementation gets. */
export interface ActionCtx<St extends object, Cfg = unknown, O extends AnyOwn = Own> extends SystemCtx<Cfg, O>, AskerCtx, Omit<Services, 'log' | 'llm' | 'resources' | 'types'> {
  readonly delivery: DeliveryId;
  /** The run whose renderer sent it, if any. */
  readonly run: RunId | undefined;
  readonly actor: ActorId;
  readonly state: SessionState<St>;
}

/** A live view of a run's status, as a renderer and a caller see it. */
export interface RunStatusView {
  readonly status: RunStatus;
  readonly allowed: Pick<Operations, 'cancel' | 'pause' | 'background'>;
}
