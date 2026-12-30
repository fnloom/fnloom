/**
 * The chat module: sessions, turns and messages; the reply rule (who answers); approvals shown to people; session
 * state (fields matched by name and type, versioned, undoable); deliveries (actions and form submissions, stored
 * before delivery); undoing a turn; what is added to a user message (the hub's own extras, then system hooks);
 * mentions (searched, hovered and resolved to LLM text at send time); presence; and notifications with web push.
 *
 * Owner: the chat lane. Each interface is implemented by a class in its own file under `chat/`, and `createChat`
 * (`chat/chat.ts`) builds them all from `ChatDeps`. Hooks, mention providers and actions come from the catalog's
 * manifest entries (`Catalog.entries`).
 */
import type { PushExtras } from '../api/push.ts';
import type { BranchKeep, HoldAction, NotifiedVia, ReceivedFrom,
  ActorId, AnnouncedSystems, ChatAccess, Approver, Asker, ChatMessage, ClientInfo, DeliveryId, DeliveryRecord, HookBlock, InstanceName, Json, MentionHover, MentionOption,
  MessageId, MessagePart, Notification, NotificationId, NotificationReason, OutgoingPart, Page, Presence, QualifiedName, RunId,
  Session, SessionControls, SessionId, Suggestion, SuggestDecision, SuggestDecisionView, SuggestionRecord, SessionPatch, SessionSummary, StateFieldValue, StateOwner, SystemName, TurnId, TurnStatus, UndoReport, UserInfo,
  Compact, DecideAnswer, DecideRequest, SessionListQuery, MessageListQuery, NotificationListQuery, SessionControlAction, CompareVariantInput, CompareView, KeptVariant, Turn, VariantIndex, Detail,
  Timeline, TimelineRecorder,
} from '@fnloom/core';

/** Sessions. */
export interface SessionService {
  create(input: { owner: ActorId; agent?: QualifiedName; systems?: SystemName[] | 'all'; title?: string }): Promise<Session>;
  get(session: SessionId, viewer: ActorId): Promise<Session | undefined>;
  /**
   * "Branch from here" (`chat/branch.ts`): a new chat of `by`'s with the chat's history up to `message` (`through`
   * its turn, the default, or `before` it). Its owner and members may; a viewer may not. The chat it came from is untouched.
   */
  branch(input: { session: SessionId; message: MessageId; keep?: BranchKeep | undefined; by: ActorId }): Promise<Session>;
  /**
   * Whether `viewer` sees turn `turn` of `session` (and its runs) through a chat branched from it that they are in,
   * which holds a copy of that turn: a branch's copied cards read the original's runs and turns this way, and nothing
   * of the original the branch does not hold.
   */
  throughBranches(session: SessionId, viewer: ActorId, turn: TurnId): Promise<boolean>;
  list(viewer: ActorId, query: Compact<SessionListQuery>): Promise<Page<SessionSummary>>;
  /**
   * Change a session. `notify` is the choice of `by` alone; everything else needs `by` to own the session. An
   * `explicit` change (the person's own, in the chat settings) that changes what the model gets leaves a
   * `settings-change` note in the chat ("Changed the chat's instructions"), which the next message tells the model.
   */
  update(
    session: SessionId,
    patch: SessionPatch,
    by: ActorId,
    options?: { readonly explicit?: boolean },
  ): Promise<Session>;
  /**
   * Delete a session for good: its owner only. Work still running in it is cancelled first; its messages, session
   * state, deliveries and its own priority rule go with it. Runs, turns and the ledger stay, for the admin's history.
   */
  delete(session: SessionId, by: ActorId): Promise<boolean>;
  /**
   * Share a session with a person (its owner only): `send` makes them a `member` who sends in it, `view` a `viewer`
   * who only reads it, `none` takes them out. Whether the hub may share with people at all is the caller's check
   * (`sharing.people`). Tells them (`session.shared`) and the audit log (`permission.changed`).
   */
  share(session: SessionId, user: ActorId, access: ChatAccess | 'none', by: ActorId): Promise<Session>;
  /** Messages, newest first. A message still streaming carries the text streamed so far. */
  messages(session: SessionId, viewer: ActorId, query: Compact<Omit<MessageListQuery, 'session'>>): Promise<Page<ChatMessage>>;
  controls(session: SessionId): Promise<SessionControls>;
  /** Send a session's controls again whenever one of its runs changes status or what it allows; the unsubscribe. */
  follow(): () => void;
  /** Pause, resume or cancel the session's active runs: those named in `runs` (others of the session are ignored), else all. */
  control(session: SessionId, action: SessionControlAction, by: ActorId, runs?: readonly RunId[]): Promise<SessionControls>;
  presence(presence: Omit<Presence, 'lastActiveAt'>): Promise<void>;
  /** Whether a person is active in a session now (for the tool-timeout rule). */
  active(session: SessionId): Promise<boolean>;
  /**
   * Set the fns and context the session's agent has loaded (`hub/fns_load`, `hub/fns_drop`, `hub/ctx_load`, `hub/load`);
   * `details` (when given) replaces the detail each is kept at (`Session.loadDetails`).
   */
  /** Set the chat's instance choice for a system (`hub/chat_instances`, the person's answer on its card). */
  chooseInstances(session: SessionId, system: SystemName, instances: readonly InstanceName[]): Promise<Session>;
  load(session: SessionId, loaded: { tools?: readonly QualifiedName[]; context?: readonly QualifiedName[]; details?: Readonly<Record<QualifiedName, Detail>> }): Promise<Session>;
}

