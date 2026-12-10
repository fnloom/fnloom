/**
 * Chats messaging chats (`hub/chats_list`, `hub/chat_send`, `core/chat-messages.ts`).
 *
 * **Listing.** The chats a person can see, as `sessions.list` finds them (their own, and those shared with them), with
 * their subagents' hidden chats too (never an A/B compare's fork), newest activity first. Each gets its status worked
 * out from its runs: an approval or a question waiting on a person (and since when), a pause, work going on; or, when
 * nothing is going on, how its last work ended (a limit, an error, a person's stop) or idle. Filters by status and
 * name words are applied as the chats are read, so a page is `limit` matches from `offset`, read in store pages up to
 * a bound (`SCAN_MAX`).
 *
 * **Sending.** A message reaches the chat as early as it can, as a user message marked as received
 * (`ChatMessage.received`): a chat whose agent works takes it into its turn (`TurnService.send` joins it, read at the
 * agent's next step); an idle chat starts a turn with it; a working subagent reads it at its next step; a stopped
 * subagent is carried on with it as what to do next (a `hub/subagent` call with `resume`, made in the background under
 * the call that started it, as the person's Continue is: its answer goes back to that chat). Only chats the sending
 * chat's person may send in are reached: their own, or one shared with them to send; never a chat shared to read.
 */
import {
  ACTIVE_RUN_STATUSES, CHATS_LIST_LIMIT, durationWords, fnLabel, isSettled, Json, limitWords, mintId, SUBAGENT_FN, SUBAGENT_KEY, SubagentArgs, RunId, SessionId,
  type ActorId, type ChatDelivery, type ChatSendArgs, type ChatSendResult, type ChatsListArgs, type ChatsListPage, type ChatStopped, type ChatWaiting, type ClientInfo, type FnError,
  type ListedChat, type ListedChatStatus, type QualifiedName, type ReceivedFrom, type Run, type Session,
} from '@fnloom/core';
import type { HubStore } from '../store/index.ts';
import { selectOf } from '../store/index.ts';
import { allRows } from '../store/rows.ts';
import { participantOf } from './support.ts';
import { AGENT_KIND } from '../execution/index.ts';
import { isSubagentAgent } from '../execution/runs.ts';
import type { TurnService } from './index.ts';
import type { RunService } from '../execution/index.ts';

/** The most chats one listing reads before it stops (and says so). */
export const SCAN_MAX = 1_000;
/** How many chats are read from the store at a time. */
const SCAN_PAGE = 100;

/** A listed chat's status and what goes with it. */
interface StatusOf {
  readonly status: ListedChatStatus;
  readonly waiting?: ChatWaiting;
  readonly stopped?: ChatStopped;
}

/** Whether a session is an A/B compare's fork (never listed: it is part of its chat). A subagent's chat has `forkOf` too. */
function isCompareFork(session: Session): boolean {
  return session.subagentOf === undefined && (session.fork !== undefined || session.forkOf !== undefined);
}

/** Whether a chat's name has every word of `text` (any case). */
function nameHas(title: string, text: string | undefined): boolean {
  if (text === undefined) return true;
  const name = title.toLowerCase();
  return text.toLowerCase().split(/\s+/).filter((word) => word !== '').every((word) => name.includes(word));
}

/** Whether a person may send in a chat: it is theirs, or shared with them to send (a subagent's chat is its person's only). */
export function maySend(session: Session, person: ActorId): boolean {
  if (session.owner === person) return true;
  if (session.subagent !== undefined) return false;
  const role = participantOf(session, person)?.role;
  return role === 'member';
}

/** Whether a person may see a chat: it is theirs, or shared with them (a subagent's chat is its person's only). */
export function maySee(session: Session, person: ActorId): boolean {
  if (session.owner === person) return true;
  if (session.subagent !== undefined) return false;
  const role = participantOf(session, person)?.role;
  return role === 'member' || role === 'viewer';
}

/** How a failed or cancelled run ended, as a stop. */
function stopOf(status: Run['status'], error: FnError | undefined): ChatStopped | undefined {
  if (status === 'cancelled') return { why: 'cancelled', reason: error?.message ?? 'A person stopped it.' };
  if (status !== 'failed') return undefined;
  if (error?.limit !== undefined) return { why: 'limit', reason: `It reached its ${limitWords(error.limit)}.` };
  return { why: 'error', reason: error?.message ?? 'It failed.' };
}

