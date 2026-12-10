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
  ACTIVE_RUN_STATUSES, CHATS_LIST_LIMIT, durationWords, fnLabel, isSettled, Json, limitWords, mintId, SUBAGENT_FN, SUBAGENT_KEY, SubagentArgs,
  type ActorId, type ChatDelivery, type ChatSendArgs, type ChatSendResult, type ChatsListArgs, type ChatsListPage, type ChatStopped, type ChatWaiting, type ClientInfo, type FnError,
  type ListedChat, type ListedChatStatus, type QualifiedName, type ReceivedFrom, type Run, type Session, type SessionId,
} from '@fnloom/core';
import type { HubStore } from '../store/index.ts';
import { selectOf } from '../store/index.ts';
import { allRows } from '../store/rows.ts';
import { participantOf } from './support.ts';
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
  if (active.length > 0) {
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

/** The chats a person can see, newest activity first, filtered and paged (`hub/chats_list`). */
export async function listChats(
  store: HubStore, at: { readonly viewer: ActorId; readonly self?: SessionId | undefined; readonly now: number }, args: ChatsListArgs,
): Promise<ChatsListPage> {
  const limit = args.limit ?? CHATS_LIST_LIMIT;
  const offset = args.offset ?? 0;
  const wanted = args.status === undefined ? undefined : new Set<ListedChatStatus>(args.status);
  const kind = args.kind === 'chat' ? { subagentOf: { exists: false } } : args.kind === 'subagent' ? { subagentOf: { exists: true } } : {};
  const chats: ListedChat[] = [];
  const names = new Map<string, string>();
  let matched = 0;
  let scanned = 0;
  let more = false;
  let cursor: string | undefined;
  scan: do {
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
      // the status is worked out only for the chats it decides on or that are shown
      const shown = matched >= offset;
      const status = wanted !== undefined || shown ? await chatStatus(store, session, at.now) : undefined;
      if (wanted !== undefined && status !== undefined && !wanted.has(status.status)) continue;
      if (!shown) { matched++; continue; }
      if (chats.length === limit) { more = true; break scan; }
      matched++;
      chats.push(await listed(store, session, { ...at, status: status ?? await chatStatus(store, session, at.now), self, names }));
    }
    cursor = page.cursor;
  } while (cursor !== undefined && scanned < SCAN_MAX);
  const cut = !more && cursor !== undefined;
  return {
    chats, ...(more || cut ? { next: offset + chats.length } : {}),
    ...(cut ? { note: `Only the ${String(SCAN_MAX)} most recently active chats were looked through: narrow it with \`status\`, \`kind\` or \`text\`, or ask for the next page.` } : {}),
  };
}

/** One chat as the list gives it. */
async function listed(
  store: HubStore, session: Session, at: { readonly viewer: ActorId; readonly now: number; readonly status: StatusOf; readonly self: boolean; readonly names: Map<string, string> },
): Promise<ListedChat> {
  const parentKey = session.subagent?.chat;
  const parent = parentKey === undefined ? undefined : await store.table('sessions').get(parentKey);
  const owner = session.owner === at.viewer ? undefined : await nameOf(store, session.owner, at.names);
  return {
    key: session.id, name: session.title, kind: session.subagent === undefined ? 'chat' : 'subagent', status: at.status.status,
    ...(at.status.waiting === undefined ? {} : { waiting: at.status.waiting }), ...(at.status.stopped === undefined ? {} : { stopped: at.status.stopped }),
    lastActivity: session.updatedAt, ago: `${durationWords(Math.max(0, at.now - session.updatedAt))} ago`,
    ...(parent === undefined ? {} : { parent: { key: parent.id, name: parent.title } }),
    ...(owner === undefined ? {} : { owner }),
    canSend: maySend(session, at.viewer) && !at.self,
    ...(at.self ? { self: true as const } : {}),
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
  readonly code: 'not-found' | 'self' | 'read-only' | 'archived' | 'busy';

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
  const target = await store.table('sessions').get(args.to);
  if (target === undefined || isCompareFork(target) || !maySee(target, sender.person)) {
    throw new ChatSendRefused(`There is no chat ${args.to} the person can see: take a key from hub/chats_list.`, 'not-found');
  }
  if (target.archived) throw new ChatSendRefused(`"${target.title}" is archived: it takes no messages.`, 'archived');
  if (!maySend(target, sender.person)) throw new ChatSendRefused(`"${target.title}" is shared with the person to read only: nothing can be sent into it.`, 'read-only');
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

/** Whether a `hub/subagent` run carries on a given subagent's chat. */
function isResume(run: Run, session: SessionId): boolean {
  const args = run.args;
  return args !== null && typeof args === 'object' && !Array.isArray(args) && args['resume'] === session;
}