/** What a run can attach to an assistant message. */
export type AttachedPart = Extract<MessagePart, { type: 'attachment' | 'link' }>;

/** Whether a part is one a run attached. */
export function isAttached(part: MessagePart): part is AttachedPart {
  return part.type === 'attachment' || part.type === 'link';
}

/** How a turn ends: done, failed or cancelled (never back to running, paused or undone). */
export type TurnEnd = Exclude<TurnStatus, 'running' | 'paused' | 'undone'>;

/** Turns: a user message (or `!` invocation) and everything it caused. */
export interface TurnService {
  /**
   * Send a message. With `variants` (A/B compare) the chat's agents don't answer it: each variant answers in a fork of
   * the chat (`chat/compare.ts`), and nothing joins the chat until the person chooses one.
   */
  send(input: {
    session: SessionId; author: ActorId; parts: OutgoingPart[]; replyTo?: MessageId; replyAll?: boolean; client: ClientInfo; variants?: readonly CompareVariantInput[] | undefined;
    /** Another chat's agent sent it (`hub/chat_send`): it is marked as received from that chat, and the chat's agent answers it. */
    received?: ReceivedFrom | undefined;
    /** The person sent it from a notice (`hub/notify_me`): a button or a reply, marked so the agent reads which. */
    notified?: NotifiedVia | undefined;
    /**
     * Hold it until these runs of the chat have ended ("Wait for these"): the turn is kept, its message marked
     * `hold: waiting`, and no agent is woken until they have all ended (or the person sends it now, or sends another
     * message without waiting). Runs of other chats and runs already ended are left out; none left, it goes at once.
     */
    waitFor?: readonly RunId[] | undefined;
  }): Promise<{ turn: TurnId; message: ChatMessage }>;
  /**
   * A held message's turn: `now` wakes its agents without waiting any longer; `cancel` calls it off (the turn is
   * cancelled, the AI never reads the message). Only the person who sent it may. False when it was no longer waiting.
   */
  hold(input: { session: SessionId; turn: TurnId; action: HoldAction; by: ActorId }): Promise<boolean>;
  /** Watch held turns: each starts once the runs it waits on have ended (also those held before a restart). The stop. */
  watchHolds(): () => void;
  /**
   * Run a fn as the person in the chat (`!fn`, a card's Run again or Plan deeper, a page's "open in chat"): the run is the
   * whole turn, which ends when the run does. No agent is woken (no model call, no cost); the agent reads the run in the
   * chat's history when the person next sends a message. Waking it on purpose is a message (`send`).
   */
  invoke(input: { session: SessionId; author: ActorId; fn: QualifiedName; args: Json; on?: InstanceName | undefined; client: ClientInfo }): Promise<{ turn: TurnId; run: RunId }>;
  /** Open an assistant message for an agent's answer (from the agent loop); it streams until `finish`. */
  begin(input: { turn: TurnId; author: ActorId; replyTo?: MessageId }): Promise<ChatMessage>;
  /** Append streamed text to an assistant message (from the agent loop). */
  stream(message: MessageId, delta: { text?: string; reasoning?: string }): void;
  /** Close an assistant message with its final parts. Attachments and links runs added while it streamed are kept. */
  /** `how.takenOver`: a newer message took over; it keeps what it streamed, with no closing note (`ChatMessage.takenOver`). */
  finish(message: MessageId, parts: MessagePart[], status: 'done' | 'failed', how?: { readonly takenOver?: true; readonly keep?: true }): Promise<ChatMessage>;
  /**
   * A run attaches something (a system attachment, already checked, or a link) to its turn's latest assistant
   * message. Refused when the run belongs to no session turn or the turn has no assistant message yet.
   */
  attach(run: RunId, part: AttachedPart): Promise<ChatMessage>;
  /**
   * Record the runs an assistant message's tool calls started, each as a `call` part in the place the model made it
   * (after what it streamed before), so the chat shows them in order (from the agent loop).
   */
  track(message: MessageId, calls: ReadonlyArray<{ readonly run: RunId; readonly fn: QualifiedName }>): Promise<void>;
  /** Record what a graph prompt chose for a user message as its suggestions (its first cycle only; a message that has them keeps them). */
  suggested(message: MessageId, record: SuggestionRecord): Promise<void>;
  /** A turn ended (the agent answered without tool calls, failed, or was cancelled): record it and tell people who are away. */
  settle(turn: TurnId, status: TurnEnd): Promise<void>;
  /**
   * Wake a session's agent to follow up on something that happened after its turn ended (a run it stopped waiting
   * for settled, its result already in the session's transcript): a new turn for the person of `turn`, with no
   * message of its own, in which `agent` answers. Nothing starts while an agent is answering in the session (it reads
   * the transcript on its next step) or when the session is gone or archived. Returns the turn started, if any.
   */
  followUp(input: { turn: TurnId; agent: ActorId }): Promise<TurnId | undefined>;
  /**
   * Carry on the session's last turn where its agent stopped (Continue): it hit its step limit or was cancelled. The
   * same agent run goes on with the transcript kept and a fresh step budget, the turn running again with its time
   * budget counted from now. Refused for any other turn, while an agent answers in the session, or by someone outside it.
   */
  continueTurn(turn: TurnId, by: ActorId): Promise<{ turn: TurnId; run: RunId }>;
  /**
   * The timeline of a turn's send (each step of storing the person's message and waking its agent), handed once to
   * the agent's first step, which goes on recording into it until its request goes out (`chat.turn.prep`, the call's
   * `prep`). Undefined when it was taken already or the turn had no send.
   */
  prep?(turn: TurnId): Timeline | undefined;
}

