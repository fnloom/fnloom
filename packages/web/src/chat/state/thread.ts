/**
 * One open session: its record, its messages (paged backwards from the newest), and everything live about it from
 * the session channel: streamed tokens and reasoning (kept in the order they arrive, with the runs between them), runs and their progress and cost, approvals and handler calls
 * waiting on the person, deliveries, presence, controls and session state. Sending, invoking, stopping, undoing,
 * retrying and editing go through here, as do approvals and answers, so every view of the session agrees.
 *
 * On a reconnect `refresh` fetches what may have changed while events were lost, so nothing is left spinning. Opening
 * a chat held from before (an Inbox link, a notification, the chat list), and the page coming back into view after it
 * was hidden (a phone locked, a tab or app switched away), catch up the same way, quietly: the chat never shows an old
 * copy of what the hub already settled.
 */
import {
  compositeKey, isSettled, type ActorId, type Approval, type ApprovalId, type ChatMessage, type Compaction, type CompactionCheck, type CompactionSettings, type CompactionsView, type ModelChoice, type Citation, type StreamedCite, type ClientInfo, type DeliveryId, type DeliveryView, type HandlerCall,
  type HandlerCallId, type InstanceName, type Json, type MessageId, type NotifyChoice, type OutgoingPart, type Presence, type QualifiedName, type Remember,
  type ResolvedLimits, type RunId, type Session, type SessionControls, type SessionEvent, type SessionId, type SessionSummary, type StateFieldValue,
  type SystemName, type TurnId, type HoldAction, type UndoReport, type ChatAccess, type SessionPerson, type SessionCost, type AnswerModel, type ChatModelView,
} from '@fnloom/core';
import { computed, ref, shallowRef, type ShallowRef } from 'vue';
import { problemText } from '../../state/problems.ts';
import type { BodyOf } from '../../api/client.ts';
import type { ChatApi, SessionEvents } from '../api.ts';
import { isRememberable } from '../../components/approvals/rules.ts';
import { isConfirm } from '../logic/labels.ts';
import { applyRunUpdate, emptyRun, isActive, mergeRecord, type RunView } from '../logic/runs.ts';
import { addSegment, appendToken, isPersonRunTurn, prependPage, resendParts, settleSegments, storedSegments, undoneTurns, upsertMessage, type AnswerSegment } from '../logic/thread.ts';
import { RETRY, retryUntil, type RetryPolicy } from '../../state/retry.ts';
import { summaryOf } from './sessions.ts';
import { inForce } from '../logic/compaction.ts';
import { pageVisibility, type PageLooking } from '../../state/page.ts';

/** How a compaction action went: done, or why not in the hub's words. */
export type CompactionOutcome = { readonly ok: true; readonly compaction: Compaction } | { readonly ok: false; readonly problem: string };

/** What the session controls can do, from the `control` endpoint's body. */
export type ControlAction = BodyOf<'control'>['action'];

/** The callers a thread uses. */
export type ThreadApi = Pick<ChatApi,
  'session' | 'messages' | 'send' | 'invoke' | 'control' | 'controls' | 'background' | 'undoTurn' | 'continueTurn' | 'run' | 'approve' | 'answer' | 'updateSession' | 'limits' | 'presence' | 'act' | 'submit' | 'waiting' | 'state'
  | 'setBudget' | 'compactions' | 'compact' | 'compactionCheck' | 'undoCompaction'>
  // a chat shared with people: who is in it by name, and its owner sharing it
  & Partial<Pick<ChatApi, 'sessionPeople' | 'shareSession'>>
  // the chat's whole cost from the hub, for the status bar
  & Partial<Pick<ChatApi, 'sessionCost'>>
  // the model the chat answers with, and the models behind its answers (`core/model-visibility.ts`)
  & Partial<Pick<ChatApi, 'chatModel' | 'answerModels'>>
  // a message held for the chat's background runs: send it now, or call it off
  & Partial<Pick<ChatApi, 'hold'>>;

/** A used-up budget a run here waits on until someone raises it: the budget, the run, and which budget and how much in words. */
export type BudgetAsk = Omit<Extract<SessionEvent, { type: 'budget' }>, 'type'>;

/** The most answers one ask for their models covers. */
const ANSWER_MODELS_BATCH = 100;

/** The most each chat was shown to have spent on this page, so its total never goes down when it is opened again. */
const SPENT_SHOWN = new Map<SessionId, number>();

/** Forget every chat's shown total (a sign-out; tests). */
export function forgetSpentShown(): void {
  SPENT_SHOWN.clear();
}

/** What a thread needs besides its callers. */
export interface ThreadDeps {
  readonly api: ThreadApi;
  readonly events: SessionEvents;
  /** The time now, in ms. */
  readonly clock: () => number;
  /** The browser's time zone, locale and clock, sent with every message. */
  readonly client: () => ClientInfo;
  /** The signed-in person. */
  readonly me: () => ActorId | undefined;
  /** Told whenever the session's summary changes, so the list follows. */
  readonly changed: (summary: SessionSummary) => void;
  /** Whether the person can see the page (default the browser's page visibility). */
  readonly looking?: PageLooking;
  /** How a catch-up after a reconnect is retried until it works (default `RETRY`). */
  readonly retry?: RetryPolicy;
  /** When streamed words are drawn: once per frame (default `nextFrame`), so a fast stream redraws the thread once a frame, not once a token. */
  readonly frame?: FrameScheduler;
}

/** Runs `draw` once, soon (before the next paint), and gives back a way to call it off. */
export type FrameScheduler = (draw: () => void) => () => void;

/**
 * The next animation frame, or a short timer while the page is hidden (a hidden page draws no frames) or where there
 * are no frames at all.
 */
export const nextFrame: FrameScheduler = (draw) => {
  if (typeof requestAnimationFrame === 'function' && typeof document !== 'undefined' && document.visibilityState !== 'hidden') {
    const id = requestAnimationFrame(draw);
    return () => { cancelAnimationFrame(id); };
  }
  const id = setTimeout(draw, 16);
  return () => { clearTimeout(id); };
};

/** Words or reasoning streamed into an answer and not drawn yet, in the order they came. */
interface Streamed {
  readonly message: MessageId;
  readonly kind: 'text' | 'reasoning';
  text: string;
}

// presence follows whether the page is in view while the thread is open (the session is on screen), not the
// composer's focus: clicking a button is still watching
export { pageVisibility, type PageLooking } from '../../state/page.ts';

/**
 * How a thread behaves: page size, how many runs to fetch on open, how long typing shows, presence throttle, and how
 * long the page must have been hidden for its return to catch the chat up (ms; default `BACK_AFTER`).
 */
export interface ThreadSettings {
  readonly page: number;
  readonly runsOnOpen: number;
  readonly typingFor: number;
  readonly presenceEvery: number;
  readonly backAfter?: number;
}

/** How long the page must have been hidden before coming back catches the chat up, in ms. */
export const BACK_AFTER = 2_000;

export const THREAD_SETTINGS: ThreadSettings = { page: 50, runsOnOpen: 60, typingFor: 6_000, presenceEvery: 3_000, backAfter: BACK_AFTER };

/** Where the thread is. */
export type ThreadStatus = 'loading' | 'ready' | 'error';

/** What a person sends. */
export interface Outgoing {
  readonly parts: readonly OutgoingPart[];
  readonly replyTo?: MessageId | undefined;
  readonly replyAll?: boolean;
}

/**
 * A message on its way: shown in the thread at once (so a slow hub never makes it look lost), until the hub's stored
 * copy replaces it, or the send fails and it goes back into the composer.
 */
export interface PendingSend {
  readonly parts: readonly OutgoingPart[];
  /** When it was sent (ms since the epoch). */
  readonly at: number;
  /**
   * This browser's id for the message, sent with it: the hub's live `message` event for it carries it back, often
   * before the send itself answers, and the shown-at-once copy is swapped for the real message then, so it never
   * shows twice.
   */
  readonly clientId: string;
}

/** What undoing one or more turns did, together. */
export interface UndoSummary {
  readonly reports: readonly UndoReport[];
  readonly undone: number;
  readonly failed: number;
  readonly notUndoable: number;
  /** What A/B variants did that stays done (`UndoReport.kept`), counted in fn runs. */
  readonly kept: number;
}