/** A settled run's error, when it has one. */
function errorOf(run: Run): FnError | undefined {
  const outcome = run.outcome;
  if (outcome === undefined || outcome.status === 'done') return undefined;
  return 'error' in outcome ? outcome.error : undefined;
}

/**
 * A chat's status: waiting on a person (an approval or a question its runs wait on, the oldest), paused, running; or,
 * with nothing going on, how its last work ended (a subagent's last agent run, a chat's last turn) or idle.
 */
export async function chatStatus(store: HubStore, session: Session, now: number): Promise<StatusOf> {
  const active = await allRows(store.table('runs'), { where: { session: session.id, status: { in: [...ACTIVE_RUN_STATUSES] } } });
  if (active.length > 0) return activeStatus(store, active, now);
  return endedChat(store, session);
}

/** How work going on stands: waiting on a person (an approval or a question one of the runs waits on, the oldest), paused or running. */
async function activeStatus(store: HubStore, active: readonly Run[], now: number): Promise<StatusOf> {
  const ids = active.map((run) => run.id);
  const [approval, question] = await Promise.all([
    store.table('approvals').find({ where: { run: { in: ids }, status: 'pending' }, order: [['createdAt', 'asc']], limit: 1 }),
    store.table('handlerCalls').find({ where: { run: { in: ids }, status: 'pending' }, order: [['createdAt', 'asc']], limit: 1 }),
  ]);
  const a = approval.items[0];
  const q = question.items[0];
  const first = a !== undefined && (q === undefined || a.createdAt <= q.createdAt) ? { on: 'approval' as const, since: a.createdAt, fn: a.fn }
    : q !== undefined ? { on: 'question' as const, since: q.createdAt, fn: active.find((run) => run.id === q.run)?.fn } : undefined;
  if (first !== undefined) {
    return { status: 'waiting', waiting: { on: first.on, since: first.since, for: durationWords(Math.max(0, now - first.since)), ...(first.fn === undefined ? {} : { fn: first.fn }) } };
  }
  if (active.every((run) => run.status === 'paused')) return { status: 'paused' };
  return { status: 'running' };
}

/** A chat with nothing going on: how its last work ended (a subagent's last agent run, a chat's last turn), or idle. */
async function endedChat(store: HubStore, session: Session): Promise<StatusOf> {
  if (session.status === 'paused') return { status: 'paused' };
  if (session.subagent !== undefined) {
    const last = (await store.table('runs').find({ where: { session: session.id, key: SUBAGENT_KEY }, order: [['createdAt', 'desc']], limit: 1 })).items[0];
    const stopped = last === undefined ? undefined : stopOf(last.status, errorOf(last));
    return stopped === undefined ? { status: 'idle' } : { status: 'stopped', stopped };
  }
  const turn = (await store.table('turns').find({ where: { session: session.id }, order: [['createdAt', 'desc']], limit: 1 })).items[0];
  if (turn === undefined || (turn.status !== 'failed' && turn.status !== 'cancelled')) return { status: 'idle' };
  const root = turn.root === undefined ? undefined : await store.table('runs').get(turn.root);
  const stopped = stopOf(turn.status, root === undefined ? undefined : errorOf(root));
  return stopped === undefined ? { status: 'idle' } : { status: 'stopped', stopped };
}

/** Why a model loop that isn't a chat can't take a message. */
export const NOT_A_CHAT = 'It isn\'t a chat: it works from its own input and has no conversation a message could join, so nothing can be sent to it.';

/** Whether an agent run is a model loop outside any chat: not a chat's own agent, nor a subagent's (those are listed as their chats). */
export function isLoopRun(run: Pick<Run, 'kind' | 'session' | 'parent' | 'key'>): boolean {
  if (run.kind !== AGENT_KIND) return false;
  if (isSubagentAgent(run)) return false;
  return run.session === undefined || run.parent !== undefined;
}

/** A model loop's kind: called by another run (a saved llm fn), or started on its own. */
function loopKind(run: Pick<Run, 'parent'>): 'llm_fn' | 'agent_run' {
  return run.parent === undefined ? 'agent_run' : 'llm_fn';
}