/**
 * A/B compare: a message answered by 2 to 4 variants of the chat's settings, each in a fork of the chat with an even
 * share of the turn's budget, until the person chooses one (`chat/compare.ts`). Starting one is `TurnService.send`
 * with `variants`.
 */
export interface CompareService {
  /** A compared turn: each variant's answer, spend, tokens, time and the approvals it waits on. */
  view(turn: TurnId, viewer: ActorId): Promise<CompareView>;
  /** Choose a variant: it joins the chat (transcript, loaded fns and context, state, messages, runs); the others are discarded. */
  choose(input: { turn: TurnId; variant: VariantIndex; adopt?: boolean | undefined; by: ActorId }): Promise<CompareView>;
  /** What a compared turn's variants did that undoing the turn leaves done, by variant. */
  kept(turn: Turn): Promise<KeptVariant[]>;
}

/** Who answers a message: with one person, the session's agent; with more, only agents replied to, or every agent on reply-all. */
export interface ReplyRule {
  answerers(input: { session: Session; message: ChatMessage; repliedTo?: ChatMessage }): readonly ActorId[];
}

/** What a message is offered, and the record of every candidate (used or not, with why). */
export interface DecidedSuggestions {
  readonly suggestions: Suggestion[];
  readonly record?: SuggestionRecord;
  /**
   * Set when the chooser's action is `load` and its model picked (not when it failed and the score decided): the
   * suggestions are to be loaded for the turn, as far as they can be (`HubMessageEnricher`), by whom, with each pick's
   * reason by its key (`kind:name`).
   */
  readonly load?: { readonly by: 'decision' | 'llm'; readonly why: ReadonlyMap<string, string> };
}

