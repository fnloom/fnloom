/**
 * Chats messaging chats (`hub/chats_list`, `hub/chat_send`, `core/chat-messages.ts`).
 *
 * **Listing.** The chats a person can see, as `sessions.list` finds them (their own, and those shared with them), with
 * their subagents' hidden chats too (never an A/B compare's fork) and archived ones (filtered by `archived`; a subagent's
 * chat counts as archived when the chat it works under is, `archivedChat`), newest real
 * activity first (`chatActivity`: the last message or run, never `updatedAt`), each with that time from now in words. Each gets its status worked
 * out from its runs: an approval or a question waiting on a person (and since when), a pause, work going on; or, when
 * nothing is going on, how its last work ended (a limit, an error, a person's stop) or idle. Filters by status and
 * name words are applied as the chats are read, so a page is `limit` matches from `offset`, read in store pages up to
 * a bound (`SCAN_MAX`).
 *
 * **Sending.** `hub/chat_send` names one or more chats and always asks the person first (`sendTargets` is its card:
 * each chat, how it stands and what sending would do there); the chats they tick get the message, the others are
 * skipped, and an archived chat gets it only when ticked on the card (`sendToChats`). A message reaches each chat as early as it can, as a user message marked as received
 * (`ChatMessage.received`): a chat whose agent works takes it into its turn (`TurnService.send` joins it, read at the
 * agent's next step); an idle chat starts a turn with it; a working subagent reads it at its next step; a stopped
 * subagent is carried on with it as what to do next (`StoreSubagentService.tell`, the one carry-on Continue and a person's
 * message use: a `hub/subagent` call with `resume` under the call that started it, so its answer goes back to that chat). Only chats the sending
 * chat's person may send in are reached: their own, or one shared with them to send; never a chat shared to read.
 */
import {
  ACTIVE_RUN_STATUSES, agoWords, CHAT_SEND_TO_MAX, CHATS_LIST_LIMIT, durationWords, fnLabel, isSettled, limitWords, SUBAGENT_KEY, RunId, SessionId,
  type ActorId, type ChatDelivery, type ChatSendArgs, type ChatSendResult, type ChatSendTarget, type ChatSent, type ChatsListArgs, type ChatsListPage, type ChatStopped, type ChatWaiting, type ClientInfo, type FnError,
  type ListedChat, type ListedChatStatus, type QualifiedName, type ReceivedFrom, type Run, type Session,
} from '@fnloom/core';
import type { HubStore } from '../store/index.ts';
import { selectOf } from '../store/index.ts';
import { allRows } from '../store/rows.ts';
import { participantOf } from './support.ts';
import { AGENT_KIND } from '../execution/index.ts';
import { isSubagentAgent } from '../execution/runs.ts';
import type { TurnService } from './index.ts';
import { ChatError } from './errors.ts';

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

/**
 * When something last happened in a chat: its last message (sent, received or answered) or its latest run's last
 * change; its creation when nothing has. Never `updatedAt`, which a rename, a setting or archiving moves.
 */
export async function chatActivity(store: HubStore, session: Pick<Session, 'id' | 'createdAt'>): Promise<number> {
  const [message, run] = await Promise.all([
    store.table('messages').find({ where: { session: session.id }, order: [['createdAt', 'desc']], limit: 1 }),
    store.table('runs').find({ where: { session: session.id }, order: [['createdAt', 'desc']], limit: 1 }),
  ]);
  const last = run.items[0];
  return Math.max(session.createdAt, message.items[0]?.createdAt ?? 0, last === undefined ? 0 : runActivity(last));
}

/**
 * Whether a chat counts as archived: the person archived it, or it is a subagent's chat and the chat it works under is
 * archived (a subagent's chat goes with its chat: the person is done with both).
 */
export async function archivedChat(store: HubStore, session: Pick<Session, 'archived' | 'subagent'>): Promise<boolean> {
  if (session.archived) return true;
  const parent = session.subagent?.chat;
  return parent !== undefined && (await store.table('sessions').get(parent))?.archived === true;
}