/** When something last happened in a run. */
function runActivity(run: Pick<Run, 'createdAt' | 'startedAt' | 'endedAt'>): number {
  return run.endedAt ?? run.startedAt ?? run.createdAt;
}

/**
 * A model loop's status: work going on as a chat's (its own approval or one of its calls'), else how it ended:
 * stopped (a limit, an error, refused input, cancelled) or done.
 */
export async function loopStatus(store: HubStore, run: Run, now: number): Promise<StatusOf> {
  if (!isSettled(run.status)) {
    const calls = await allRows(store.table('runs'), { where: { parent: run.id, status: { in: [...ACTIVE_RUN_STATUSES] } } });
    return activeStatus(store, [run, ...calls], now);
  }
  if (run.status === 'invalid-input') return { status: 'stopped', stopped: { why: 'error', reason: 'Its input was refused.' } };
  const stopped = stopOf(run.status, errorOf(run));
  return stopped === undefined ? { status: 'done' } : { status: 'stopped', stopped };
}

/** One instance the list may show: a chat (or subagent's chat) or a model loop, with when it was last active. */
type Candidate = { readonly at: number; readonly session: Session; readonly self: boolean } | { readonly at: number; readonly run: Run };

/**
 * The chats and model loops a person can see, newest activity first, filtered and paged (`hub/chats_list`). Each
 * source is read up to `SCAN_MAX` of its most recent; filters by kind, name and self are applied as they are read, by
 * status only for the ones it decides on.
 */
export async function listChats(
  store: HubStore, at: { readonly viewer: ActorId; readonly self?: SessionId | undefined; readonly now: number }, args: ChatsListArgs,
): Promise<ChatsListPage> {
  const limit = args.limit ?? CHATS_LIST_LIMIT;
  const offset = args.offset ?? 0;
  const wanted = args.status === undefined ? undefined : new Set<ListedChatStatus>(args.status);
  const candidates: Candidate[] = [];
  let cut = false;
  if (args.kind === undefined || args.kind === 'chat' || args.kind === 'subagent') {
    const kind = args.kind === 'chat' ? { subagentOf: { exists: false } } : args.kind === 'subagent' ? { subagentOf: { exists: true } } : {};
    let cursor: string | undefined;
    let scanned = 0;
    do {
      const page = await store.table('sessions').find({
        where: { archived: false, ...kind, $or: [{ owner: at.viewer }, { id: selectOf('sessionShares', 'session', { user: at.viewer }) }] },
        order: [['updatedAt', 'desc']], limit: SCAN_PAGE, ...(cursor === undefined ? {} : { cursor }),
      });
      for (const session of page.items) {
        scanned++;
        if (isCompareFork(session) || !maySee(session, at.viewer)) continue;
        const self = session.id === at.self;
        if (self && args.includeSelf !== true) continue;
        if (!nameHas(session.title, args.text)) continue;
        candidates.push({ at: session.updatedAt, session, self });
      }
      cursor = page.cursor;
    } while (cursor !== undefined && scanned < SCAN_MAX);
    cut ||= cursor !== undefined;
  }
  if (args.kind === undefined || args.kind === 'llm_fn' || args.kind === 'agent_run') {
    let cursor: string | undefined;
    let scanned = 0;
    do {
      const page = await store.table('runs').find({ where: { kind: AGENT_KIND, actor: at.viewer }, order: [['createdAt', 'desc']], limit: SCAN_PAGE, ...(cursor === undefined ? {} : { cursor }) });
      for (const run of page.items) {
        scanned++;
        if (!isLoopRun(run) || (args.kind !== undefined && loopKind(run) !== args.kind)) continue;
        if (!nameHas(fnLabel(run.fn), args.text)) continue;
        candidates.push({ at: runActivity(run), run });
      }
      cursor = page.cursor;
    } while (cursor !== undefined && scanned < SCAN_MAX);
    cut ||= cursor !== undefined;
  }
  candidates.sort((a, b) => b.at - a.at);
  const chats: ListedChat[] = [];
  const names = new Map<string, string>();
  let matched = 0;
  let more = false;
  for (const candidate of candidates) {
    // the status is worked out only for the ones it decides on or that are shown
    const shown = matched >= offset;
    const status = wanted !== undefined || shown ? await statusOf(store, candidate, at.now) : undefined;
    if (wanted !== undefined && status !== undefined && !wanted.has(status.status)) continue;
    if (!shown) { matched++; continue; }
    if (chats.length === limit) { more = true; break; }
    matched++;
    const known = status ?? await statusOf(store, candidate, at.now);
    chats.push('session' in candidate
      ? await listed(store, candidate.session, { ...at, status: known, self: candidate.self, names })
      : await listedLoop(store, candidate.run, { now: at.now, status: known }));
  }
  return {
    chats, ...(more || cut ? { next: offset + chats.length } : {}),
    ...(cut && !more ? { note: `Only the ${String(SCAN_MAX)} most recent chats and ${String(SCAN_MAX)} most recent model runs were looked through: narrow it with \`status\`, \`kind\` or \`text\`.` } : {}),
  };
}