/**
 * Which fns and context a sent message is offered: by the admin's choice (`hubOptions['suggestDecision']`): a decision
 * model, an LLM, or none (no model: the best by similarity over the threshold). Its picks and refusals, with reasons,
 * become the message's record.
 */
export interface SuggestionDecider {
  decide(input: { session: SessionId; text: string; actor: ActorId }): Promise<DecidedSuggestions>;
  /** The suggestions setting: who picks (none by default: the score alone). */
  setting(): Promise<SuggestDecisionView>;
  set(value: SuggestDecision, by: ActorId): Promise<SuggestDecisionView>;
  /**
   * Build 5: the suggestions chooser (a decision model or an LLM) chooses for a system (`decide` on the hub link) between
   * reusing something it has and making something new. `off` when no model picks suggestions; `failed` when its call fails or answers nonsense. The call is
   * a model call of the asking run.
   */
  forSystem(request: DecideRequest): Promise<DecideAnswer>;
}

/** What is added to a user message before the LLM sees it: what changed in its systems, local time and suggestions (the hub's), then system hooks. */
/** Suggested fns' example args as the model would send them, as JSON text, by fn (`suggestedExamples`). */
export type SuggestedExamples = ReadonlyMap<string, string>;

export interface MessageEnricher {
  /**
   * The parts to add, the record of what was suggested and what was not (none when nothing was a candidate), and what
   * the model knows about the systems after this message (none when that stays as it was).
   */
  enrich(input: { session: Session; turn: TurnId; text: string; user: UserInfo; trace?: TimelineRecorder | undefined }): Promise<{ parts: MessagePart[]; suggestions?: SuggestionRecord; announcedSystems?: AnnouncedSystems }>;
  /**
   * The text the LLM gets for a message: mentions as `<mention …>` blocks, extras and hooks as tagged blocks. `examples`:
   * each suggested fn's example args as the model would send them (`suggestedExamples`, written by the agent loop); the
   * code shape without.
   */
  render(message: ChatMessage, examples?: SuggestedExamples): string;
  /** Hook blocks as the LLM text block they become. */
  block(tag: string, blocks: readonly HookBlock[]): string;
}

/** Session state: each fn, action and renderer sees only the fields it declared, matched by name and type. */
export interface StateService {
  get(owner: StateOwner): Promise<{ values: Record<string, Json>; version: number }>;
  set(owner: StateOwner, input: { patch: Record<string, Json>; clear: readonly string[]; version?: number }): Promise<{ version: number } | { conflict: true }>;
  /** Every field a run's fn declared, with its type and current value (if any), for its renderer's first draw. */
  forRun(run: RunId): Promise<{ system: SystemName; fields: StateFieldValue[] }>;
  /** Put back what a run changed (undo). */
  revert(run: RunId): Promise<void>;
}

/** Deliveries: actions and form submissions, stored first, delivered in order when the system is online. */
export interface DeliveryService {
  act(input: { session: SessionId; system: SystemName; action: string; input: Json; run?: RunId; actor: ActorId; client: ClientInfo }): Promise<DeliveryId>;
  submit(input: { run: RunId; value: Json; actor: ActorId }): Promise<DeliveryId>;
  get(delivery: DeliveryId): Promise<DeliveryRecord | undefined>;
  /** Deliver everything queued for a system (on connect). */
  flush(system: SystemName): Promise<void>;
}

/**
 * Undo a turn: every run with an undo payload, newest first; session state put back; and the session as the turn found
 * it (its transcript, loaded fns and context, graph selection), so a retry starts again from before it.
 */
export interface UndoService {
  undoTurn(turn: TurnId, by: ActorId): Promise<UndoReport>;
}

// ─── Mentions ─────────────────────────────────────────────────────────────────

/** A person's mention request from the browser: where they are, and which provider. */
export interface MentionRequest {
  session: SessionId;
  actor: ActorId;
  provider: QualifiedName;
}