/** Add up undo reports. */
export function undoSummary(reports: readonly UndoReport[]): UndoSummary {
  return {
    reports,
    undone: reports.reduce((n, r) => n + r.undone.length, 0),
    failed: reports.reduce((n, r) => n + r.failed.length, 0),
    notUndoable: reports.reduce((n, r) => n + r.notUndoable.length, 0),
    kept: reports.reduce((n, r) => n + keptCount(r), 0),
  };
}

/** How many fn runs of an undone turn's A/B variants stay done. */
export function keptCount(report: UndoReport): number {
  return (report.kept ?? []).reduce((n, k) => n + k.effects.length, 0);
}

/**
 * Where a session state field is kept. Two fields are the same only when system, name and type all match (as the hub
 * keys them), so a same-named field of another type never reaches a renderer that didn't declare it.
 */
export function stateKey(system: SystemName, field: Pick<StateFieldValue, 'name' | 'type'>): string {
  return compositeKey(system, field.name, field.type);
}

/** The state fields a run's fn declared: its system, and each field's name and type. */
interface DeclaredState {
  readonly system: SystemName;
  readonly fields: readonly Pick<StateFieldValue, 'name' | 'type'>[];
}

interface Follower {
  readonly status: (status: DeliveryView['status']) => void;
  readonly resolve: (result: Json) => void;
  readonly reject: (error: Error) => void;
}

/** One open session. */
export class ThreadStore {
  readonly id: SessionId;
  readonly #deps: ThreadDeps;
  readonly #settings: ThreadSettings;
  #stopEvents: (() => void) | undefined;
  #cursor: string | undefined;
  readonly #fetching = new Set<RunId>();
  readonly #pendingTokens = new Map<MessageId, string>();
  /** Words and reasoning streamed since the last frame (`#flushStream` draws them all at once). */
  #streamed: Streamed[] = [];
  #cancelFrame: (() => void) | undefined;
  /** Each answer's live segments as a cell of its own, so a token redraws only the answer it streams into (`liveOf`). */
  readonly #liveCells = new Map<MessageId, ShallowRef<readonly AnswerSegment[] | undefined>>();
  /** `live` as a plain value, to read without following it. */
  #liveNow: ReadonlyMap<MessageId, readonly AnswerSegment[]> = new Map();
  readonly #typingTimers = new Map<ActorId, ReturnType<typeof setTimeout>>();
  readonly #followers = new Map<DeliveryId, Follower[]>();
  readonly #loadingState = new Set<RunId>();
  /** Runs the person approved here: approving runs them, so a yes-or-no question one asks after is answered yes. */
  readonly #approved = new Set<RunId>();
  #lastPresence = 0;
  #typing = false;
  #focused = false;
  #stopLooking: (() => void) | undefined;
  /** When the page was last seen hidden while this thread was open (ms), until it is back in view. */
  #hiddenAt: number | undefined;

  readonly session = shallowRef<Session | undefined>(undefined);
  /**
   * The next messages offered after the last agent turn (chat suggestions), best first: one is the composer's
   * placeholder, several are buttons under the answer. Sending anything clears them.
   */
  readonly chatSuggestions = shallowRef<readonly string[]>([]);
  /** Oldest first. */
  readonly messages = shallowRef<readonly ChatMessage[]>([]);
  /**
   * What streamed into each answer seen streaming here, in the order it arrived: reasoning, words and runs (see
   * `answerPieces`). A message never seen streaming shows in the order its parts keep.
   */
  readonly live = shallowRef<ReadonlyMap<MessageId, readonly AnswerSegment[]>>(new Map());
  /** The cites of each answer streaming here, as each closed (citations on); a settled message carries its own. */
  readonly liveCites = shallowRef<ReadonlyMap<MessageId, readonly StreamedCite[]>>(new Map());
  readonly runs = shallowRef<ReadonlyMap<RunId, RunView>>(new Map());
  /** Waiting on the person, oldest first. */
  readonly approvals = shallowRef<readonly Approval[]>([]);
  /** When each run's approval card was raised, and the time its turn had left then (paused while it waits). */
  readonly #raised = new Map<RunId, { readonly at: number; readonly left?: number }>();
  readonly handlers = shallowRef<readonly HandlerCall[]>([]);
  /** Used-up budgets runs here wait on, one per budget, until it is raised, the run goes on, or the person leaves it. */
  readonly budgets = shallowRef<readonly BudgetAsk[]>([]);
  readonly deliveries = shallowRef<ReadonlyMap<DeliveryId, DeliveryView>>(new Map());
  readonly presence = shallowRef<readonly Presence[]>([]);
  readonly controls = shallowRef<SessionControls | undefined>(undefined);
  /** Session state field values by `stateKey` (system, name and type). */
  readonly state = shallowRef<ReadonlyMap<string, Json>>(new Map());
  /** The fields each run's fn declared, once read (see `stateOf`). */
  readonly #declared = shallowRef<ReadonlyMap<RunId, DeclaredState>>(new Map());
  readonly limits = shallowRef<ResolvedLimits | undefined>(undefined);
  readonly status = ref<ThreadStatus>('loading');
  readonly problem = ref('');
  /**
   * What is shown may be behind: a reconnect's catch-up hasn't worked yet (it is retried until it does), so live
   * events may have been missed.
   */
  readonly stale = ref(false);
  #catchUps = 0;
  readonly loadingOlder = ref(false);
  readonly sending = ref(false);
  /** The message being sent, shown until the hub has it. */
  readonly pending = shallowRef<PendingSend | undefined>(undefined);
  /** A stop asked for and not yet confirmed. */
  readonly stopping = ref(false);
  /** The turn just sent, until its first answer or run shows (a fn the person runs has no answer to wait for: never set for one). */
  readonly awaiting = ref<TurnId | undefined>(undefined);
  readonly #hasOlder = ref(false);
  readonly #spentAtLimits = ref(0);
  /** The chat's compactions, its compaction settings, and its prompt against its model's window, once read. */
  readonly compaction = shallowRef<CompactionsView | undefined>(undefined);
  /** A Compact now, model switch or undo on its way to the hub. */
  readonly compacting = ref(false);
  /** The chat's compactions, oldest first. */
  readonly compactions = computed<readonly Compaction[]>(() => this.compaction.value?.compactions ?? []);
  /** The compaction in force (the model reads its summary in place of the messages before it). */
  readonly compactionInForce = computed(() => inForce(this.compactions.value));

