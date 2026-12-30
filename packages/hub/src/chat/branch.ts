/**
 * "Branch from here": a new chat with a chat's history up to a message, so trying something else never costs the
 * answers already there. The branch is a chat of its own (listed, shared and deleted on its own; `Session.branchOf`
 * says where it came from), owned by the person who branched it, with the chat's agents and settings.
 *
 * What it takes, as the chat stood at the cut:
 * - **The cut.** `through` keeps the message's whole turn; `before` stops just before it (edit or retry a message in a
 *   new branch). The turns kept are the standing ones before the cut: undone turns, and their notes, are left out.
 * - **The conversation the agent reads**, the loaded fns and context, the graph selection, what the model had been told
 *   and the compaction in force: the start of the first standing turn after the cut (`Turn.start`, what undoing back to
 *   there would restore), or the chat as it is now when the cut is after its last turn.
 * - **Messages, turns and compactions**, copied with new ids (replies and the compaction's line follow them). A copied
 *   turn keeps `copyOf`, so its tree is the original's; its cost is 0, since the spend stays with the original. Undoing a
 *   copied turn takes it out of the branch's conversation and undoes nothing the original's runs did.
 * - **Session state** as it is now (systems keep no history of it to go back to).
 *
 * The copied messages keep their run cards: the runs stay the original chat's, readable from the branch for as long as
 * the branch lasts, also after the original is deleted or unshared (`throughBranches`), but never a run from after the
 * branch was made.
 */
import { mintId, type ActorId, type BranchKeep, type ChatMessage, type Compaction, type CompactionId, type MessageId, type Session, type SessionId, type Turn, type TurnId } from '@fnloom/core';
import type { ChatDeps } from './deps.ts';
import { ChatError } from './errors.ts';
import { participantOf, refuseViewer } from './support.ts';
import { allRows } from '../store/rows.ts';

/** Turn statuses still going: a turn being answered can't be branched through. */
const GOING: ReadonlySet<Turn['status']> = new Set(['running', 'paused']);

/** How many chats branched from one chat are looked through, per level, when reading a run through a branch. */
const BRANCH_FAN = 50;
/** How deep a run is looked up through branches of branches. */
const BRANCH_DEPTH = 5;

/** What branching needs. */
export type BranchDeps = Pick<ChatDeps, 'store' | 'clock' | 'random' | 'log'>;

/** The longest a branch's title grows to, with its mark. */
const TITLE_MAX = 200;

/** A branch's title: the chat's, marked. */
export function branchTitle(title: string): string {
  const base = title.replace(/ \(branch\)$/, '');
  return `${base.length > TITLE_MAX - 9 ? `${base.slice(0, TITLE_MAX - 10)}…` : base} (branch)`;
}