/** A candidate's status. */
function statusOf(store: HubStore, candidate: Candidate, now: number): Promise<StatusOf> {
  return 'session' in candidate ? chatStatus(store, candidate.session, now) : loopStatus(store, candidate.run, now);
}

/** One chat as the list gives it. */
async function listed(
  store: HubStore, session: Session, at: { readonly viewer: ActorId; readonly now: number; readonly status: StatusOf; readonly self: boolean; readonly names: Map<string, string> },
): Promise<ListedChat> {
  const parentKey = session.subagent?.chat;
  const parent = parentKey === undefined ? undefined : await store.table('sessions').get(parentKey);
  const owner = session.owner === at.viewer ? undefined : await nameOf(store, session.owner, at.names);
  const canSend = maySend(session, at.viewer) && !at.self;
  return {
    key: session.id, name: session.title, kind: session.subagent === undefined ? 'chat' : 'subagent', status: at.status.status,
    ...(at.status.waiting === undefined ? {} : { waiting: at.status.waiting }), ...(at.status.stopped === undefined ? {} : { stopped: at.status.stopped }),
    lastActivity: session.updatedAt, ago: `${durationWords(Math.max(0, at.now - session.updatedAt))} ago`,
    ...(parent === undefined ? {} : { parent: { key: parent.id, name: parent.title } }),
    ...(owner === undefined ? {} : { owner }),
    canSend,
    ...(canSend ? {} : { cantSend: at.self ? 'It is the chat you are in.' : 'It is shared with the person to read only.' }),
    ...(at.self ? { self: true as const } : {}),
  };
}

/** One model loop that isn't a chat, as the list gives it: never sendable. */
async function listedLoop(store: HubStore, run: Run, at: { readonly now: number; readonly status: StatusOf }): Promise<ListedChat> {
  const chat = run.session === undefined ? undefined : await store.table('sessions').get(run.session);
  const last = runActivity(run);
  return {
    key: run.id, name: fnLabel(run.fn), kind: loopKind(run), fn: run.fn, status: at.status.status,
    ...(at.status.waiting === undefined ? {} : { waiting: at.status.waiting }), ...(at.status.stopped === undefined ? {} : { stopped: at.status.stopped }),
    lastActivity: last, ago: `${durationWords(Math.max(0, at.now - last))} ago`,
    ...(chat === undefined ? {} : { parent: { key: chat.id, name: chat.title } }),
    ...(run.background ? { background: true as const } : {}),
    canSend: false, cantSend: NOT_A_CHAT,
  };
}

/** A person's name, read once per listing. */
async function nameOf(store: HubStore, actor: ActorId, names: Map<string, string>): Promise<string> {
  const known = names.get(actor);
  if (known !== undefined) return known;
  const row = await store.table('actors').get(actor);
  const name = row?.name ?? 'someone';
  names.set(actor, name);
  return name;
}

/** Why a message can't be sent: the model reads it and picks another chat. */
export class ChatSendRefused extends Error {
  override readonly name = 'ChatSendRefused';
  readonly code: 'not-found' | 'self' | 'read-only' | 'archived' | 'busy' | 'not-a-chat' | 'chain';

  constructor(message: string, code: ChatSendRefused['code']) {
    super(message);
    this.code = code;
  }
}