  /** Whether older messages remain. */
  readonly hasOlder = computed(() => this.#hasOlder.value);
  /** Whether the start of the session is loaded. */
  readonly beginning = computed(() => this.status.value === 'ready' && !this.#hasOlder.value);
  /** Whether a turn is going. */
  readonly running = computed(() => this.session.value?.status === 'running' || this.awaiting.value !== undefined);
  readonly paused = computed(() => this.session.value?.status === 'paused');
  /**
   * The chat's whole cost from the hub (every model call of the chat, its subagents' chats, its summaries and its
   * background work) with its breakdown; undefined until read, or on a hub that can't say.
   */
  readonly cost = shallowRef<SessionCost | undefined>(undefined);
  /** The model the next turn will use and what the last call used, from the hub (only `shown: false` when it hides model names). */
  readonly model = shallowRef<ChatModelView | undefined>(undefined);
  /** The models behind each settled answer, by message, as the hub said (blank names when it hides them). */
  readonly answerModels = shallowRef<ReadonlyMap<MessageId, readonly AnswerModel[]>>(new Map());
  /** The most this chat was ever shown to have spent on this page: the total never goes down (`SPENT_SHOWN`). */
  readonly #highest = ref(0);
  /**
   * What this chat has spent: the hub's whole-chat total, or what this view's runs add up to while that is on its way,
   * whichever is more, and never less than it showed before (a reopened chat loads fewer runs).
   */
  readonly spent = computed(() => Math.max(this.#highest.value, this.cost.value?.total ?? 0, [...this.runs.value.values()].reduce((sum, run) => sum + run.cost, 0)));
  /** Spent since the limits were read. */
  readonly spentSince = computed(() => Math.max(0, this.spent.value - this.#spentAtLimits.value));
  /** Runs moved to the background that haven't finished. */
  readonly background = computed(() => [...this.runs.value.values()].filter((run) => run.background && !isSettled(run.status)));
  /**
   * "Wait for these": the next message waits for the background runs to end before the AI is asked (the hub holds
   * it). Turned off again once a message has gone with it, and has no effect while nothing runs in the background.
   */
  readonly waitForBackground = ref(false);
  /** The person's own message the hub holds for background runs now (its `hold` waiting), the newest. */
  readonly waitingMessage = computed(() => [...this.messages.value].reverse().find((m) => m.role === 'user' && m.hold?.state === 'waiting' && !this.undone.value.has(m.turn)));
  /** How many answers in a row failed at the end of the thread. */
  readonly failures = computed(() => {
    let count = 0;
    for (const message of [...this.messages.value].reverse()) {
      if (message.role === 'note' || this.undone.value.has(message.turn)) { continue; }
      if (message.role === 'assistant' && message.status === 'failed') { count++; continue; }
      break;
    }
    return count;
  });
  /** Others typing now. */
  readonly typing = computed(() => this.presence.value.filter((p) => p.typing && p.user !== this.#deps.me()));
  /** Who is in the chat by name (its owner, the people it is shared with, its agents), once read. */
  readonly people = shallowRef<readonly SessionPerson[]>([]);
  /** The person's own part in the chat: `owner`, `member` (shared with them to send), `viewer` (to read). */
  readonly role = computed(() => this.session.value?.participants.find((p) => p.actor === this.#deps.me())?.role);
  /** Whether the person may send here: everyone but someone it is shared with only to read. */
  readonly maySend = computed(() => this.role.value !== 'viewer');
  /** Whether other people are in the chat (it is shared). */
  readonly shared = computed(() => (this.session.value?.participants.filter((p) => p.role !== 'agent').length ?? 0) > 1);
  /** The person's own notification choice for this session. */
  readonly notify = computed<NotifyChoice>(() => this.session.value?.participants.find((p) => p.actor === this.#deps.me())?.notify ?? 'all');
  /** The turns undone so far. */
  readonly undone = computed(() => undoneTurns(this.messages.value));
  /** The latest turn that still stands, for Undo. */
  readonly lastTurn = computed(() => [...this.messages.value].reverse().find((m) => m.role !== 'note' && !this.undone.value.has(m.turn))?.turn);
  /** The turn going now (the one just sent, else the latest), while one runs. */
  readonly liveTurn = computed(() => (this.running.value ? (this.awaiting.value ?? this.lastTurn.value) : undefined));
  /**
   * The turn an agent is answering now: the live turn, unless it is only a fn the person ran (`isPersonRunTurn`), which
   * no agent answers (its card shows how the run goes). Only this turn shows the pending answer and its status line.
   */
  readonly answering = computed(() => {
    const turn = this.liveTurn.value;
    return turn === undefined || isPersonRunTurn(this.messages.value, turn) ? undefined : turn;
  });
  /**
   * Whether chat suggestions heard live still follow the chat: a clear always does; new ones only when they follow the
   * newest turn shown, and nothing is being sent (a late event for an earlier turn is ignored).
   */
  #followsNewest(event: { texts: readonly string[]; turn?: TurnId | undefined }): boolean {
    if (event.texts.length === 0) { return true; }
    if (this.sending.value || (this.awaiting.value !== undefined && this.awaiting.value !== event.turn)) { return false; }
    const newest = this.lastTurn.value;
    return newest === undefined || newest === event.turn;
  }
  /** Whether the last turn may be undone. */
  readonly canUndo = computed(() => this.controls.value?.undoLastTurn ?? (this.lastTurn.value !== undefined && !this.running.value));
  /** Whether the last turn can carry on where its agent stopped (its step limit, or a cancel): the hub's controls say. */
  readonly canContinue = computed(() => !this.running.value && this.controls.value?.continueLastTurn === true);

  constructor(id: SessionId, deps: ThreadDeps, settings: ThreadSettings = THREAD_SETTINGS) {
    this.id = id;
    this.#deps = deps;
    this.#settings = settings;
  }

  /** Listen to the session and load it: the record, the latest page, the limits, then the runs those messages made. */
  async open(): Promise<void> {
    this.#stopEvents ??= this.#deps.events(this.id, (event) => { this.#onEvent(event); });
    const looking = this.#deps.looking ?? pageVisibility;
    if (this.#stopLooking === undefined) {
      this.#hiddenAt = looking.now() ? undefined : this.#deps.clock();
      this.#stopLooking = looking.watch(() => { this.#onLooking(looking.now()); });
    }
    this.reportPresence({ typing: this.#typing });
    // a chat held from before (opened again from the Inbox, a notification or the list): what it showed may be old
    const held = [...this.runs.value.values()].filter((run) => !isSettled(run.status)).map((run) => run.id);
    this.status.value = this.messages.value.length > 0 ? 'ready' : 'loading';
    this.problem.value = '';
    this.#highest.value = SPENT_SHOWN.get(this.id) ?? 0;
    try {
      const merged = await this.#load();
      void this.loadLimits();
      void this.loadCost();
      void this.loadModels();
      void this.loadWaiting();
      void this.loadControls();
      void this.loadCompactions();
      void this.loadPeople();
      void this.#fetchRuns(merged.flatMap((m) => m.runs).slice(-this.#settings.runsOnOpen));
      // runs it showed unsettled are read again: they may have been approved, finished or stopped since
      if (held.length > 0) { void this.#fetchRuns(held, true); }
    } catch (error) {
      // a chat already on screen stays there when catching up fails; only a chat that never loaded shows the error
      const loaded = this.session.value !== undefined;
      this.status.value = loaded ? 'ready' : 'error';
      this.problem.value = problemText(error, loaded ? "Couldn't catch up with this chat." : "Couldn't open this chat.");
    }
  }

  /** Read the record and the latest page, merged with what live events already brought; throws when either fails. */
  async #load(): Promise<readonly ChatMessage[]> {
    const [session, page] = await Promise.all([
      this.#deps.api.session.call({ session: this.id }),
      this.#deps.api.messages.call({ session: this.id, limit: this.#settings.page }),
    ]);
    this.session.value = session;
    this.chatSuggestions.value = session.chatSuggestions?.texts ?? [];
    this.#deps.changed(summaryOf(session));
    // words that streamed while the page was read are held first, so the held copy is compared with all of them
    this.#flushStream();
    const stored = new Map(page.items.map((m) => [m.id, m]));
    let merged = [...page.items].reverse();
    let live: Map<MessageId, readonly AnswerSegment[]> | undefined;
    for (const held of this.messages.value) {
      const fresh = stored.get(held.id);
      // the hub's copy stands, except where it is behind what is held: an answer still streaming here with more
      // words, or one settled by an event that came while the page was read
      if (fresh === undefined || (fresh.status === 'streaming' && (held.status !== 'streaming' || textOf(held).length > textOf(fresh).length))) {
        merged = upsertMessage(merged, held);
        continue;
      }
      // an answer that finished while events were missed: its stored parts say it all, so what streamed here goes
      if (held.status === 'streaming' && fresh.status !== 'streaming' && this.live.value.has(held.id)) {
        live ??= new Map(this.live.value);
        live.delete(held.id);
      }
    }
    if (live !== undefined) { this.#setLive(live); }
    this.messages.value = merged;
    // the turn sent from here was answered while events were missed
    const awaited = this.awaiting.value;
    if (awaited !== undefined && session.status !== 'running' && merged.some((m) => m.turn === awaited && m.role === 'assistant')) { this.awaiting.value = undefined; }
    this.#cursor = page.cursor;
    this.#hasOlder.value = page.cursor !== undefined;
    this.status.value = 'ready';
    return merged;
  }

  /**
   * The page was hidden or came back. Presence follows it; coming back after `backAfter` ms hidden catches the chat
   * up quietly (a browser may have paused the live connection meanwhile, so events may be missing).
   */
  #onLooking(visible: boolean): void {
    this.reportPresence({ typing: this.#typing && visible });
    if (!visible) { this.#hiddenAt ??= this.#deps.clock(); return; }
    const since = this.#hiddenAt;
    this.#hiddenAt = undefined;
    if (since === undefined || this.#stopEvents === undefined) { return; }
    if (this.#deps.clock() - since >= (this.#settings.backAfter ?? BACK_AFTER)) { void this.refresh({ quiet: true }); }
  }

  /** Stop listening (the thread is no longer shown). */
  close(): void {
    this.#stopEvents?.();
    this.#stopEvents = undefined;
    this.#flushStream();
    for (const timer of this.#typingTimers.values()) { clearTimeout(timer); }
    this.#typingTimers.clear();
    this.#stopLooking?.();
    this.#stopLooking = undefined;
    this.#hiddenAt = undefined;
    if (this.#typing || this.#focused) { this.#sendPresence(false, false); }
  }

  /**
   * Fetch what may have changed while offline: the session, the latest page, what waits on the person, the runs those
   * messages made and the unsettled ones, and state. Until every one of those reads works the thread is `stale`, and
   * the catch-up is tried again with growing waits (a hub that is back but still busy), while the thread is open. A
   * newer catch-up takes over from an older one. `quiet` (the page back in view): the chat says it may be behind only
   * once a try failed.
   */
  async refresh(options: { readonly quiet?: boolean } = {}): Promise<void> {
    const mine = ++this.#catchUps;
    if (options.quiet !== true) { this.stale.value = true; }
    this.#stopEvents ??= this.#deps.events(this.id, (event) => { this.#onEvent(event); });
    const wanted = (): boolean => mine === this.#catchUps && this.#stopEvents !== undefined;
    const caught = await retryUntil(() => this.#catchUp(), this.#deps.retry ?? RETRY, wanted, (error) => {
      // the chat stays on screen, saying why it may be behind, while the catch-up is tried again
      if (mine === this.#catchUps) { this.stale.value = true; }
      this.problem.value = problemText(error, "Couldn't catch up with this chat.");
      if (this.session.value === undefined) { this.status.value = 'error'; }
    });
    if (caught && mine === this.#catchUps) {
      this.stale.value = false;
      this.problem.value = '';
      if (this.status.value === 'error') { this.status.value = 'ready'; }
      void this.loadLimits();
      void this.loadCost();
      void this.loadModels();
    }
  }

  /** One catch-up: every read it makes must work, or it throws (and is tried again). */
  async #catchUp(): Promise<void> {
    const merged = await this.#load();
    const unsettled = [...this.runs.value.values()].filter((run) => !isSettled(run.status)).map((run) => run.id);
    await Promise.all([
      this.#readWaiting(),
      this.#fetchRuns(merged.flatMap((m) => m.runs).slice(-this.#settings.runsOnOpen), false, true),
      this.#fetchRuns(unsettled, true, true),
      ...[...this.#declared.value.keys()].map((run) => this.loadState(run)),
      this.loadCompactions(),
    ]);
  }

  /**
   * A run's session state: the fields its fn declared, by name, live. The first read loads them from the hub (so a
   * renderer drawn after a reload has its state); until then it is empty.
   */
  stateOf(run: RunId): Readonly<Record<string, Json>> {
    const declared = this.#declared.value.get(run);
    if (declared === undefined) { void this.loadState(run); return {}; }
    const values: Record<string, Json> = {};
    for (const field of declared.fields) {
      const value = this.state.value.get(stateKey(declared.system, field));
      if (value !== undefined) { values[field.name] = value; }
    }
    return values;
  }

  /** Read the state fields a run's fn declared, with their values now. */
  async loadState(run: RunId): Promise<void> {
    if (this.#loadingState.has(run)) { return; }
    this.#loadingState.add(run);
    try {
      const { system, fields } = await this.#deps.api.state.call({ run });
      this.#applyState(system, fields);
      const declared = new Map(this.#declared.value);
      declared.set(run, { system, fields: fields.map(({ name, type }) => ({ name, type })) });
      this.#declared.value = declared;
    } catch {
      // the renderer draws without state; events fill it in as it changes
    } finally {
      this.#loadingState.delete(run);
    }
  }

  /** Load the page before the oldest message held. */
  async loadOlder(): Promise<void> {
    const cursor = this.#cursor;
    if (cursor === undefined || this.loadingOlder.value) { return; }
    this.loadingOlder.value = true;
    try {
      const page = await this.#deps.api.messages.call({ session: this.id, limit: this.#settings.page, cursor });
      this.#flushStream();
      this.messages.value = prependPage(this.messages.value, page.items);
      this.#cursor = page.cursor;
      this.#hasOlder.value = page.cursor !== undefined;
      void this.#fetchRuns(page.items.flatMap((m) => m.runs));
      void this.loadAnswerModels();
    } catch (error) {
      this.problem.value = problemText(error, "Couldn't load older messages.");
    } finally {
      this.loadingOlder.value = false;
    }
  }

  /**
   * Read what waits on the person in this session (approvals, and questions runs asked them), so a reload or a
   * reconnect shows them again; live events keep the lists current from then on.
   */
  async loadWaiting(): Promise<void> {
    try {
      await this.#readWaiting();
    } catch {
      // the lists keep what events said
    }
  }

  async #readWaiting(): Promise<void> {
    const waiting = await this.#deps.api.waiting.call({ session: this.id });
    this.approvals.value = [...waiting.approvals].sort((a, b) => a.createdAt - b.createdAt);
    for (const approval of waiting.approvals) { this.#raisedFor(approval); }
    const me = this.#deps.me();
    this.handlers.value = this.#ask(waiting.handlers.filter((h) => 'user' in h.answerer && h.answerer.user === me));
    void this.#fetchRuns([...waiting.approvals.map((a) => a.run), ...waiting.handlers.map((h) => h.run)]);
    // a run shown waiting for approval that the hub holds no card for any more was decided elsewhere: read it again
    const asking = new Set(waiting.approvals.map((a) => a.run));
    const decided = [...this.runs.value.values()].filter((run) => run.status === 'awaiting-approval' && !asking.has(run.id)).map((run) => run.id);
    if (decided.length > 0) { void this.#fetchRuns(decided, true); }
  }

  /** Read the budgets the next turn would get. */
  /** Read who is in the chat by name; a failed read keeps what was shown. */
  async loadPeople(): Promise<void> {
    const api = this.#deps.api.sessionPeople;
    if (api === undefined) { return; }
    try {
      this.people.value = await api.call({ session: this.id });
    } catch {
      // names fall back to "Someone" until the next read
    }
  }

  /**
   * Share the chat with a person (its owner): to read it (`view`), to send in it too (`send`), or no more (`none`).
   * Answers the hub's reason when it refuses.
   */
  async share(user: ActorId, access: ChatAccess | 'none'): Promise<{ readonly ok: true } | { readonly ok: false; readonly problem: string }> {
    const api = this.#deps.api.shareSession;
    if (api === undefined) { return { ok: false, problem: 'Sharing chats is not available here.' }; }
    try {
      const session = await api.call({ session: this.id, user, access });
      this.session.value = session;
      this.#deps.changed(summaryOf(session));
      void this.loadPeople();
      return { ok: true };
    } catch (error) {
      return { ok: false, problem: problemText(error, "Couldn't change who this chat is shared with.") };
    }
  }

  /** Read the chat's whole cost from the hub; the shown total only ever goes up. */
  async loadCost(): Promise<void> {
    const api = this.#deps.api.sessionCost;
    if (api === undefined) { return; }
    try {
      const cost = await api.call({ session: this.id });
      this.cost.value = cost;
      if (cost.hidden === true) { return; }
      const highest = Math.max(SPENT_SHOWN.get(this.id) ?? 0, this.#highest.value, cost.total);
      SPENT_SHOWN.set(this.id, highest);
      this.#highest.value = highest;
    } catch {
      // the bar keeps its last reading
    }
  }

  /** Read the chat's model (status bar) and the models behind its settled answers not yet known. */
  async loadModels(): Promise<void> {
    const api = this.#deps.api.chatModel;
    if (api !== undefined) {
      try {
        this.model.value = await api.call({ session: this.id });
      } catch {
        // the bar keeps its last reading
      }
    }
    await this.loadAnswerModels();
  }

  /** Ask for the models of settled answers whose models aren't known yet (the newest first, a bounded batch). */
  async loadAnswerModels(): Promise<void> {
    const api = this.#deps.api.answerModels;
    if (api === undefined || this.model.value?.shown === false) { return; }
    const known = this.answerModels.value;
    const wanted = this.messages.value.filter((m) => m.role === 'assistant' && m.status !== 'streaming' && !known.has(m.id)).map((m) => m.id).slice(-ANSWER_MODELS_BATCH);
    if (wanted.length === 0) { return; }
    try {
      const found = await api.call({ session: this.id, messages: wanted });
      const next = new Map(this.answerModels.value);
      for (const answer of found.answers) { next.set(answer.message, answer.models); }
      // an answer the hub said nothing of (no model wrote it) is known too, so it isn't asked again
      for (const id of wanted) { if (!next.has(id)) { next.set(id, []); } }
      this.answerModels.value = next;
    } catch {
      // the tags wait for the next turn
    }
  }

  async loadLimits(): Promise<void> {
    try {
      this.limits.value = await this.#deps.api.limits.call({ session: this.id });
      this.#spentAtLimits.value = this.spent.value;
    } catch {
      // the meter keeps its last reading
    }
  }

  /** Send a message. A second send while one is in flight is refused, so a double tap sends once. */
  async send(outgoing: Outgoing, failed = "Couldn't send that. Your message is back in the box."): Promise<boolean> {
    if (this.sending.value || outgoing.parts.length === 0) { return false; }
    this.sending.value = true;
    const clientId = sendId();
    this.pending.value = { parts: outgoing.parts, at: this.#deps.clock(), clientId };
    this.problem.value = '';
    try {
      // "Wait for these": the hub holds the message until the chat's background runs have ended
      const waitFor = this.waitForBackground.value ? this.background.value.map((run) => run.id) : [];
      const sent = await this.#deps.api.send.call({
        session: this.id, parts: [...outgoing.parts], client: this.#deps.client(), clientId,
        ...(outgoing.replyTo === undefined ? {} : { replyTo: outgoing.replyTo }), ...(outgoing.replyAll === true ? { replyAll: true } : {}),
        ...(waitFor.length === 0 ? {} : { waitFor }),
      });
      this.messages.value = upsertMessage(this.messages.value, sent.message);
      this.chatSuggestions.value = [];
      this.waitForBackground.value = false;
      // a held message isn't answered yet: the thinking dots come when the hub sends it
      if (sent.message.hold?.state !== 'waiting') { this.awaiting.value = sent.turn; }
      this.#newTurn();
      this.reportPresence({ typing: false });
      return true;
    } catch (error) {
      this.problem.value = problemText(error, failed);
      return false;
    } finally {
      this.sending.value = false;
      this.pending.value = undefined;
    }
  }

  /**
   * Run a fn by hand (`!fn`); submitting its form is the approval. `rerunOf`: a card's "Run again" of that run, which
   * the hub takes as the approval when nothing about the call changed.
   */
  async invoke(fn: QualifiedName, args: Json, on?: InstanceName, rerunOf?: RunId): Promise<RunId | undefined> {
    try {
      const started = await this.#deps.api.invoke.call({ session: this.id, fn, args, ...(on === undefined ? {} : { on }), ...(rerunOf === undefined ? {} : { rerunOf }), client: this.#deps.client() });
      this.#upsertRun(this.runs.value.get(started.run) ?? emptyRun(started.run, fn));
      this.chatSuggestions.value = [];
      // no agent answers a person's own run (the hub wakes none for it), so no answer is awaited: its card shows the run
      this.#newTurn();
      void this.#fetchRuns([started.run], true);
      return started.run;
    } catch (error) {
      this.problem.value = problemText(error, "Couldn't run that.");
      return undefined;
    }
  }

  /**
   * A message held for background runs: `now` sends it without waiting any longer, `cancel` calls it off (the AI never
   * reads it). The message's own event shows the change.
   */
  async hold(turn: TurnId, action: HoldAction): Promise<boolean> {
    const api = this.#deps.api.hold;
    if (api === undefined) { return false; }
    try {
      const { released } = await api.call({ session: this.id, turn, action });
      if (released && action === 'now') { this.awaiting.value = turn; }
      return released;
    } catch (error) {
      this.problem.value = problemText(error, action === 'now' ? "Couldn't send it now." : "Couldn't cancel it.");
      return false;
    }
  }

  /** Pause, resume or cancel the turn's runs: those named, or all. The UI shows it stopping at once; events confirm. */
  async control(action: ControlAction, runs?: readonly RunId[]): Promise<boolean> {
    this.stopping.value = action !== 'resume';
    try {
      this.controls.value = await this.#deps.api.control.call({ session: this.id, action, ...(runs === undefined || runs.length === 0 ? {} : { runs: [...runs] }) });
      if (action === 'cancel') {
        this.awaiting.value = undefined;
        void this.loadWaiting();
      }
      return true;
    } catch (error) {
      this.stopping.value = false;
      this.problem.value = problemText(error, "Couldn't stop the turn.");
      return false;
    }
  }

  /** Move a run to the background so the agent stops waiting for it. */
  async toBackground(run: RunId): Promise<boolean> {
    try {
      const { accepted } = await this.#deps.api.background.call({ run });
      const known = this.runs.value.get(run);
      if (accepted && known !== undefined) { this.#upsertRun({ ...known, background: true }); }
      return accepted;
    } catch (error) {
      this.problem.value = problemText(error, "Couldn't move that to the background.");
      return false;
    }
  }

  /** Undo a turn. The hub posts a note saying what was undone. */
  async undoTurn(turn: TurnId): Promise<UndoReport | undefined> {
    try {
      const report = await this.#deps.api.undoTurn.call({ turn });
      for (const run of [...report.undone.map((u) => u.run)]) {
        const known = this.runs.value.get(run);
        if (known !== undefined) { this.#upsertRun({ ...known, status: 'undone' }); }
      }
      return report;
    } catch (error) {
      this.problem.value = problemText(error, "Couldn't undo that.");
      return undefined;
    }
  }

  /** Read what the session's controls can do now (later changes come as events). */
  async loadControls(): Promise<void> {
    try {
      this.controls.value = await this.#deps.api.controls.call({ session: this.id });
    } catch {
      // the controls fall back to what the thread can tell by itself until the next controls event
    }
  }

  /**
   * Carry on a turn where its agent stopped (Continue): the same run goes on with the conversation kept and a fresh
   * step budget. Its answer streams in as a new message.
   */
  async continueTurn(turn: TurnId): Promise<boolean> {
    try {
      await this.#deps.api.continueTurn.call({ turn });
      return true;
    } catch (error) {
      this.problem.value = problemText(error, "Couldn't continue that.");
      return false;
    }
  }

  /** Continue the last turn. */
  async continueLast(): Promise<boolean> {
    const turn = this.lastTurn.value;
    return turn === undefined ? false : this.continueTurn(turn);
  }

  /** Undo the last turn. */
  async undoLast(): Promise<UndoReport | undefined> {
    const turn = this.lastTurn.value;
    return turn === undefined ? undefined : this.undoTurn(turn);
  }

  /** The user message that started a turn. */
  turnMessage(turn: TurnId): ChatMessage | undefined {
    return this.messages.value.find((m) => m.turn === turn && m.role === 'user');
  }

  /** Undo an answer's turn (the hub puts the session back to before it) and send its message again. */
  async retry(turn: TurnId): Promise<boolean> {
    const message = this.turnMessage(turn);
    if (message === undefined) { return false; }
    const report = await this.undoTurn(turn);
    if (report === undefined) { return false; }
    await this.#reloadLatest();
    return this.send({ parts: resendParts(message.parts), replyTo: message.replyTo, replyAll: message.replyAll });
  }

  /** The turns from a message on, newest first: what editing it undoes. */
  turnsFrom(message: MessageId): TurnId[] {
    const at = this.messages.value.findIndex((m) => m.id === message);
    if (at === -1) { return []; }
    const turns: TurnId[] = [];
    for (const m of this.messages.value.slice(at)) { if (m.role !== 'note' && !this.undone.value.has(m.turn) && !turns.includes(m.turn)) { turns.push(m.turn); } }
    return turns.reverse();
  }

  /** Undo every turn from a message on (newest first), then send the edited message. */
  async editResend(message: MessageId, parts: readonly OutgoingPart[]): Promise<UndoSummary | undefined> {
    const original = this.messages.value.find((m) => m.id === message);
    if (original === undefined) { return undefined; }
    const reports: UndoReport[] = [];
    for (const turn of this.turnsFrom(message)) {
      const report = await this.undoTurn(turn);
      if (report === undefined) { return undefined; }
      reports.push(report);
    }
    await this.#reloadLatest();
    const sent = await this.send({ parts, replyTo: original.replyTo, replyAll: original.replyAll });
    return sent ? undoSummary(reports) : undefined;
  }

  /** Approve or deny a run (with the filled form of one that asks, `answer`). It leaves the queue at once; the hub's event confirms. */
  async approve(approval: ApprovalId, approve: boolean, remember: Remember, reason?: string, answer?: Json): Promise<boolean> {
    const before = this.approvals.value;
    const run = before.find((a) => a.id === approval)?.run;
    this.approvals.value = before.filter((a) => a.id !== approval);
    try {
      if (approve && run !== undefined) { this.#approved.add(run); }
      await this.#deps.api.approve.call({ approval, approve, remember, ...(reason === undefined || reason === '' ? {} : { reason }), ...(answer === undefined ? {} : { answer }) });
      return true;
    } catch (error) {
      if (run !== undefined) { this.#approved.delete(run); }
      this.approvals.value = before;
      this.problem.value = problemText(error, "Couldn't send your answer.");
      return false;
    }
  }

  /**
   * An approval heard on the person's own channel (it was answered elsewhere: the inbox, another tab, a run's details):
   * a decided one leaves the queue and its run is read again, so the chat card and pills show where the run is now,
   * never a stale "Needs approval" (Phase 1 item 3). Approvals of runs this chat doesn't hold are left alone.
   */
  heardApproval(approval: Approval): void {
    const queued = this.approvals.value.some((a) => a.id === approval.id);
    if (!queued && !this.runs.value.has(approval.run)) { return; }
    if (approval.status === 'pending') { return; }
    if (queued) { this.approvals.value = this.approvals.value.filter((a) => a.id !== approval.id); }
    void this.#fetchRuns([approval.run], true);
  }

  /**
   * The person's questions to show: a yes-or-no question from a run they approved is answered yes instead (approving
   * a run is saying yes to running it, so no second "Run" button follows).
   */
  #ask(calls: readonly HandlerCall[]): HandlerCall[] {
    const shown: HandlerCall[] = [];
    for (const call of calls) {
      if (this.#approved.has(call.run) && isConfirm(call)) { void this.answer(call.id, true); } else { shown.push(call); }
    }
    return shown;
  }

  /**
   * Approve or deny several waiting runs at once (the tray picks which: Deny all takes every one, Approve all only those
   * without a preview). An answer is remembered only for the runs whose answer may be.
   */
  async approveAll(ids: readonly ApprovalId[], approve: boolean, remember: Remember): Promise<boolean> {
    const chosen = this.approvals.value.filter((a) => ids.includes(a.id));
    const results = await Promise.all(chosen.map((a) => this.approve(a.id, approve, isRememberable(a) ? remember : 'once')));
    return results.every(Boolean);
  }

  /** Raise a used-up budget by `by` (USD) so the run waiting on it goes on; the card goes once it is saved. */
  async raiseBudget(ask: BudgetAsk, by: number): Promise<boolean> {
    const { setBy: _, ...rule } = ask.budget;
    try {
      await this.#deps.api.setBudget.call({ ...rule, maxCost: rule.maxCost + by });
      this.leaveBudget(ask);
      return true;
    } catch (error) {
      this.problem.value = problemText(error, "Couldn't raise the budget.");
      return false;
    }
  }

  /** Leave a used-up budget as it is: the card goes; the run keeps waiting until someone raises it or its window frees up. */
  leaveBudget(ask: BudgetAsk): void {
    this.budgets.value = this.budgets.value.filter((b) => b.budget.id !== ask.budget.id);
  }

  /** Answer a handler a run asked the person for. */
  async answer(call: HandlerCallId, value: Json): Promise<boolean> {
    const before = this.handlers.value;
    this.handlers.value = before.filter((h) => h.id !== call);
    try {
      await this.#deps.api.answer.call({ call, value });
      return true;
    } catch (error) {
      this.handlers.value = before;
      this.problem.value = problemText(error, "Couldn't send your answer.");
      return false;
    }
  }

  /** Submit a run's form. Its delivery's state shows live. */
  async submit(run: RunId, value: Json): Promise<DeliveryId | undefined> {
    try {
      return (await this.#deps.api.submit.call({ run, value })).delivery;
    } catch (error) {
      this.problem.value = problemText(error, "Couldn't submit that.");
      return undefined;
    }
  }

  /** Send a renderer's action to its system. */
  async act(system: SystemName, action: string, input: Json, run?: RunId): Promise<DeliveryId> {
    const { delivery } = await this.#deps.api.act.call({ session: this.id, system, action, input, client: this.#deps.client(), ...(run === undefined ? {} : { run }) });
    return delivery;
  }

  /** Follow a delivery: `status` on every change; resolves with its result when done, rejects when it fails or expires. */
  follow(delivery: DeliveryId, status: (status: DeliveryView['status']) => void): Promise<Json> {
    return new Promise((resolve, reject) => {
      const follower: Follower = { status, resolve, reject };
      const known = this.deliveries.value.get(delivery);
      if (known !== undefined && this.#settle(known, follower)) { return; }
      this.#followers.set(delivery, [...(this.#followers.get(delivery) ?? []), follower]);
    });
  }

  /** Read the chat's compactions and settings; a failure keeps what was shown (the thread draws no lines without them). */
  async loadCompactions(): Promise<void> {
    try {
      this.compaction.value = await this.#deps.api.compactions.call({ session: this.id });
    } catch {
      // the lines and Compact now wait for the next read
    }
  }

  /** A compaction started, finished, failed or was undone: its line follows, and the sizes are read again once it settles. */
  #onCompaction(compaction: Compaction): void {
    const view = this.compaction.value;
    if (view !== undefined) {
      const known = view.compactions.some((c) => c.id === compaction.id);
      this.compaction.value = { ...view, compactions: known ? view.compactions.map((c) => (c.id === compaction.id ? compaction : c)) : [...view.compactions, compaction] };
    }
    if (compaction.status !== 'running' || view === undefined) { void this.loadCompactions(); }
  }

  /** Compact the chat now (Compact now). */
  compactNow(): Promise<CompactionOutcome> {
    return this.#compacting(() => this.#deps.api.compact.call({ session: this.id }), "Couldn't compact this chat.");
  }

  /** Whether switching to a model would compact the chat first, with its size, the new window and the cost. */
  async checkSwitch(model: ModelChoice): Promise<CompactionCheck | undefined> {
    try {
      return await this.#deps.api.compactionCheck.call({ session: this.id, model });
    } catch {
      return undefined;
    }
  }

  /** Compact the chat with its current model, then switch it to `model` (the hub sets it once the compaction is done). */
  async compactAndSwitch(model: ModelChoice): Promise<CompactionOutcome> {
    const outcome = await this.#compacting(() => this.#deps.api.compact.call({ session: this.id, switchTo: model }), "Couldn't compact this chat before switching.");
    if (outcome.ok) {
      try {
        const session = await this.#deps.api.session.call({ session: this.id });
        this.session.value = session;
        this.#deps.changed(summaryOf(session));
      } catch {
        // the session event brings it
      }
    }
    return outcome;
  }

  /** Undo the compaction in force: the model reads the full messages again. */
  undoCompaction(compaction: Compaction['id']): Promise<CompactionOutcome> {
    return this.#compacting(() => this.#deps.api.undoCompaction.call({ compaction }), "Couldn't undo the compaction.");
  }

  /** This chat's own compaction settings; `null` goes back to the person's, the admin's or the hub's. */
  async setCompactionSettings(settings: CompactionSettings | null): Promise<boolean> {
    const done = await this.update({ compactionSettings: settings });
    if (done) { await this.loadCompactions(); }
    return done;
  }

  async #compacting(call: () => Promise<Compaction>, fallback: string): Promise<CompactionOutcome> {
    this.compacting.value = true;
    try {
      const compaction = await call();
      this.#onCompaction(compaction);
      return compaction.status === 'failed' ? { ok: false, problem: compaction.error ?? fallback } : { ok: true, compaction };
    } catch (error) {
      return { ok: false, problem: problemText(error, fallback) };
    } finally {
      this.compacting.value = false;
    }
  }

  /** Change the session (title, systems, agent, priority, notify, archived): any field `updateSession` takes. */
  async update(body: Omit<BodyOf<'updateSession'>, 'session'>): Promise<boolean> {
    try {
      const session = await this.#deps.api.updateSession.call({ session: this.id, ...body });
      this.session.value = session;
      this.#deps.changed(summaryOf(session));
      if (body.priority !== undefined) { void this.loadLimits(); }
      if ('model' in body || body.agent !== undefined) { void this.loadModels(); }
      return true;
    } catch (error) {
      this.problem.value = problemText(error, "Couldn't change this chat.");
      return false;
    }
  }

  /**
   * Report typing to the hub, with whether the person is looking (the page is visible while this thread is open). At
   * most every `presenceEvery` ms while typing; a change of either is sent at once.
   */
  reportPresence(state: { typing: boolean }): void {
    const focused = (this.#deps.looking ?? pageVisibility).now();
    const changed = state.typing !== this.#typing || focused !== this.#focused;
    if (!changed && (!state.typing || this.#deps.clock() - this.#lastPresence < this.#settings.presenceEvery)) { return; }
    this.#sendPresence(state.typing, focused);
  }

  #sendPresence(typing: boolean, focused: boolean): void {
    this.#typing = typing;
    this.#focused = focused;
    this.#lastPresence = this.#deps.clock();
    void this.#deps.api.presence.call({ session: this.id, typing, focused }).catch(() => undefined);
  }

  /** A message's cites: its own once it settled, else those streamed so far. */
  citesOf(message: Pick<ChatMessage, 'id' | 'citations'>): readonly (Citation | StreamedCite)[] {
    return message.citations ?? this.liveCites.value.get(message.id) ?? [];
  }

  /** An answer's segments in the order they streamed, when it was seen streaming here. */
  liveOf(message: Pick<ChatMessage, 'id'>): readonly AnswerSegment[] | undefined {
    // read through the message's own cell: what draws one answer isn't redrawn by words streaming into another
    let cell = this.#liveCells.get(message.id);
    if (cell === undefined) {
      // read untracked (`#liveNow`): the reader follows its own cell, never the whole map
      cell = shallowRef(this.#liveNow.get(message.id));
      this.#liveCells.set(message.id, cell);
    }
    return cell.value;
  }

  /** Replace the live segments, and update the cells of the answers whose segments changed. */
  #setLive(next: ReadonlyMap<MessageId, readonly AnswerSegment[]>): void {
    const before = this.#liveNow;
    this.#liveNow = next;
    this.live.value = next;
    for (const [id, cell] of this.#liveCells) {
      if (before.get(id) !== next.get(id)) { cell.value = next.get(id); }
    }
  }

  /**
   * The runs a message made, in call order, as they show (see `shown`). A run not read yet is read now (any message
   * on screen, however far back), and shows once it is.
   */
  runsOf(message: Pick<ChatMessage, 'runs'>): RunView[] {
    const missing = message.runs.filter((id) => !this.runs.value.has(id));
    if (missing.length > 0) { void this.#fetchRuns(missing); }
    return message.runs.flatMap((id) => {
      const run = this.runs.value.get(id);
      return run === undefined ? [] : [this.shown(run)];
    });
  }

  /** A run as the thread shows it: `asking` while one of its handlers waits on the person's answer. */
  shown(run: RunView): RunView {
    const asking = this.handlers.value.some((h) => h.run === run.id);
    return asking === (run.asking === true) ? run : { ...run, asking };
  }

  /** Fetch a run's record (when it isn't known, or `again`). */
  async ensureRun(run: RunId, again = false): Promise<void> {
    await this.#fetchRuns([run], again);
  }

  async #reloadLatest(): Promise<void> {
    try {
      const page = await this.#deps.api.messages.call({ session: this.id, limit: this.#settings.page });
      this.#flushStream();
      this.messages.value = [...page.items].reverse();
      this.#cursor = page.cursor;
      this.#hasOlder.value = page.cursor !== undefined;
    } catch {
      // the events that follow keep the thread current
    }
  }

  /** Read runs' records. `strict` throws when one can't be read (a catch-up tries again); otherwise it keeps what its events said. */
  async #fetchRuns(ids: readonly RunId[], again = false, strict = false): Promise<void> {
    const wanted = [...new Set(ids)].filter((id) => !this.#fetching.has(id) && (again || this.runs.value.get(id)?.createdAt === undefined));
    const failures: unknown[] = [];
    await Promise.all(wanted.map(async (id) => {
      this.#fetching.add(id);
      try {
        const record = await this.#deps.api.run.call({ run: id });
        this.#upsertRun(mergeRecord(this.runs.value.get(id), record));
      } catch (error) {
        failures.push(error);
      } finally {
        this.#fetching.delete(id);
      }
    }));
    if (strict && failures.length > 0) { throw failures[0]; }
  }

  #upsertRun(run: RunView): void {
    const runs = new Map(this.runs.value);
    // a run waiting for approval counts its wait from its card, and says the time its turn has left (Phase 1 item 7b)
    const raised = this.#raised.get(run.id);
    runs.set(run.id, raised === undefined || run.status !== 'awaiting-approval' ? run : { ...run, raisedAt: raised.at, ...(raised.left === undefined ? {} : { timeLeft: raised.left }) });
    this.runs.value = runs;
  }

  /** Remember when a run's approval card was raised (and its turn's time left), and show it on the run. */
  #raisedFor(approval: Approval): void {
    this.#raised.set(approval.run, { at: approval.createdAt, ...(approval.timeLeft === undefined ? {} : { left: approval.timeLeft }) });
    const known = this.runs.value.get(approval.run);
    if (known !== undefined) { this.#upsertRun(known); }
  }

  #settle(delivery: DeliveryView, follower: Follower): boolean {
    follower.status(delivery.status);
    if (delivery.status === 'done') { follower.resolve(delivery.result ?? null); return true; }
    if (delivery.status === 'failed' || delivery.status === 'expired') {
      follower.reject(new Error(delivery.error?.message ?? (delivery.status === 'expired' ? 'It expired before the system came online.' : 'It failed.')));
      return true;
    }
    return false;
  }

  #onEvent(event: SessionEvent): void {
    if (event.type === 'token' || event.type === 'reasoning') {
      this.#buffer(event.message, event.type === 'token' ? 'text' : 'reasoning', event.text);
      return;
    }
    // anything else comes after the words streamed before it: they are drawn first, so the order holds
    this.#flushStream();
    switch (event.type) {
      case 'message': {
        const buffered = this.#pendingTokens.get(event.message.id);
        this.#pendingTokens.delete(event.message.id);
        const message = buffered !== undefined && event.message.status === 'streaming' ? appendToken(event.message, buffered) : event.message;
        this.#liveRuns(message);
        // someone said something new: what was suggested before it no longer follows
        if (message.role === 'user' && !this.messages.value.some((m) => m.id === message.id)) { this.chatSuggestions.value = []; }
        // a held message the hub just sent on: its answer is on its way
        if (message.hold?.state === 'sent' && this.messages.value.some((m) => m.id === message.id && m.hold?.state === 'waiting')) { this.awaiting.value = message.turn; }
        this.messages.value = upsertMessage(this.messages.value, message);
        // the echo of this browser's own send: the real message takes the shown-at-once copy's place, in the same tick
        if (event.clientId !== undefined && this.pending.value?.clientId === event.clientId) { this.pending.value = undefined; }
        if (message.role === 'assistant' && message.turn === this.awaiting.value) { this.awaiting.value = undefined; }
        void this.#fetchRuns(message.runs);
        return;
      }
      case 'cite': {
        const cites = new Map(this.liveCites.value);
        cites.set(event.message, [...(cites.get(event.message) ?? []).filter((c) => c.index !== event.cite.index), event.cite]);
        this.liveCites.value = cites;
        return;
      }
      case 'run': {
        const known = this.runs.value.get(event.run) ?? emptyRun(event.run, event.fn);
        this.#upsertRun(applyRunUpdate(known, event.update, this.#deps.clock()));
        // a run seen for the first time, or just settled, is read whole: its args, then its outcome; a finished run whose
        // saved result changed (a plan answered on its card) is read again, so its card shows the result as it is now
        const settled = event.update.type === 'status' && isSettled(event.update.status);
        const changed = event.update.type === 'result';
        if (known.createdAt === undefined || settled || changed) { void this.#fetchRuns([event.run], settled || changed); }
        // spend moved: the whole-chat total is read again (its caller waits for a pause in the updates)
        if (settled || event.update.type === 'cost') { void this.loadCost(); }
        // a run that settles, or spends again, isn't waiting on its budget any more
        if (settled || event.update.type === 'cost') { this.#dropWaiting(event.run); }
        if (event.update.type === 'status' && isActive(event.update.status)) { this.awaiting.value = undefined; }
        return;
      }
      case 'controls': this.controls.value = event.controls; this.stopping.value = false; return;
      case 'approval': {
        const others = this.approvals.value.filter((a) => a.id !== event.approval.id);
        this.approvals.value = event.approval.status === 'pending' ? [...others, event.approval].sort((a, b) => a.createdAt - b.createdAt) : others;
        // decided (here, in the Inbox, by someone else): its run moves on; read it, in case its own event is missed
        if (event.approval.status !== 'pending' && this.runs.value.get(event.approval.run)?.status === 'awaiting-approval') { void this.#fetchRuns([event.approval.run], true); }
        if (event.approval.status === 'pending') { this.#raisedFor(event.approval); }
        // edited by its approver: the run's args changed, so its card reads them again
        if (event.approval.edited !== undefined) { void this.#fetchRuns([event.approval.run], true); }
        return;
      }
      case 'handler': {
        const others = this.handlers.value.filter((h) => h.id !== event.call.id);
        const mine = 'user' in event.call.answerer && event.call.answerer.user === this.#deps.me();
        this.handlers.value = event.call.status === 'pending' && mine ? [...others, ...this.#ask([event.call])] : others;
        return;
      }
      case 'delivery': {
        const deliveries = new Map(this.deliveries.value);
        deliveries.set(event.delivery.id, event.delivery);
        this.deliveries.value = deliveries;
        const followers = this.#followers.get(event.delivery.id) ?? [];
        const waiting = followers.filter((f) => !this.#settle(event.delivery, f));
        if (waiting.length === 0) { this.#followers.delete(event.delivery.id); } else { this.#followers.set(event.delivery.id, waiting); }
        return;
      }
      case 'budget': {
        const { type: _, ...ask } = event;
        this.budgets.value = [...this.budgets.value.filter((b) => b.budget.id !== ask.budget.id), ask];
        return;
      }
      case 'presence': this.#onPresence(event.presence); return;
      // an A/B compare follows itself (`CompareStore`); its user message says it is compared, and a chosen answer comes as messages
      case 'compare': return;
      case 'compaction': this.#onCompaction(event.compaction); return;
      case 'chat-suggestions': if (this.#followsNewest(event)) { this.chatSuggestions.value = event.texts; } return;
      case 'state': this.#applyState(event.system, event.fields); return;
      case 'session': {
        const current = this.session.value;
        if (current !== undefined) { this.session.value = { ...current, ...event.session }; }
        // someone joined or left, or what they may do changed: read the names again
        if (current !== undefined && peopleKey(current.participants) !== peopleKey(event.session.participants)) { void this.loadPeople(); }
        if (event.session.status === 'idle') {
          this.awaiting.value = undefined;
          this.stopping.value = false;
          void this.loadLimits();
          void this.loadCost();
          void this.loadModels();
        }
        this.#deps.changed(event.session);
        return;
      }
    }
  }

  #applyState(system: SystemName, fields: readonly StateFieldValue[]): void {
    const state = new Map(this.state.value);
    for (const field of fields) {
      const key = stateKey(system, field);
      if (field.value === undefined) { state.delete(key); } else { state.set(key, field.value); }
    }
    this.state.value = state;
  }

  /**
   * A turn started: the controls the hub last sent were for the turn before (the hub sends them again as its runs
   * start and settle), so Stop offers Cancel until it says what this one allows.
   */
  #newTurn(): void {
    this.controls.value = undefined;
    this.stopping.value = false;
  }

  /** A settled run waits on no one: its approval and questions go, even if their own events were missed. */
  #dropWaiting(run: RunId): void {
    if (this.approvals.value.some((a) => a.run === run)) { this.approvals.value = this.approvals.value.filter((a) => a.run !== run); }
    if (this.handlers.value.some((h) => h.run === run)) { this.handlers.value = this.handlers.value.filter((h) => h.run !== run); }
    if (this.budgets.value.some((b) => b.run === run)) { this.budgets.value = this.budgets.value.filter((b) => b.run !== run); }
  }

  /**
   * Add what streamed into an answer to its live segments. The first piece seen starts from what the message held
   * already (a chat opened mid-answer), so nothing streamed before is lost.
   */
  #stream(id: MessageId, next: AnswerSegment): void {
    const held = this.messages.value.find((m) => m.id === id);
    const before = this.live.value.get(id) ?? (held === undefined ? [] : storedSegments(held));
    const live = new Map(this.live.value);
    live.set(id, addSegment(before, next));
    this.#setLive(live);
  }

  /** Hold streamed words or reasoning until the next frame; pieces in a row of one answer and kind join into one. */
  #buffer(message: MessageId, kind: Streamed['kind'], text: string): void {
    const last = this.#streamed.at(-1);
    if (last?.message === message && last.kind === kind) { last.text += text; } else { this.#streamed.push({ message, kind, text }); }
    if (this.#cancelFrame !== undefined) { return; }
    let drawn = false;
    const cancel = (this.#deps.frame ?? nextFrame)(() => { drawn = true; this.#flushStream(); });
    // a scheduler that draws at once (tests) leaves nothing to call off
    if (!drawn) { this.#cancelFrame = cancel; }
  }

  /**
   * Draw what streamed since the last frame, in one go: one new list of messages and one new map of live segments for
   * the whole batch, however many tokens it holds.
   */
  #flushStream(): void {
    this.#cancelFrame?.();
    this.#cancelFrame = undefined;
    const batch = this.#streamed;
    if (batch.length === 0) { return; }
    this.#streamed = [];
    const held = this.messages.value;
    const index = new Map(held.map((m, i) => [m.id, i]));
    let messages: ChatMessage[] | undefined;
    const live = new Map(this.live.value);
    let answered = false;
    for (const piece of batch) {
      const at = index.get(piece.message);
      const current = at === undefined ? undefined : (messages ?? held)[at];
      const before = live.get(piece.message) ?? (current === undefined ? [] : storedSegments(current));
      live.set(piece.message, addSegment(before, { kind: piece.kind, text: piece.text }));
      if (piece.kind === 'reasoning') { continue; }
      if (current === undefined || at === undefined) {
        // words for an answer not here yet: kept until its message comes
        this.#pendingTokens.set(piece.message, (this.#pendingTokens.get(piece.message) ?? '') + piece.text);
        continue;
      }
      messages ??= [...held];
      messages[at] = appendToken(current, piece.text);
      if (current.turn === this.awaiting.value) { answered = true; }
    }
    this.#setLive(live);
    if (messages !== undefined) { this.messages.value = messages; }
    if (answered) { this.awaiting.value = undefined; }
  }

  /**
   * The runs a streaming answer started since it was last seen, after what streamed before them. Before anything
   * streamed, the message's stored order stands (its runs first), so there is nothing to note.
   */
  #liveRuns(message: ChatMessage): void {
    const known = this.live.value.get(message.id);
    if (known === undefined || message.role !== 'assistant') { return; }
    if (message.status !== 'streaming') {
      const live = new Map(this.live.value);
      live.set(message.id, settleSegments(known, message));
      this.#setLive(live);
      return;
    }
    const placed = new Set(known.flatMap((segment) => (segment.kind === 'runs' ? segment.runs : [])));
    const fresh = message.runs.filter((run) => !placed.has(run));
    if (fresh.length > 0) { this.#stream(message.id, { kind: 'runs', runs: fresh }); }
  }

  #onPresence(presence: Presence): void {
    this.presence.value = [...this.presence.value.filter((p) => p.user !== presence.user), presence];
    clearTimeout(this.#typingTimers.get(presence.user));
    if (!presence.typing) { return; }
    this.#typingTimers.set(presence.user, setTimeout(() => {
      this.presence.value = this.presence.value.map((p) => (p.user === presence.user ? { ...p, typing: false } : p));
    }, this.#settings.typingFor));
  }
}

/** A message's words, to tell which copy has more of them. */
function textOf(message: ChatMessage): string {
  return message.parts.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

/** Who is in a chat and as what, as one string to compare. */
function peopleKey(participants: Session['participants']): string {
  return participants.map((p) => `${p.actor}:${p.role}`).sort().join(',');
}

/** A fresh id for one send (`PendingSend.clientId`): random, so two tabs never share one. */
function sendId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