/** What a provider is asked with: who is asking and when (core's `Asker`), and the provider. */
export type MentionAsk = Asker & { provider: QualifiedName };

/** One source of mentions: the hub's own providers, or a system's over the link. */
export interface MentionProvider {
  /** Whether this source answers for a provider. */
  serves(provider: QualifiedName): boolean;
  search(ask: MentionAsk, query: string): Promise<MentionOption[]>;
  hover(ask: MentionAsk, target: Json): Promise<MentionHover | undefined>;
  text(ask: MentionAsk, target: Json): Promise<string>;
}

/** Mentions across every provider a session allows. */
export interface MentionService {
  search(request: MentionRequest, query: string): Promise<MentionOption[]>;
  hover(request: MentionRequest, target: Json): Promise<MentionHover | undefined>;
  /** Turn the parts a person sent into stored parts, with each mention's LLM text written now (at send time). */
  resolve(input: { session: Session; asker: Asker; parts: readonly OutgoingPart[] }): Promise<MessagePart[]>;
}

// ─── Presence and notifications ───────────────────────────────────────────────

/** Who is looking at which session, from what browsers report. */
export interface PresenceTracker {
  report(presence: Omit<Presence, 'lastActiveAt'>): Presence;
  /** Whether anyone has been focused on the session within the active window. */
  active(session: SessionId): boolean;
  /** Whether a user is focused on the session (or, without one, on any session) within the active window. */
  looking(user: ActorId, session?: SessionId): boolean;
}

/** What a notification is made from: the person, why, its words and links, and how it went. */
export type NotificationInput = Pick<Notification, 'user' | 'reason' | 'title' | 'body' | 'link'> & Partial<Pick<Notification, 'tone' | 'also' | 'key' | 'urgency' | 'actions' | 'reply'>>;

/** Choices for one notification (`NotificationService.deliver`). */
export interface DeliverOptions {
  /** Store it in the Inbox (the default); false pushes it only. */
  readonly inbox?: boolean;
  /** Push it to the person's devices (the default); false keeps it to the Inbox. */
  readonly device?: boolean;
  /** Push it even while they look at its chat. */
  readonly evenIfLooking?: boolean;
  /** What the push carries besides the notification, and how urgent it is, worked out once it has its id. */
  readonly extras?: (notification: Notification) => Promise<PushExtras | undefined> | PushExtras | undefined;
}

/** A notification delivered, and how its push went: sent, none sent (no device took it), not pushed, or skipped while they look. */
export interface Delivered {
  readonly notification: Notification;
  readonly device: 'sent' | 'no-device' | 'skipped' | 'looking';
}

/** The inbox: every notification is stored, published live, and pushed (web push) when the user isn't looking. */
export interface NotificationService {
  /**
   * Store, publish and push one notification. With a `key`, it replaces the person's unread notification of the same
   * key in place (same id, now unread and newest) rather than adding another; the push is tagged by the key.
   */
  notify(input: NotificationInput): Promise<Notification>;
  /**
   * `notify` with choices (`hub/notify_me`): leave it out of the Inbox (`inbox: false`: it is pushed only, never
   * stored or listed), don't push it (`device: false`), push it even while they look at its chat, and add to what the
   * push carries once the notification has its id. Says how the device push went.
   */
  deliver(input: NotificationInput, options?: DeliverOptions): Promise<Delivered>;
  list(user: ActorId, query: Compact<NotificationListQuery>): Promise<Page<Notification>>;
  /** Mark some of a user's notifications read; returns how many changed. Others' ids are ignored. */
  read(user: ActorId, ids: readonly NotificationId[]): Promise<number>;
  /**
   * Answer the open items of one reason with this key, for everyone who got one: each is marked read with what became
   * of it (`Allowed`, `Refused`) and published again, so open inboxes update.
   */
  resolveKeyed(reason: NotificationReason, key: string, outcome: string): Promise<void>;
}

/** Who answers an approval, as people: the execution module publishes `approval` events with these. */
export interface ApproverDirectory {
  approvers(approver: Approver, turnUser: ActorId): Promise<ActorId[]>;
}