/** One instance the list may show: a chat (or subagent's chat) or a model loop, with when it was last active. */
type Candidate = { readonly at: number; readonly session: Session; readonly self: boolean; readonly archived: boolean } | { readonly at: number; readonly run: Run };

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
    const ownership = [{ owner: at.viewer }, { id: selectOf('sessionShares', 'session', { user: at.viewer }) }];
    // archived ones only: those archived, and the person's subagents' chats, whose chat may be (`archivedChat`, below)
    const where = args.archived === 'only'
      ? { ...kind, $or: [{ archived: true, $or: ownership }, { archived: false, subagentOf: { exists: true }, owner: at.viewer }] }
      : { ...(args.archived === 'exclude' ? { archived: false } : {}), ...kind, $or: ownership };
    let cursor: string | undefined;
    let scanned = 0;
    do {
      const page = await store.table('sessions').find({
        where,
        order: [['updatedAt', 'desc']], limit: SCAN_PAGE, ...(cursor === undefined ? {} : { cursor }),
      });
      const kept: { session: Session; self: boolean }[] = [];
      for (const session of page.items) {
        scanned++;
        if (isCompareFork(session) || !maySee(session, at.viewer)) continue;
        const self = session.id === at.self;
        if (self && args.includeSelf !== true) continue;
        if (!nameHas(session.title, args.text)) continue;
        kept.push({ session, self });
      }
      // ordered by its real last activity (a message or a run), never by `updatedAt`, which a rename or archiving moves
      const read = await Promise.all(kept.map(async (one) => ({ ...one, at: await chatActivity(store, one.session), archived: await archivedChat(store, one.session) })));
      candidates.push(...read.filter((one) => (args.archived === 'only' ? one.archived : args.archived === 'exclude' ? !one.archived : true)));
      cursor = page.cursor;
    } while (cursor !== undefined && scanned < SCAN_MAX);
    cut ||= cursor !== undefined;
  }
  // the model loops that aren't chats are never archived
  if (args.archived !== 'only' && (args.kind === undefined || args.kind === 'llm_fn' || args.kind === 'agent_run')) {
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
      ? await listed(store, candidate.session, { ...at, status: known, self: candidate.self, names, activity: candidate.at, archived: candidate.archived })
      : await listedLoop(store, candidate.run, { now: at.now, status: known }));
  }
  // the chat it is called from, named apart from the others, so the model never takes one of them for its own
  const here = at.self === undefined || args.includeSelf === true ? undefined : await store.table('sessions').get(at.self);
  return {
    chats, ...(here === undefined ? {} : { here: { key: here.id, name: here.title } }), ...(more || cut ? { next: offset + chats.length } : {}),
    ...(cut && !more ? { note: `Only the ${String(SCAN_MAX)} most recent chats and ${String(SCAN_MAX)} most recent model runs were looked through: narrow it with \`status\`, \`kind\` or \`text\`.` } : {}),
  };
}

/** A candidate's status. */
function statusOf(store: HubStore, candidate: Candidate, now: number): Promise<StatusOf> {
  return 'session' in candidate ? chatStatus(store, candidate.session, now) : loopStatus(store, candidate.run, now);
}

