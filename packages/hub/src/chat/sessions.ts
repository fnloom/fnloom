/**
 * Sessions: create, read, list and change them; their messages; what their controls can do given what is running;
 * and presence. A session starts with its owner and its agent as participants. Only participants see a session, and
 * only its owner changes it (anyone in it picks their own notify choice). Its owner may share it with other people
 * (`share`, while the hub shares with named people): a `member` sends in it too, a `viewer` only reads it.
 */
import {
  type BranchKeep, type ChatAccess, type MessageId, type Participant, type SessionShare,
  ACTIVE_RUN_STATUSES, IDS, describeChanges, SessionSummary, isUnsettled, mintId, patchInstances, type InstanceName, type ActorId, type ChatMessage, type Page, type Presence, type Priority, type PriorityRule, type QualifiedName,
  type Run, type RunId, type Session, type Turn, type TurnId, type SessionControls, type SessionId, type SessionPatch, type SystemName, type Compact, type SessionListQuery, type MessageListQuery, type SessionControlAction, type Detail,
} from '@fnloom/core';
import { hub } from '@fnloom/sdk';
import type { ChatDeps } from './deps.ts';
import { ChatError, messageOf } from './errors.ts';
import type { PresenceTracker, SessionService } from './index.ts';
import type { People } from './people.ts';
import type { StreamBuffer } from './streams.ts';
import { agentActorId, participantOf, peopleOf, refuseViewer } from './support.ts';
import { dropChatSuggestions } from './chat-suggestions.ts';
import { branchSession, seenThroughBranches } from './branch.ts';
import { allRows } from '../store/rows.ts';
import { selectOf } from '../store/index.ts';
import { AGENT_KIND } from '../execution/index.ts';
import { continuable } from '../execution/agent.ts';
import { forgetChat } from '../execution/retention.ts';

/** The title of a session nobody has named yet. Its first message names it. */
export const UNTITLED = 'New chat';

/** The agent that answers when a session names none. */
export const DEFAULT_AGENT: QualifiedName = hub.fns.chat.name;

/** Whether a run is not finished yet (it may still change things). */
export function isActiveRun(run: Pick<Run, 'status'>): boolean {
  return isUnsettled(run.status);
}

/**
 * Whether a turn can carry on where it stopped (Continue): it ended failed or cancelled, and its agent run (the root)
 * stopped at its step limit or was cancelled.
 */
export function continuableTurn(turn: Pick<Turn, 'status'>, root: Run | undefined): root is Run {
  return (turn.status === 'failed' || turn.status === 'cancelled') && root?.kind === AGENT_KIND && root.parent === undefined && continuable(root);
}

/** The id of a session's own priority rule: one per session, replaced on change. */
export function sessionPriorityRule(session: SessionId): PriorityRule['id'] {
  return IDS.priorityRule.parse(`pri_session.${session}`);
}

/** The people (not agents) of a session, who hear about it. */
export function audienceOf(session: Session): ActorId[] {
  return peopleOf(session).map((p) => p.actor);
}

/** Sessions on the store. */
export class StoreSessionService implements SessionService {
  readonly #deps: Pick<ChatDeps, 'store' | 'clock' | 'random' | 'bus' | 'runs' | 'settings' | 'log' | 'uses'>;
  readonly #people: People;
  readonly #presence: PresenceTracker;
  readonly #streams: StreamBuffer;

  constructor(deps: Pick<ChatDeps, 'store' | 'clock' | 'random' | 'bus' | 'runs' | 'settings' | 'log' | 'uses'>, people: People, presence: PresenceTracker, streams: StreamBuffer) {
    this.#deps = deps;
    this.#people = people;
    this.#presence = presence;
    this.#streams = streams;
  }