/** What sending reads and calls. */
export interface ChatSendDeps {
  readonly store: HubStore;
  readonly turns: Pick<TurnService, 'send'>;
  readonly runs: Pick<RunService, 'get' | 'start'>;
  readonly clock: () => number;
  /**
   * The most messages two chats may send each other since a person last wrote in either (`FNLOOM_CHAT_SEND_CHAIN_MAX`):
   * past it, sending is refused, so two agents can't keep answering each other. 0: no limit.
   */
  readonly chainMax: number;
}

/** Who is sending: the `hub/chat_send` run, its person and the chat it is in (none for an agent outside a chat). */
export interface ChatSender {
  readonly run: Pick<Run, 'id' | 'turn' | 'parent'>;
  readonly person: ActorId;
  readonly chat: Session | undefined;
  /** The agent fn sending, named for an agent outside a chat. */
  readonly agent?: QualifiedName | undefined;
  readonly client: ClientInfo;
}

/** Who a message is from, as the receiving chat shows it and its model reads it. */
export function senderOf(sender: ChatSender, now: number): ReceivedFrom {
  const chat = sender.chat;
  if (chat === undefined) return { name: sender.agent === undefined ? 'An agent' : fnLabel(sender.agent), kind: 'agent', sentAt: now, run: sender.run.id };
  return { key: chat.id, name: chat.title, kind: chat.subagent === undefined ? 'chat' : 'subagent', sentAt: now, run: sender.run.id };
}

/** Send a message into a chat by its key, as early as it can reach its agent (`hub/chat_send`). */
export async function sendToChat(deps: ChatSendDeps, sender: ChatSender, args: ChatSendArgs): Promise<ChatSendResult> {
  const { store } = deps;
  if (args.to === sender.chat?.id) throw new ChatSendRefused('That is the chat you are in: answer in your own words instead, or give the key of another chat.', 'self');
  const key = SessionId.safeParse(args.to);
  if (!key.success) {
    // a model loop's key (a run id): listed, but it takes no messages
    const run = RunId.safeParse(args.to).success ? await store.table('runs').get(RunId.parse(args.to)) : undefined;
    if (run !== undefined && run.actor === sender.person && isLoopRun(run)) throw new ChatSendRefused(`${fnLabel(run.fn)} (${args.to}): ${NOT_A_CHAT}`, 'not-a-chat');
    throw new ChatSendRefused(`There is no chat ${args.to} the person can see: take a key from hub/chats_list.`, 'not-found');
  }
  const target = await store.table('sessions').get(key.data);
  if (target === undefined || isCompareFork(target) || !maySee(target, sender.person)) {
    throw new ChatSendRefused(`There is no chat ${args.to} the person can see: take a key from hub/chats_list.`, 'not-found');
  }
  if (target.archived) throw new ChatSendRefused(`"${target.title}" is archived: it takes no messages.`, 'archived');
  if (!maySend(target, sender.person)) throw new ChatSendRefused(`"${target.title}" is shared with the person to read only: nothing can be sent into it.`, 'read-only');
  if (sender.chat !== undefined && deps.chainMax > 0) {
    const chain = await chainLength(store, sender.chat.id, target.id);
    if (chain >= deps.chainMax) {
      throw new ChatSendRefused(
        `This chat and "${target.title}" have sent each other ${String(chain)} messages since the person last wrote in either, which is the most allowed: don't send more. Tell the person what you have and what you still need.`,
        'chain',
      );
    }
  }
  const from = senderOf(sender, deps.clock());
  const text = args.text.trim();
  if (target.subagent !== undefined) {
    const working = (await allRows(store.table('runs'), { where: { session: target.id, key: SUBAGENT_KEY, status: { in: [...ACTIVE_RUN_STATUSES] } } }))[0];
    if (working === undefined) return resumeWith(deps, target, from, text);
  }
  const sent = await deps.turns.send({ session: target.id, author: sender.person, parts: [{ type: 'text', text }], client: sender.client, received: from });
  const delivered: ChatDelivery = target.subagent !== undefined || sent.message.joined === true ? 'joined' : 'started';
  return {
    key: target.id, name: target.title, delivered, message: sent.message.id,
    note: delivered === 'joined'
      ? 'Its agent is working: it reads your message at its next step. Any answer comes later, as a message received here.'
      : 'Its agent starts answering your message now. Any answer comes later, as a message received here.',
  };
}