/** Copy a chat up to a message into a new chat of `by`'s. The new chat; the caller tells its people. */
export async function branchSession(deps: BranchDeps, input: { session: Session; message: MessageId; keep: BranchKeep; by: ActorId }): Promise<Session> {
  const { store, clock, random, log } = deps;
  const { session: chat, by, keep } = input;
  refuseViewer(chat, by);
  if (chat.forkOf !== undefined || chat.subagentOf !== undefined) { throw new ChatError('invalid', 'Only a chat of its own can be branched.'); }
  const message = await store.table('messages').get(input.message);
  if (message?.session !== chat.id) { throw new ChatError('not-found', 'No such message in this chat.'); }
  const turns = await allRows(store.table('turns'), { where: { session: chat.id }, order: [['createdAt', 'asc']] });
  const at = turns.find((turn) => turn.id === message.turn);
  if (at?.status === 'undone') { throw new ChatError('conflict', 'This message was undone. Branch from a message still in the chat.'); }
  if (at === undefined && keep === 'before') { throw new ChatError('invalid', 'Only a message that started a turn can be edited or retried in a new branch.'); }
  if (at !== undefined && keep === 'through' && GOING.has(at.status)) { throw new ChatError('conflict', 'This turn is still going. Branch from it once it finishes.'); }

  // the cut: the first standing turn left out, whose start is the chat as the kept turns left it
  const standing = turns.filter((turn) => turn.status !== 'undone');
  const next = at === undefined
    ? standing.find((turn) => turn.createdAt > message.createdAt)
    : keep === 'before' ? at : standing.find((turn) => turn.createdAt > at.createdAt);
  const cut = next?.createdAt ?? Number.POSITIVE_INFINITY;
  if (next !== undefined && next.start === undefined) { throw new ChatError('conflict', 'This chat is from before branching could keep its place. Branch from a later message.'); }
  const kept = standing.filter((turn) => turn.createdAt < cut);
  const undone = new Set(turns.filter((turn) => turn.status === 'undone').map((turn) => turn.id));
  const keptIds = new Set(kept.map((turn) => turn.id));
  const known = new Set(turns.map((turn) => turn.id));

  const now = clock();
  const id = mintId('session', random);
  const turnIds = new Map<TurnId, TurnId>();
  const turnOf = (old: TurnId): TurnId => {
    const mapped = turnIds.get(old) ?? mintId('turn', random);
    turnIds.set(old, mapped);
    return mapped;
  };
  for (const turn of kept) { turnOf(turn.id); }

  // the messages of the kept turns, and those of no turn row (a settings note) from before the cut
  const all = await allRows(store.table('messages'), { where: { session: chat.id }, order: [['createdAt', 'asc']] });
  const messages = all.filter((m) => (known.has(m.turn) ? keptIds.has(m.turn) : !undone.has(m.turn) && m.createdAt < cut) && m.status !== 'streaming');
  const messageIds = new Map<MessageId, MessageId>(messages.map((m) => [m.id, mintId('message', random)]));
  const messageOf = (old: MessageId): MessageId | undefined => messageIds.get(old);

  // the compactions in force by the cut, so the branch's line and its undo work as the chat's did
  const compactions = (await allRows(store.table('compactions'), { where: { session: chat.id }, order: [['createdAt', 'asc']] }))
    .filter((c) => c.status === 'done' && !c.undone && c.createdAt < cut);
  const compactionIds = new Map<CompactionId, CompactionId>(compactions.map((c) => [c.id, mintId('compaction', random)]));

  const state = next?.start ?? {
    transcript: chat.transcript.length, tools: chat.tools, context: chat.context, selection: chat.selection, suggested: chat.suggested,
    announcedSystems: chat.announcedSystems, citationsTold: chat.citationsTold, instructionsTold: chat.instructionsTold, compacted: chat.compacted,
  };
  const inForce = state.compacted === undefined ? undefined : compactionIds.get(state.compacted.compaction);
  const compacted = state.compacted === undefined || inForce === undefined ? undefined : { ...state.compacted, compaction: inForce };
  const {
    id: _id, title, owner, participants, forkOf: _forkOf, fork: _fork, subagentOf: _subagentOf, subagent: _subagent, plan: _plan, status: _status, chatSuggestions: _suggestions,
    messagesIndexed: _indexed, fixed: _fixed, createdAt: _createdAt, updatedAt: _updatedAt, archived: _archived, folder, branchOf: _branchOf, branchAt: _branchAt,
    transcript, tools: _tools, context: _context, selection: _selection, suggested: _suggested, announcedSystems: _announced, citationsTold: _told, instructionsTold: _instructions, compacted: _compacted,
    ...settings
  } = chat;
  const branch: Session = {
    ...settings, id, title: branchTitle(title), owner: by,
    participants: [{ actor: by, role: 'owner', notify: 'all', joinedAt: now }, ...participants.filter((p) => p.role === 'agent').map((p) => ({ ...p, joinedAt: now }))],
    status: 'idle', transcript: transcript.slice(0, state.transcript), tools: [...state.tools], context: [...state.context],
    ...(state.selection === undefined ? {} : { selection: state.selection }), ...(state.suggested === undefined ? {} : { suggested: [...state.suggested] }),
    ...(state.announcedSystems === undefined ? {} : { announcedSystems: state.announcedSystems }), ...(state.citationsTold === undefined ? {} : { citationsTold: state.citationsTold }),
    ...(state.instructionsTold === undefined ? {} : { instructionsTold: state.instructionsTold }), ...(compacted === undefined ? {} : { compacted }),
    // a folder is its owner's own: kept only when the owner branches their own chat
    ...(folder !== undefined && owner === by ? { folder } : {}),
    branchOf: chat.id, branchAt: message.id, createdAt: now, updatedAt: now, archived: false,
  };

  const copiedTurns = kept.map((turn): Turn => {
    const { root: _root, compare: _compare, waitingFor: _waiting, owed: _owed, continuedAt: _continued, ...rest } = turn;
    let start = turn.start;
    if (start?.compacted !== undefined) {
      const { compacted: was, ...others } = start;
      const mapped = compactionIds.get(was.compaction);
      start = mapped === undefined ? others : { ...others, compacted: { ...was, compaction: mapped } };
    }
    return { ...rest, id: turnOf(turn.id), session: id, copyOf: turn.copyOf ?? turn.id, cost: 0, ...(start === undefined ? {} : { start }) };
  });
  const copiedMessages = messages.map((m): ChatMessage => {
    // a compared message's variants stay with the original turn: in the branch it reads as the answer chosen
    const { replyTo, covers, hold: _hold, compared: _compared, ...rest } = m;
    const reply = replyTo === undefined ? undefined : messageOf(replyTo);
    const covered = covers?.flatMap((one) => { const mapped = messageOf(one); return mapped === undefined ? [] : [mapped]; });
    return {
      ...rest, id: messageOf(m.id) ?? mintId('message', random), session: id, turn: turnOf(m.turn),
      ...(reply === undefined ? {} : { replyTo: reply }), ...(covered === undefined || covered.length === 0 ? {} : { covers: covered }),
    };
  });
  const copiedCompactions = compactions.map((c): Compaction => {
    const { previous, before, turn, run: _run, ...rest } = c;
    const prior = previous === undefined ? undefined : compactionIds.get(previous);
    const line = before === undefined ? undefined : messageOf(before);
    return {
      ...rest, id: compactionIds.get(c.id) ?? mintId('compaction', random), session: id,
      ...(prior === undefined ? {} : { previous: prior }), ...(line === undefined ? {} : { before: line }), ...(turn === undefined || !turnIds.has(turn) ? {} : { turn: turnOf(turn) }),
    };
  });
  const fields = await allRows(store.table('stateFields'), { where: { session: chat.id } });

  await store.tx(async (tx) => {
    await tx.table('sessions').insert(branch);
    if (copiedTurns.length > 0) { await tx.table('turns').putAll(copiedTurns); }
    if (copiedMessages.length > 0) { await tx.table('messages').putAll(copiedMessages); }
    if (copiedCompactions.length > 0) { await tx.table('compactions').putAll(copiedCompactions); }
    if (fields.length > 0) { await tx.table('stateFields').putAll(fields.map((field) => ({ ...field, session: id }))); }
  });
  log.info('chat.session.branched', { session: id, from: chat.id, message: message.id, keep, by, turns: copiedTurns.length, messages: copiedMessages.length });
  return branch;
}

/**
 * Whether `viewer` sees something of `session` made at `at` through a branch of it: a chat branched from it (or from a
 * branch of it, a few levels down) that they are in, made after `at`. A branch's copied cards read the original's runs
 * this way, also once the original is deleted or no longer shared with them; nothing from after the branch is seen.
 */
export async function seenThroughBranches(store: BranchDeps['store'], session: SessionId, viewer: ActorId, at: number): Promise<boolean> {
  let level: SessionId[] = [session];
  for (let depth = 0; depth < BRANCH_DEPTH && level.length > 0; depth += 1) {
    const next: SessionId[] = [];
    for (const from of level) {
      const { items } = await store.table('sessions').find({ where: { branchOf: from, createdAt: { gte: at } }, limit: BRANCH_FAN });
      for (const branch of items) {
        if (participantOf(branch, viewer) !== undefined) { return true; }
        next.push(branch.id);
      }
    }
    level = next;
  }
  return false;
}