  async create(input: { owner: ActorId; agent?: QualifiedName; systems?: SystemName[] | 'all'; title?: string }): Promise<Session> {
    const owner = await this.#people.user(input.owner);
    const fn = input.agent ?? DEFAULT_AGENT;
    const agent = await this.#people.agent(fn);
    const now = this.#deps.clock();
    const session: Session = {
      id: mintId('session', this.#deps.random),
      title: input.title?.trim() || UNTITLED,
      owner: owner.id,
      agent: fn,
      participants: [
        { actor: owner.id, role: 'owner', notify: 'all', joinedAt: now },
        { actor: agent.id, role: 'agent', notify: 'none', joinedAt: now },
      ],
      systems: input.systems ?? 'all',
      tools: [],
      context: [],
      status: 'idle',
      transcript: [],
      createdAt: now,
      updatedAt: now,
      archived: false,
    };
    await this.#deps.store.table('sessions').insert(session);
    this.#deps.log.info('chat.session.created', { session: session.id, owner: owner.id, agent: fn });
    this.changed(session);
    return session;
  }

  async get(session: SessionId, viewer: ActorId): Promise<Session | undefined> {
    const row = await this.#deps.store.table('sessions').get(session);
    return row !== undefined && participantOf(row, viewer) !== undefined ? row : undefined;
  }

  async branch(input: { session: SessionId; message: MessageId; keep?: BranchKeep | undefined; by: ActorId }): Promise<Session> {
    const chat = await this.require(input.session, input.by);
    const branch = await branchSession(this.#deps, { session: chat, message: input.message, keep: input.keep ?? 'through', by: input.by });
    // the files its messages show are seen with it, as in the chat it came from
    await this.#deps.uses?.().collect(branch.id);
    this.changed(branch);
    return branch;
  }

  throughBranches(session: SessionId, viewer: ActorId, turn: TurnId): Promise<boolean> {
    return seenThroughBranches(this.#deps.store, session, viewer, turn);
  }

  async list(viewer: ActorId, query: Compact<SessionListQuery>): Promise<Page<SessionSummary>> {
    // their own chats and those shared with them, newest first, in one query: the shares are read by the database
    const page = await this.#deps.store.table('sessions').find({
      where: {
        archived: false, forkOf: { exists: false }, subagentOf: { exists: false },
        $or: [{ owner: viewer }, { id: selectOf('sessionShares', 'session', { user: viewer }) }],
      },
      order: [['updatedAt', 'desc']], limit: query.limit ?? this.#deps.settings.chat.FNLOOM_SESSION_PAGE, cursor: query.cursor,
    });
    return { items: page.items.map((s) => SessionSummary.parse(s)), ...(page.cursor === undefined ? {} : { cursor: page.cursor }) };
  }

  async share(id: SessionId, user: ActorId, access: ChatAccess | 'none', by: ActorId): Promise<Session> {
    const session = await this.require(id, by);
    if (session.owner !== by) { throw new ChatError('forbidden', 'Only the owner can share this chat.'); }
    if (session.forkOf !== undefined) { throw new ChatError('invalid', 'A compared answer is not a chat of its own.'); }
    if (user === session.owner) { throw new ChatError('invalid', 'This chat is already yours.'); }
    const was = participantOf(session, user);
    if (was?.role === 'agent') { throw new ChatError('invalid', 'Agents join a chat as its agent, not by sharing.'); }
    const person = await this.#deps.store.table('actors').get(user);
    if (access !== 'none' && (person?.kind !== 'user' || person.disabled)) { throw new ChatError('invalid', 'A chat is shared with a person who can sign in.'); }
    const { store, clock, bus, log } = this.#deps;
    const now = clock();
    // the participants are worked out from the row as it is inside the transaction, never from the one read above: two
    // shares at once both stay, and an unshare is never undone by a write that read the chat before it
    const { updated, unsuggested } = await store.tx(async (tx) => {
      const row = await tx.table('sessions').get(id);
      if (row === undefined) { throw new ChatError('not-found', 'No such session.'); }
      const before = participantOf(row, user);
      const others = row.participants.filter((p) => p.actor !== user);
      const participants: Participant[] = access === 'none' ? others
        : [...others, { actor: user, role: access === 'send' ? 'member' : 'viewer', notify: before?.notify ?? 'all', joinedAt: before?.joinedAt ?? now }];
      const saved = await tx.table('sessions').update(id, { participants });
      if (access === 'none') { await tx.table('sessionShares').remove({ session: id, user }); }
      else { await tx.table('sessionShares').put({ session: id, user, access, by, at: now } satisfies SessionShare); }
      // chat suggestions are offered in a person's own chat only: the ones kept go once it has a second person
      if (peopleOf(saved).length > 1 && await dropChatSuggestions(tx, id)) {
        return { updated: (await tx.table('sessions').get(id)) ?? saved, unsuggested: true };
      }
      return { updated: saved, unsuggested: false };
    });
    // the files its people sent, made and read in it are seen with it now (and no longer, once it isn't shared)
    if (access !== 'none') { await this.#deps.uses?.().collect(id); }
    if (unsuggested) { bus.publish('chat.suggestions', { session: id, texts: [] }); }
    // someone who may no longer send here stops working here: what they started (and its subagents) is cancelled, and
    // its approvals with it, which nobody else could answer
    if (access !== 'send') { await this.#stopWorkOf(id, user, by); }
    this.changed(updated);
    bus.publish('session.shared', { session: SessionSummary.parse(updated), user, access, by });
    const named = person?.kind === 'user' ? { name: person.name, email: person.email } : {};
    bus.publish('permission.changed', { by, change: { kind: 'chat', session: id, owner: session.owner, user, access, title: updated.title, ...named } });
    log.info('chat.session.shared', { session: id, user, access, by, before: was?.role ?? 'none' });
    return updated;
  }

  async update(
    id: SessionId,
    patch: SessionPatch,
    by: ActorId,
    options: { readonly explicit?: boolean } = {},
  ): Promise<Session> {
    const session = await this.require(id, by);
    const { notify, priority, model, mode, contextor, fnMode, instructions, citations, compactionSettings, reasoning, ...owned } = patch;
    const choices = model !== undefined || mode !== undefined || contextor !== undefined || fnMode !== undefined || instructions !== undefined || citations !== undefined || compactionSettings !== undefined || reasoning !== undefined;
    if ((Object.keys(owned).length > 0 || priority !== undefined || choices) && session.owner !== by) { throw new ChatError('forbidden', 'Only the owner can change this session.'); }
    const agent = owned.agent !== undefined && owned.agent !== session.agent ? await this.#people.agent(owned.agent) : undefined;
    // the people are changed on the row as it is inside the write's transaction, never on the one read above, so a
    // share or unshare made meanwhile is kept
    const people = notify === undefined && agent === undefined ? undefined : (row: Session): Participant[] => {
      let participants = row.participants;
      if (notify !== undefined) { participants = participants.map((p) => (p.actor === by ? { ...p, notify } : p)); }
      if (agent !== undefined) {
        const old = agentActorId(row.agent);
        participants = [...participants.filter((p) => p.actor !== old && p.actor !== agent.id), { actor: agent.id, role: 'agent', notify: 'none', joinedAt: this.#deps.clock() }];
      }
      return participants;
    };
    if (priority !== undefined) { await this.#setPriority(id, priority, by); }
    const title = owned.title?.trim();
    // the chat's instance choice: each system named is set (or cleared with null), the others kept
    const instances = owned.instances === undefined ? undefined : patchInstances(session.instances, owned.instances);
    const updated = await this.#saveWith(id, people, {
      ...(instances === undefined ? {} : { instances }),
      ...(title === undefined || title === '' ? {} : { title }),
      ...(owned.systems === undefined ? {} : { systems: owned.systems }),
      ...(owned.agent === undefined ? {} : { agent: owned.agent }),
      ...(owned.archived === undefined ? {} : { archived: owned.archived }),
      // "Only answer when someone addresses it" (`chat/reply.ts`)
      ...(owned.addressedOnly === undefined ? {} : { addressedOnly: owned.addressedOnly }),
      // the chat list's folder; `null` takes it out (cleared below)
      ...(owned.folder === undefined || owned.folder === null || owned.folder.trim() === '' ? {} : { folder: owned.folder.trim() }),
      ...(model === undefined || model === null ? {} : { model }),
      ...(mode === undefined || mode === null ? {} : { mode }),
      ...(contextor === undefined || contextor === null ? {} : { contextor }),
      // the chat mode picker's choice (build 6 feedback: it was dropped here, so the picker never saved it)
      ...(fnMode === undefined || fnMode === null ? {} : { fnMode }),
      ...(instructions === undefined || instructions === null ? {} : { instructions }),
      // how hard the model reasons here (`reasoning.ts`); an empty one is none
      ...(reasoning === undefined || reasoning === null || Object.keys(reasoning).length === 0 ? {} : { reasoning }),
      // "Use citations": the next message tells the model when it changed (`chat/cite-rule.ts`)
      ...(citations === undefined ? {} : { citations }),
      // the chat's own compaction settings (`records/compaction.ts`); an empty one is none
      ...(compactionSettings === undefined || compactionSettings === null || Object.keys(compactionSettings).length === 0 ? {} : { compactionSettings }),
    });
    const result = await this.#clear(updated, {
      model: model === null, mode: mode === null, contextor: contextor === null, fnMode: fnMode === null, instructions: instructions === null,
      reasoning: reasoning === null || (reasoning !== undefined && Object.keys(reasoning).length === 0),
      compactionSettings: compactionSettings === null || (compactionSettings !== undefined && Object.keys(compactionSettings).length === 0),
      folder: owned.folder === null,
      instances: owned.instances !== undefined && instances === undefined,
    });
    this.#deps.log.info('chat.session.updated', { session: id, by, fields: Object.keys(patch) });
    if (options.explicit === true) { await this.#changeNote(session, result, by); }
    return result;
  }

  /**
   * The line a person's own change of the chat's settings leaves in the chat (a `settings-change` note): what changed
   * of what the model gets, each old → new. Nothing for a change that leaves those as they were.
   */
  async #changeNote(before: Session, after: Session, by: ActorId): Promise<void> {
    const changes = describeChanges(before, after);
    if (changes.length === 0) { return; }
    const note: ChatMessage = {
      id: mintId('message', this.#deps.random), session: after.id, turn: mintId('turn', this.#deps.random), author: by, role: 'note',
      parts: [{ type: 'settings-change', by, changes }], runs: [], status: 'done', replyAll: false, answerers: [], createdAt: this.#deps.clock(),
    };
    await this.#deps.store.table('messages').insert(note);
    this.#deps.bus.publish('message', { message: note });
  }

  async delete(id: SessionId, by: ActorId): Promise<boolean> {
    const session = await this.require(id, by);
    if (session.owner !== by) { throw new ChatError('forbidden', 'Only the owner can delete this session.'); }
    const { store, runs, bus, log } = this.#deps;
    // its queued work leaves the queue on every hub first (no hub starts it meanwhile); cancelling each run settles it
    await runs.cancelSessionWork(id);
    for (const run of await this.#active(id)) {
      if (run.allowed.cancel) { await runs.cancel(run.id, by); }
    }
    const { removed, forks } = await store.tx(async (tx) => {
      let count = 0;
      // its A/B compares' forks go with it (`Session.forkOf`)
      const forks = (await allRows(tx.table('sessions'), { where: { forkOf: id } })).map((fork) => fork.id);
      for (const gone of [id, ...forks]) {
        // one statement each: a long chat's messages are never read to be deleted
        const messages = await tx.table('messages').removeWhere({ session: gone });
        if (gone === id) { count = messages; }
        await tx.table('deliveries').removeWhere({ session: gone });
        await tx.table('stateFields').removeWhere({ session: gone });
        await tx.table('sessions').remove(gone);
      }
      // the people it was shared with stop finding it
      for (const person of audienceOf(session)) { await tx.table('sessionShares').remove({ session: id, user: person }); }
      await tx.table('fileUses').removeWhere({ kind: 'chat', holder: id });
      await tx.table('priorityRules').remove(sessionPriorityRule(id));
      return { removed: count, forks };
    });
    bus.publish('session.deleted', { session: id, participants: audienceOf(session) });
    // what else holds its text (model calls, runs, turns, compactions, traces) goes too; what a run still settling needs
    // stays, and the retention sweep finishes it (`execution/retention.ts`)
    const left: Record<string, number> = {};
    for (const gone of [id, ...forks]) {
      try {
        for (const [table, count] of Object.entries(await forgetChat(store, gone))) left[table] = (left[table] ?? 0) + count;
      } catch (error) {
        log.warn('chat.session.forget-failed', { session: gone, error: messageOf(error) });
      }
    }
    log.info('chat.session.deleted', { session: id, by, messages: removed, removed: left });
    return true;
  }

  async messages(session: SessionId, viewer: ActorId, query: Compact<Omit<MessageListQuery, 'session'>>): Promise<Page<ChatMessage>> {
    await this.require(session, viewer);
    const page = await this.#deps.store.table('messages').find({
      where: { session }, order: [['createdAt', 'desc']], limit: query.limit ?? this.#deps.settings.chat.FNLOOM_MESSAGE_PAGE, cursor: query.cursor,
    });
    return { items: page.items.map((m) => this.#streams.overlay(m)), ...(page.cursor === undefined ? {} : { cursor: page.cursor }) };
  }

  async controls(session: SessionId): Promise<SessionControls> {
    const active = await this.#active(session);
    const last = await this.lastTurn(session);
    const root = last?.root === undefined ? undefined : await this.#deps.store.table('runs').get(last.root);
    return {
      pause: active.some((r) => r.allowed.pause && r.status !== 'paused'),
      cancel: active.some((r) => r.allowed.cancel),
      uncancellable: active.filter((r) => !r.allowed.cancel).map((r) => r.id),
      undoLastTurn: active.length === 0 && last !== undefined && (last.status === 'done' || last.status === 'failed' || last.status === 'cancelled'),
      continueLastTurn: active.length === 0 && last !== undefined && continuableTurn(last, root),
      ...(active.length === 0 && last?.status === 'failed' && root?.outcome?.status === 'failed' && root.outcome.error.limit !== undefined ? { lastLimit: root.outcome.error.limit } : {}),
      runs: active.map((r) => ({ run: r.id, fn: r.fn, status: r.status, pause: r.allowed.pause && r.status !== 'paused', resume: r.status === 'paused', cancel: r.allowed.cancel })),
    };
  }

  async control(session: SessionId, action: SessionControlAction, by: ActorId, runs?: readonly RunId[]): Promise<SessionControls> {
    refuseViewer(await this.require(session, by), by);
    const chosen = runs === undefined ? undefined : new Set(runs);
    const all = await this.#active(session);
    const active = all.filter((run) => chosen === undefined || chosen.has(run.id));
    const results = await Promise.all(active.map(async (run): Promise<boolean> => {
      switch (action) {
        case 'pause': return run.allowed.pause && run.status !== 'paused' ? (await this.#deps.runs.pause(run.id, by, { person: true })).accepted : false;
        case 'cancel': return run.allowed.cancel ? (await this.#deps.runs.cancel(run.id, by, { person: true })).accepted : false;
        case 'resume':
          if (run.status !== 'paused') { return false; }
          await this.#deps.runs.resume(run.id, by);
          return true;
      }
    }));
    const accepted = results.filter(Boolean).length;
    // the session reads paused once every run that can pause is (pausing one of several leaves it running)
    const pausedNow = new Set(active.filter((_, i) => action === 'pause' && results[i] === true).map((run) => run.id));
    const allPaused = all.filter((run) => run.allowed.pause).every((run) => run.status === 'paused' || pausedNow.has(run.id));
    if (accepted > 0 && action !== 'cancel') { await this.save(session, { status: action === 'pause' && allPaused ? 'paused' : 'running' }); }
    this.#deps.log.info('chat.session.control', { session, action, by, runs: active.length, accepted, chosen: runs?.length });
    const controls = await this.controls(session);
    this.#deps.bus.publish('session.controls', { session, controls });
    return controls;
  }

  /**
   * Send a session's controls again whenever one of its runs starts, settles, pauses or changes what it allows, so
   * the stop and pause menu lists the runs of a turn while it runs. Updates in one tick go out as one. The unsubscribe.
   */
  follow(): () => void {
    const due = new Set<SessionId>();
    return this.#deps.bus.subscribe('run.update', ({ session, update }) => {
      if (session === undefined || (update.type !== 'status' && update.type !== 'allowed') || due.has(session)) { return; }
      due.add(session);
      queueMicrotask(() => {
        due.delete(session);
        this.controls(session).then(
          (controls) => { this.#deps.bus.publish('session.controls', { session, controls }); },
          (error: unknown) => { this.#deps.log.warn('chat.session.controls.failed', { session, error: messageOf(error) }); },
        );
      });
    });
  }

  async presence(presence: Omit<Presence, 'lastActiveAt'>): Promise<void> {
    await this.require(presence.session, presence.user);
    this.#presence.report(presence);
  }

  async active(session: SessionId): Promise<boolean> {
    return Promise.resolve(this.#presence.active(session));
  }

  /** The session's latest turn (undone or not). */
  async lastTurn(session: SessionId): Promise<Turn | undefined> {
    return (await this.#deps.store.table('turns').find({ where: { session }, order: [['createdAt', 'desc']], limit: 1 })).items[0];
  }

  /** A session the actor is in; refused as not found otherwise (so its existence isn't revealed). */
  async require(id: SessionId, actor: ActorId): Promise<Session> {
    const session = await this.get(id, actor);
    if (session === undefined) { throw new ChatError('not-found', 'No such session.'); }
    return session;
  }

  /** Change some of a session's fields (and its `updatedAt`), and tell its people. */
  async load(id: SessionId, loaded: { tools?: readonly QualifiedName[]; context?: readonly QualifiedName[]; details?: Readonly<Record<QualifiedName, Detail>> }): Promise<Session> {
    const updated = await this.save(id, {
      ...(loaded.tools === undefined ? {} : { tools: [...loaded.tools] }), ...(loaded.context === undefined ? {} : { context: [...loaded.context] }),
      ...(loaded.details === undefined ? {} : { loadDetails: { ...loaded.details } }),
    });
    this.#deps.log.info('chat.session.loaded', { session: id, tools: updated.tools.length, context: updated.context.length });
    return updated;
  }

  async chooseInstances(id: SessionId, system: SystemName, instances: readonly InstanceName[]): Promise<Session> {
    const session = await this.#deps.store.table('sessions').get(id);
    if (session === undefined) { throw new ChatError('not-found', 'No such session.'); }
    return this.save(id, { instances: patchInstances(session.instances, { [system]: [...instances] }) ?? {} });
  }

  async save(id: SessionId, patch: Partial<Omit<Session, 'id' | 'updatedAt'>>): Promise<Session> {
    const session = await this.#deps.store.table('sessions').update(id, { ...patch, updatedAt: this.#deps.clock() });
    this.changed(session);
    return session;
  }

  /** `save`, with the participants (when `people` is given) worked out from the row read in the same transaction. */
  async #saveWith(id: SessionId, people: ((row: Session) => Participant[]) | undefined, patch: Partial<Omit<Session, 'id' | 'updatedAt' | 'participants'>>): Promise<Session> {
    if (people === undefined) { return this.save(id, patch); }
    const session = await this.#deps.store.tx(async (tx) => {
      const row = await tx.table('sessions').get(id);
      if (row === undefined) { throw new ChatError('not-found', 'No such session.'); }
      return tx.table('sessions').update(id, { ...patch, participants: people(row), updatedAt: this.#deps.clock() });
    });
    this.changed(session);
    return session;
  }

  async #setPriority(session: SessionId, priority: Priority, by: ActorId): Promise<void> {
    const rules = this.#deps.store.table('priorityRules');
    const id = sessionPriorityRule(session);
    const existing = await rules.get(id);
    await rules.put({ ...(existing ?? {}), id, target: { scope: 'session', session }, default: priority, setBy: by });
  }

  /** Take the session's own model, mode, contextor, fn mode or system prompt away (each `true` one), so its agent fn's choice applies again. */
  async #clear(session: Session, clear: { readonly model: boolean; readonly mode: boolean; readonly contextor: boolean; readonly fnMode: boolean; readonly instructions: boolean; readonly reasoning?: boolean; readonly compactionSettings: boolean; readonly folder: boolean; readonly instances?: boolean }): Promise<Session> {
    const gone = (clear.model && session.model !== undefined) || (clear.mode && session.mode !== undefined) || (clear.contextor && session.contextor !== undefined)
      || (clear.fnMode && session.fnMode !== undefined) || (clear.instructions && session.instructions !== undefined) || (clear.compactionSettings && session.compactionSettings !== undefined) || (clear.folder && session.folder !== undefined)
      || (clear.instances === true && session.instances !== undefined) || (clear.reasoning === true && session.reasoning !== undefined);
    if (!gone) { return session; }
    // the whole row is written back, so it is read in the same transaction: a share made meanwhile is kept
    const cleared = await this.#deps.store.tx(async (tx) => {
      const row = await tx.table('sessions').get(session.id);
      if (row === undefined) { throw new ChatError('not-found', 'No such session.'); }
      const { model, mode, contextor, fnMode, instructions, reasoning, compactionSettings, folder, instances, ...rest } = row;
      return tx.table('sessions').put({
        ...rest,
        ...(clear.model || model === undefined ? {} : { model }),
        ...(clear.mode || mode === undefined ? {} : { mode }),
        ...(clear.contextor || contextor === undefined ? {} : { contextor }),
        ...(clear.fnMode || fnMode === undefined ? {} : { fnMode }),
        ...(clear.instructions || instructions === undefined ? {} : { instructions }),
        ...(clear.reasoning === true || reasoning === undefined ? {} : { reasoning }),
        ...(clear.compactionSettings || compactionSettings === undefined ? {} : { compactionSettings }),
        ...(clear.folder || folder === undefined ? {} : { folder }),
        ...(clear.instances === true || instances === undefined ? {} : { instances }),
      });
    });
    this.changed(cleared);
    return cleared;
  }

  /**
   * Cancel what a person started in a chat and is still going: in the chat, its A/B compare forks and its subagents'
   * chats (`forkOf`). Cancelling a run settles it, which ends what it waits on (its approvals) and its subagents.
   */
  async #stopWorkOf(session: SessionId, person: ActorId, by: ActorId): Promise<void> {
    const { store, runs, log } = this.#deps;
    const chats = [session, ...(await allRows(store.table('sessions'), { where: { forkOf: session } })).map((fork) => fork.id)];
    const going = await allRows(store.table('runs'), { where: { session: { in: chats }, actor: person, status: { in: ACTIVE_RUN_STATUSES } } });
    let cancelled = 0;
    for (const run of going) {
      if (run.allowed.cancel && (await runs.cancel(run.id, by)).accepted) { cancelled++; }
    }
    if (going.length > 0) { log.info('chat.session.unshared.work', { session, person, runs: going.length, cancelled }); }
  }

  async #active(session: SessionId): Promise<Run[]> {
    return allRows(this.#deps.store.table('runs'), { where: { session, status: { in: ACTIVE_RUN_STATUSES } } });
  }

  /** Tell a session's people it changed. */
  changed(session: Session): void {
    // a subagent's chat is never listed, so its people's lists don't hear of it (whoever has it open still does)
    this.#deps.bus.publish('session.changed', { session: SessionSummary.parse(session), participants: session.subagentOf === undefined ? audienceOf(session) : [] });
  }
}