/**
 * Carry on a stopped subagent with a message as what to do next: the subagent's chat is marked as receiving it (so the
 * message its next turn starts with is marked as received), and a `hub/subagent` call with `resume` is made in the
 * background under the call that started it, with the limits it had, so its answer goes back to that chat.
 */
async function resumeWith(deps: ChatSendDeps, target: Session, from: ReceivedFrom, text: string): Promise<ChatSendResult> {
  const { store } = deps;
  const callId = target.subagentOf;
  const first = callId === undefined ? undefined : await deps.runs.get(callId);
  if (first === undefined || target.subagent === undefined) throw new ChatSendRefused(`"${target.title}" can't be carried on: the call that started it is gone.`, 'not-found');
  // one carry-on at a time: a carry-on on its way (a Continue, or another message) stands, and this one waits for it
  const calls = first.parent === undefined ? [first] : await allRows(store.table('runs'), { where: { parent: first.parent, fn: SUBAGENT_FN, status: { in: [...ACTIVE_RUN_STATUSES] } } });
  const pending = calls.some((call) => isResume(call, target.id) && !isSettled(call.status));
  await store.tx(async (tx) => {
    const row = await tx.table('sessions').get(target.id);
    if (pending || row === undefined || row.status === 'running') {
      throw new ChatSendRefused(`"${target.title}" is starting up again already: send your message again in a moment, and it joins its work.`, 'busy');
    }
    await tx.table('sessions').update(target.id, { receiving: from });
  });
  const limits = target.subagent.limits;
  const command = SubagentArgs.parse({
    command: text, resume: target.id,
    limits: {
      maxSpend: limits.maxSpend, timeout: limits.timeout, ...(limits.maxSteps === undefined ? {} : { maxSteps: limits.maxSteps }), ...(limits.maxTokens === undefined ? {} : { maxTokens: limits.maxTokens }),
      ...(limits.maxCalls === undefined ? {} : { maxCalls: limits.maxCalls }), ...(limits.depth === 0 ? {} : { depth: limits.depth }),
    },
  });
  try {
    await deps.runs.start({
      fn: SUBAGENT_FN, args: Json.parse(command), turn: first.turn, ...(first.session === undefined ? {} : { session: first.session }), ...(first.parent === undefined ? {} : { parent: first.parent }),
      key: `${SUBAGENT_KEY}.received.${mintId('run')}`, actor: first.actor, caller: first.caller, priority: first.priority, background: true, handlers: [],
    });
  } catch (error) {
    await store.table('sessions').update(target.id, { receiving: undefined });
    throw error;
  }
  return {
    key: target.id, name: target.title, delivered: 'resumed',
    note: 'It had stopped: it carries on now with your message as what to do next, and its answer goes back to the chat that started it.',
  };
}

/** How many of a chat's latest user messages are looked at for a chain. */
const CHAIN_LOOKBACK = 200;

/**
 * How many messages two chats have sent each other since a person (or anything but the other chat) last wrote in
 * either: the received messages of each from the other, after the latest user message in either that wasn't received
 * from the other.
 */
export async function chainLength(store: HubStore, a: SessionId, b: SessionId): Promise<number> {
  const [inA, inB] = await Promise.all([a, b].map(async (chat) => (await store.table('messages').find({ where: { session: chat, role: 'user' }, order: [['createdAt', 'desc']], limit: CHAIN_LOOKBACK })).items));
  const fromOther = (other: SessionId) => (message: { readonly received?: { readonly key?: SessionId | undefined } | undefined }) => message.received?.key === other;
  const since = Math.max(
    (inA ?? []).find((message) => !fromOther(b)(message))?.createdAt ?? Number.NEGATIVE_INFINITY,
    (inB ?? []).find((message) => !fromOther(a)(message))?.createdAt ?? Number.NEGATIVE_INFINITY,
  );
  return (inA ?? []).filter((message) => message.createdAt > since && fromOther(b)(message)).length
    + (inB ?? []).filter((message) => message.createdAt > since && fromOther(a)(message)).length;
}

/** Whether a `hub/subagent` run carries on a given subagent's chat. */
function isResume(run: Run, session: SessionId): boolean {
  const args = run.args;
  return args !== null && typeof args === 'object' && !Array.isArray(args) && args['resume'] === session;
}