/** One chat as the list gives it. */
async function listed(
  store: HubStore, session: Session,
  at: { readonly viewer: ActorId; readonly now: number; readonly status: StatusOf; readonly self: boolean; readonly names: Map<string, string>; readonly activity: number; readonly archived: boolean },
): Promise<ListedChat> {
  const parentKey = session.subagent?.chat;
  const parent = parentKey === undefined ? undefined : await store.table('sessions').get(parentKey);
  const owner = session.owner === at.viewer ? undefined : await nameOf(store, session.owner, at.names);
  const canSend = maySend(session, at.viewer) && !at.self;
  return {
    key: session.id, name: session.title, kind: session.subagent === undefined ? 'chat' : 'subagent', status: at.status.status,
    ...(at.status.waiting === undefined ? {} : { waiting: at.status.waiting }), ...(at.status.stopped === undefined ? {} : { stopped: at.status.stopped }),
    ...(at.archived ? { archived: true as const } : {}),
    updated: agoWords(at.now - at.activity), updatedAt: at.activity,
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
    updated: agoWords(at.now - last), updatedAt: last,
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
  readonly clock: () => number;
  /**
   * The most messages two chats may send each other since a person last wrote in either (`FNLOOM_CHAT_SEND_CHAIN_MAX`):
   * past it, sending is refused, so two agents can't keep answering each other. 0: no limit.
   */
  readonly chainMax: number;
}

/** The chat a message is sent from, as far as where its answer goes depends on it. */
export interface SenderChat { readonly chat: Pick<Session, 'id'> | undefined }

/** The chat a message is sent to, as far as where its answer goes depends on it: the chat that started it, if a subagent's. */
export interface TargetSubagent { readonly subagent?: { readonly chat?: Session['id'] | undefined } | undefined }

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

/** How a message would arrive in a chat now: joining its work, starting a turn, or carrying a stopped subagent on. */
export async function deliveryOf(store: HubStore, target: Session): Promise<ChatDelivery> {
  if (target.subagent !== undefined) {
    const working = await store.table('runs').find({ where: { session: target.id, key: SUBAGENT_KEY, status: { in: [...ACTIVE_RUN_STATUSES] } }, limit: 1 });
    return working.items.length > 0 ? 'joined' : 'resumed';
  }
  const turn = await store.table('turns').find({ where: { session: target.id, status: 'running' }, limit: 1 });
  return turn.items.length > 0 ? 'joined' : 'started';
}

/**
 * The chat a key names, if a message may go there from this sender: refused (with why, for the model) when it is the
 * sending chat, a model loop, no chat the person can see, a chat shared to read, or two chats past their chain. An
 * archived chat is returned: whether it may get the message is the person's call on the card (`sendToChats`).
 */
export async function checkTarget(deps: Pick<ChatSendDeps, 'store' | 'chainMax'>, sender: ChatSender, to: string): Promise<Session> {
  const { store } = deps;
  if (to === sender.chat?.id) throw new ChatSendRefused('That is the chat you are in: answer in your own words instead, or give the key of another chat.', 'self');
  const key = SessionId.safeParse(to);
  if (!key.success) {
    // a model loop's key (a run id): listed, but it takes no messages
    const run = RunId.safeParse(to).success ? await store.table('runs').get(RunId.parse(to)) : undefined;
    if (run !== undefined && run.actor === sender.person && isLoopRun(run)) throw new ChatSendRefused(`${fnLabel(run.fn)} (${to}): ${NOT_A_CHAT}`, 'not-a-chat');
    throw new ChatSendRefused(`There is no chat ${to} the person can see: take a key from hub/chats_list.`, 'not-found');
  }
  const target = await store.table('sessions').get(key.data);
  if (target === undefined || isCompareFork(target) || !maySee(target, sender.person)) {
    throw new ChatSendRefused(`There is no chat ${to} the person can see: take a key from hub/chats_list.`, 'not-found');
  }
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
  return target;
}

/** The keys a send names, each once, in order. */
function keysOf(args: Pick<ChatSendArgs, 'to'>): string[] {
  return [...new Set(args.to.map((key) => key.trim()))].slice(0, CHAT_SEND_TO_MAX);
}

/**
 * The chats a `hub/chat_send` names, as its approval card lists them: each one that may take the message with its
 * kind, status, whether it is archived, when it was last active and what sending would do there; each one that can't,
 * with why (`cantSend`, never ticked).
 */
export async function sendTargets(
  deps: Pick<ChatSendDeps, 'store' | 'chainMax' | 'clock'> & { readonly idleUntick?: number }, sender: ChatSender, args: Pick<ChatSendArgs, 'to'>,
): Promise<ChatSendTarget[]> {
  const now = deps.clock();
  return Promise.all(keysOf(args).map(async (key): Promise<ChatSendTarget> => {
    try {
      const target = await checkTarget(deps, sender, key);
      const [status, activity, delivery, archived] = await Promise.all([chatStatus(deps.store, target, now), chatActivity(deps.store, target), deliveryOf(deps.store, target), archivedChat(deps.store, target)]);
      return {
        key, name: target.title, kind: target.subagent === undefined ? 'chat' : 'subagent', status: status.status,
        ...(archived ? { archived: true as const } : {}), updated: agoWords(now - activity), updatedAt: activity, delivery,
        ...untickedWhy(archived, status.status, now - activity, deps.idleUntick ?? 0),
      };
    } catch (error) {
      if (!(error instanceof ChatSendRefused)) throw error;
      const session = SessionId.safeParse(key).success ? await deps.store.table('sessions').get(SessionId.parse(key)) : undefined;
      const name = session !== undefined && maySee(session, sender.person) ? session.title : key;
      return { key, name, cantSend: error.message };
    }
  }));
}

/**
 * Why the card starts a chat unticked: it is archived (`archivedChat`), or it has been idle longer than `idleUntick` (and isn't working);
 * nothing for a running or recently active chat.
 */
function untickedWhy(archived: boolean, status: ListedChatStatus, idle: number, idleUntick: number): { unticked?: string } {
  if (archived) return { unticked: 'archived' };
  const working = status === 'running' || status === 'waiting' || status === 'paused';
  if (!working && idleUntick > 0 && idle > idleUntick) return { unticked: `idle ${agoWords(idle).replace(/ ago$/, '')}` };
  return {};
}

/** How a message reaches a chat, in words (the first half of its note). */
const REACHES: Record<ChatDelivery, string> = {
  joined: 'Its agent is working: it reads your message at its next step.',
  started: 'Its agent starts a new (paid) turn with your message now.',
  resumed: 'It had stopped: it carries on now with your message as what to do next.',
};
/** Where a chat's answer goes, when it isn't a subagent this chat started: its own chat, unless it replies. */
const REPLY_IF = 'It answers in its own chat: you hear back only if it replies to you (a message received here).';

/**
 * Whether a chat's answer comes back to the sending chat by itself: the chat is a subagent the sending chat started (its
 * answer goes to the chat that started it, whoever sent the message).
 */
export function answersHere(sender: SenderChat, target: TargetSubagent): boolean {
  return target.subagent?.chat !== undefined && target.subagent.chat === sender.chat?.id;
}

/**
 * What a sent message does next, in words: how it reaches the chat, then where its answer goes. A chat answers in its
 * own chat, so the sender hears back only if its agent replies with hub/chat_send; a subagent's answer goes to the chat
 * that started it, which is the sender's own only when the sender started it.
 */
export function sentNote(delivered: ChatDelivery, sender: SenderChat, target: TargetSubagent): string {
  if (target.subagent === undefined) return `${REACHES[delivered]} ${REPLY_IF}`;
  if (answersHere(sender, target)) return `${REACHES[delivered]} Its answer comes back here, to the chat that started it.`;
  return `${REACHES[delivered]} Its answer goes back to the chat that started it, not to you: you hear back only if it replies to you (a message received here).`;
}

/**
 * Send a message to the chats a `hub/chat_send` names, each as early as it can reach its agent. `approved` is the
 * card the person answered (its chats), when one asked: the chats on it they left unticked are skipped; an archived
 * chat gets the message only when the person ticked it there. Each chat's outcome is given, in order.
 */
export async function sendToChats(
  deps: ChatSendDeps, sender: ChatSender, args: ChatSendArgs, approved: readonly ChatSendTarget[] | undefined,
): Promise<ChatSendResult> {
  const picked = keysOf(args);
  const ticked = new Set(picked);
  const chats: ChatSent[] = [];
  /** The sent chats whose answer comes back here by itself (subagents this chat started). */
  let here = 0;
  for (const key of picked) {
    try {
      const target = await checkTarget(deps, sender, key);
      if (await archivedChat(deps.store, target) && approved?.some((one) => one.key === key && one.cantSend === undefined) !== true) {
        throw new ChatSendRefused(`"${target.title}" is archived (or the chat it works under is): a message goes to an archived chat only when the person ticks it on the card.`, 'archived');
      }
      chats.push(await sendToChat(deps, sender, target, args.text));
      if (answersHere(sender, target)) here += 1;
    } catch (error) {
      if (!(error instanceof ChatSendRefused)) throw error;
      chats.push({ key, name: approved?.find((one) => one.key === key)?.name ?? key, outcome: 'refused', note: error.message });
    }
  }
  // the chats the card offered that the person left unticked
  for (const one of approved ?? []) {
    if (one.cantSend !== undefined || ticked.has(one.key)) continue;
    chats.push({ key: one.key, name: one.name, outcome: 'skipped', note: 'The person chose not to send it to this chat.' });
  }
  return { chats, note: sendNote(chats, here) };
}

/**
 * What a send did, in one line: "Sent to 2 chats; the person skipped 1; 1 was refused.", then where the answers go:
 * each chat answers in its own chat, so a reply comes only if it sends one; a subagent this chat started (`here` of
 * those sent) answers here.
 */
export function sendNote(chats: readonly ChatSent[], here = 0): string {
  const count = (outcome: ChatSent['outcome']): number => chats.filter((one) => one.outcome === outcome).length;
  const [sent, skipped, refused] = [count('sent'), count('skipped'), count('refused')];
  const parts = [
    sent === 0 ? 'Sent to no chat' : `Sent to ${String(sent)} chat${sent === 1 ? '' : 's'}`,
    ...(skipped === 0 ? [] : [`the person skipped ${String(skipped)}`]),
    ...(refused === 0 ? [] : [`${String(refused)} refused (see each one's note)`]),
  ];
  return `${parts.join('; ')}.${sent === 0 ? '' : ` ${answersWhere(sent, here)} Don't send it again.`}`;
}

/** Where the answers of `sent` chats go, `here` of them subagents this chat started. */
function answersWhere(sent: number, here: number): string {
  const one = sent === 1;
  if (here === sent) return one ? 'Its answer comes back here when it is done.' : 'Their answers come back here when they are done.';
  const others = one ? 'It answers in its own chat: you hear back only if it replies to you (a message received here).'
    : 'Each answers in its own chat: you hear back only from those that reply to you (as messages received here).';
  return here === 0 ? others : `${others} The subagents this chat started answer here.`;
}

/**
 * Send a message into one checked chat, as early as it can reach its agent: joining its turn, starting one, or carrying
 * a stopped subagent on.
 */
export async function sendToChat(deps: ChatSendDeps, sender: ChatSender, target: Session, text: string): Promise<ChatSent> {
  const from = senderOf(sender, deps.clock());
  const words = text.trim();
  if (target.subagent !== undefined) {
    const working = (await allRows(deps.store.table('runs'), { where: { session: target.id, key: SUBAGENT_KEY, status: { in: [...ACTIVE_RUN_STATUSES] } } }))[0];
    if (working === undefined) return resumeWith(deps, sender, target, from, words);
  }
  const sent = await deps.turns.send({ session: target.id, author: sender.person, parts: [{ type: 'text', text: words }], client: sender.client, received: from });
  const delivered: ChatDelivery = target.subagent !== undefined || sent.message.joined === true ? 'joined' : 'started';
  return { key: target.id, name: target.title, outcome: 'sent', delivered, message: sent.message.id, note: sentNote(delivered, sender, target) };
}

/**
 * Carry on a stopped subagent with a message as what to do next: the same one-at-a-time carry-on as Continue and a
 * person's message in its chat (`StoreSubagentService.tell`, through `TurnService.send`), with its last limits and its
 * answer back to the chat that started it; the message its next turn starts with is marked as received from the sender.
 */
async function resumeWith(deps: ChatSendDeps, sender: ChatSender, target: Session, from: ReceivedFrom, text: string): Promise<ChatSent> {
  try {
    const sent = await deps.turns.send({ session: target.id, author: sender.person, parts: [{ type: 'text', text }], client: sender.client, received: from });
    return { key: target.id, name: target.title, outcome: 'sent', delivered: 'resumed', message: sent.message.id, note: sentNote('resumed', sender, target) };
  } catch (error) {
    // a carry-on already on its way (a Continue, or another message) stands
    if (error instanceof ChatError && error.code === 'conflict') throw new ChatSendRefused(`"${target.title}": ${error.message}`, 'busy');
    throw error;
  }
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
