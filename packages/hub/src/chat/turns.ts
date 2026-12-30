/**
 * Turns: a user message (or a `!` invocation) and everything it caused. Sending resolves mentions to their LLM text,
 * resolves the turn's priority and budgets, adds the hub's extras and the hooks' blocks, works out who answers, stores
 * the turn and message together, and wakes each answering agent (moving any agent still busy in the session to the
 * background first, so it can answer the new message). Agents' answers stream through `begin`, `stream` and
 * `finish`; `settle` closes the turn and tells people who are away.
 */
import {
  ACTIVE_RUN_STATUSES, CITE_MARKER, notifiedMessageXml, type NotifiedVia, receivedMessageXml, type ReceivedFrom, isHiddenPart, isSettled, limitWords, SUBAGENT_KEY, NOTIFICATION_BODY, type Citation, mintId, splitName, type ActorId, type CompareVariantInput, type HoldAction, type AgentActor, type Asker, type ChatMessage, type ClientInfo, type InstanceName, type Json, type MessageId, type MessagePart, type OutgoingPart, type SuggestionRecord,
  flow, Timeline, type QualifiedName, type ResolvedLimits, type Run, type RunId, type RunSettled, type Session, type SessionId, type SystemName, type Turn, type TurnId, type TurnStart, type UserInfo,
} from '@fnloom/core';
import type { AccessScope } from '../access/index.ts';
import { seesContextNamed } from '../access/scope.ts';
import { cacheMissOf } from './cache.ts';
import { loadedFnsIn, suggestedAfter } from './enrich.ts';
import { fileReaders } from './files.ts';
import { finishedParts } from './streams.ts';
import { citeParts, nextCiteNumber, resolveCites, streamedCite } from './cites.ts';
import type { ChatDeps } from './deps.ts';
import { ChatError, messageOf } from './errors.ts';
import { noAccount } from '../execution/errors.ts';
import { AGENT_KIND } from '../execution/index.ts';
import { isAttached, type AttachedPart, type MentionService, type MessageEnricher, type NotificationService, type PresenceTracker, type ReplyRule, type TurnEnd, type TurnService } from './index.ts';
import type { People } from './people.ts';
import { continuableTurn, UNTITLED, type StoreSessionService } from './sessions.ts';
import type { StoreCompareService } from './compare.ts';
import { SubagentNotResumable, type StoreSubagentService } from './subagents.ts';
import type { StreamBuffer, StreamedText } from './streams.ts';
import { runningChat } from './setting-policy.ts';
import { allowsFn, allowsSystem, clip, escapeAttribute, escapeBody, participantOf, peopleOf, refuseViewer, unansweredMessages, unmark } from './support.ts';
import { allRows } from '../store/rows.ts';
import { dropChatSuggestions, type ChatSuggester } from './chat-suggestions.ts';
import { clockSkew, timeInfo } from '../execution/time.ts';

/** The words of a message a person would read: its text, mention labels and commands. Used for titles, hooks and suggestions. */
export function plainText(parts: readonly MessagePart[]): string {
  return parts.map((part) => {
    switch (part.type) {
      case 'text': return part.text.replace(CITE_MARKER, '');
      case 'mention': return `@${part.label}`;
      case 'command': return `/${splitName(part.context).local}${Object.values(part.args).map((a) => ` ${a}`).join('')}`;
      case 'invocation': return `!${part.fn}`;
      case 'file': return part.name;
      case 'link': return part.link.title ?? '';
      case 'attachment': return part.title;
      case 'reasoning': case 'extra': case 'hook': case 'input-answer': case 'call': case 'systems-changed': case 'kept-effects': case 'loaded-for-you': case 'told': case 'settings-change': return '';
    }
  }).join('').trim();
}

/** Whether a message has nothing a person reads: only hidden parts (and reasoning) and no files (the chat shows it in debug mode only). */
export function hiddenMessage(message: Pick<ChatMessage, 'parts'>): boolean {
  return message.parts.every((part) => part.type === 'reasoning' || isHiddenPart(part));
}

/** The session as a turn finds it, so undoing the turn can put it back. */
export function startOf(session: Pick<Session, 'transcript' | 'tools' | 'context' | 'selection' | 'suggested' | 'announcedSystems' | 'citationsTold' | 'instructionsTold' | 'compacted'>): TurnStart {
  return {
    transcript: session.transcript.length, tools: [...session.tools], context: [...session.context], ...(session.selection === undefined ? {} : { selection: session.selection }),
    ...(session.suggested === undefined ? {} : { suggested: [...session.suggested] }),
    ...(session.announcedSystems === undefined ? {} : { announcedSystems: session.announcedSystems }),
    ...(session.citationsTold === undefined ? {} : { citationsTold: session.citationsTold }),
    ...(session.instructionsTold === undefined ? {} : { instructionsTold: session.instructionsTold }),
    ...(session.compacted === undefined ? {} : { compacted: session.compacted }),
  };
}

/** How a settled run ends its turn. */
function turnEndOf(settled: RunSettled): TurnEnd {
  switch (settled.status) {
    case 'done': case 'background': return 'done';
    case 'failed': return 'failed';
    case 'cancelled': return 'cancelled';
  }
}

/** The collaborators a turn service works with. */
export interface TurnParts {
  readonly sessions: StoreSessionService;
  readonly people: People;
  readonly mentions: MentionService;
  readonly enricher: MessageEnricher;
  readonly reply: ReplyRule;
  readonly notifications: NotificationService;
  readonly presence: PresenceTracker;
  readonly streams: StreamBuffer;
  readonly compare: StoreCompareService;
  /** Subagents: a person's message to a stopped one carries it on (made after the turns, so read when needed). */
  readonly subagents: () => Pick<StoreSubagentService, 'tell'>;
  /** Chat suggestions after an agent's turn; absent: none are offered. */
  readonly suggester?: ChatSuggester;
}

/**
 * How long after a run of a chat ends its held messages are looked at, so the run's `<background-result>` reaches the
 * transcript first (a run that reports back releases them at once, through `followUp`).
 */
const HOLD_GRACE = 1_500;

/** How long a send's timeline waits for its agent's first step to take it on (`prep`) before it is dropped. */
const PREP_KEPT = 5 * 60_000;

/** Turns on the store. */
export class StoreTurnService implements TurnService {
  readonly #deps: Pick<ChatDeps, 'store' | 'clock' | 'random' | 'bus' | 'log' | 'settings' | 'runs' | 'agents' | 'limits' | 'catalog' | 'access' | 'files' | 'vault'>;
  readonly #parts: TurnParts;
  /** Each send's timeline until its agent's first step takes it (`prep`), with when it was kept. */
  readonly #prep = new Map<TurnId, { readonly timeline: Timeline; readonly at: number }>();

  constructor(deps: Pick<ChatDeps, 'store' | 'clock' | 'random' | 'bus' | 'log' | 'settings' | 'runs' | 'agents' | 'limits' | 'catalog' | 'access' | 'files' | 'vault'>, parts: TurnParts) {
    this.#deps = deps;
    this.#parts = parts;
  }

  async send(input: {
    session: SessionId; author: ActorId; parts: OutgoingPart[]; replyTo?: MessageId; replyAll?: boolean; client: ClientInfo; variants?: readonly CompareVariantInput[] | undefined;
    received?: ReceivedFrom | undefined;
    notified?: NotifiedVia | undefined;
    /** The sending browser's id for the message, carried on its live event only (`SessionEvent`). */
    clientId?: string | undefined;
    waitFor?: readonly RunId[] | undefined;
  }): Promise<{ turn: TurnId; message: ChatMessage }> {
    if (!input.parts.some((part) => part.type !== 'text' || part.text.trim() !== '')) { throw new ChatError('invalid', 'A message needs something in it.'); }
    // each step of the send, timed: the agent's first step goes on with it until its request goes out (`prep`)
    const timeline = new Timeline();
    const { session, user, asker } = await timeline.span('begin', () => this.#begin(input.session, input.author, input.client));
    // a subagent's own chat: the person talks to it while it works, in its turn (`#toSubagent`)
    if (session.subagent !== undefined) { return this.#toSubagent(session, input, asker.actor); }
    // an A/B compare: the variants answer, each in a fork of the chat, instead of its agents (`chat/compare.ts`)
    const variants = input.variants;
    const turn = mintId('turn', this.#deps.random);
    // what doesn't wait on each other runs at once: the checks of what was sent, its mentions, the turn's limits; files
    // are kept once the checks pass (a refused message keeps none), and the extras need the message's text
    const { repliedTo, access, commands: commanded, files: parts, limits, enrich: extras } = await flow({ timeline })
      .step('compare', () => (variants === undefined ? undefined : this.#parts.compare.check(variants)))
      .step('repliedTo', () => (input.replyTo === undefined ? undefined : this.#repliedTo(session, input.replyTo)))
      .step('access', () => this.#deps.access.scope(input.author))
      .step('commands', ['access'], ({ access: scope }) => this.#commands(session, input.parts, scope))
      .step('mentions', () => this.#parts.mentions.resolve({ session, asker, parts: input.parts }))
      .step('files', ['compare', 'repliedTo', 'commands', 'mentions'], ({ mentions }) => this.#keepFiles(session, asker.actor, mentions))
      .step('limits', () => this.#deps.limits.resolve({ user, session: session.id, turn }))
      .step('enrich', ['files'], ({ files }) => this.#parts.enricher.enrich({ session, turn, text: plainText(files), user, trace: timeline.under('enrich') }))
      .run();
    const text = plainText(parts);
    const { parts: extraParts, suggestions, announcedSystems } = extras;
    const now = this.#deps.clock();
    const draft: ChatMessage = {
      id: mintId('message', this.#deps.random), session: session.id, turn, author: input.author, role: 'user', parts: [...parts, ...extraParts], runs: [], status: 'done',
      ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }), replyAll: input.replyAll ?? false, answerers: [], createdAt: now,
      ...(suggestions === undefined ? {} : { suggestions }),
      ...(variants === undefined ? {} : { compared: true as const }),
      ...(input.received === undefined ? {} : { received: input.received }),
      ...(input.notified === undefined ? {} : { notified: input.notified }),
    };
    const answerers = variants === undefined ? this.#parts.reply.answerers({ session, message: draft, ...(repliedTo === undefined ? {} : { repliedTo }) }) : [];
    // "Wait for these": the chat's runs still going hold the message (no agent is woken until they end); a message
    // sent without waiting sends any held one now, and joins its turn like any message sent while an agent answers
    const answered = variants === undefined && answerers.length > 0;
    const waiting = answered && input.waitFor !== undefined ? await this.#stillGoing(session.id, input.waitFor) : [];
    const heldTurn = waiting.length > 0 ? (await this.#heldTurns(session.id))[0] : undefined;
    if (answered && waiting.length === 0) { for (const held of await this.#heldTurns(session.id)) { await this.#release(held.id, 'now'); } }
    const { unanswered: covers, busy } = await flow({ timeline })
      // the messages still unanswered: this one takes over from them, and its answer covers each, by name
      .step('unanswered', async () => (answerers.length > 0 ? (await unansweredMessages(this.#deps.store, session.id)).map((earlier) => earlier.id) : []))
      // the chat's agent is answering already: this message joins its turn (it reads it at its next step), so nothing
      // is interrupted and no new turn starts
      .step('busy', async () => {
        const answering = variants === undefined && answerers.length > 0 && waiting.length === 0 ? (await this.#answering(session))[0] : undefined;
        return answering !== undefined && (await this.#deps.store.table('turns').get(answering.turn))?.status === 'running' ? answering : undefined;
      })
      .run();
    const holding = heldTurn === undefined ? waiting : [...new Set([...(heldTurn.waitingFor ?? []), ...waiting])];
    const hold = waiting.length === 0 ? {} : { hold: { runs: holding, state: 'waiting' as const } };
    const message: ChatMessage = busy !== undefined ? { ...draft, turn: busy.turn, answerers: [...answerers], joined: true }
      : heldTurn !== undefined ? { ...draft, turn: heldTurn.id, answerers: [...answerers], joined: true, ...hold }
        : { ...draft, answerers: [...answerers], ...(covers.length === 0 ? {} : { covers }), ...hold };
    const record = { ...this.#turn({ id: turn, session, message: message.id, user, actor: asker.actor, client: input.client, limits, running: answerers.length > 0 || variants !== undefined }), ...(waiting.length === 0 ? {} : { waitingFor: holding }) };
    const { loads } = await flow({ timeline })
      // the next message clears the suggestions offered before it, in the transaction that adds it and from the row read
      // there: suggestions kept while this message was being made are cleared too (`chat/chat-suggestions.ts`)
      .step('store', async () => {
        const cleared = await this.#deps.store.tx(async (store) => {
          if (heldTurn !== undefined) { await store.table('turns').update(heldTurn.id, { waitingFor: holding }); } else if (busy === undefined) { await store.table('turns').insert(record); }
          await store.table('messages').insert(message);
          // what the model is now told of the systems is kept with the message that tells it, so it is never told twice
          if (announcedSystems !== undefined) { await store.table('sessions').update(session.id, { announcedSystems }); }
          return dropChatSuggestions(store, session.id);
        });
        this.#deps.log.info('chat.turn.sent', { session: session.id, turn, message: message.id, answerers: answerers.length, parts: message.parts.length });
        this.#deps.bus.publish('message', { message, ...(input.clientId === undefined ? {} : { clientId: input.clientId }) });
        if (cleared) { this.#deps.bus.publish('chat.suggestions', { session: session.id, texts: [] }); }
      })
      .step('loads', () => this.#loads(session, extraParts, access, parts))
      .run();
    const saved = await timeline.span('save', () => this.#parts.sessions.save(session.id, {
      ...this.#sessionAfterSend(session, message, text, loads, commanded),
      // what the model now knows about the systems (`chat/announce.ts`)
      ...(announcedSystems === undefined ? {} : { announcedSystems }),
      ...(variants === undefined ? {} : { status: 'running' as const }),
      // a held message starts nothing yet: the chat is as busy as it was
      ...(waiting.length === 0 ? {} : { status: session.status }),
    }), ['store', 'loads']);
    await timeline.span('notify', () => this.#notifyMessage(session, message, repliedTo));
    if (busy !== undefined) { return this.#joined(session, message, busy); }
    if (waiting.length > 0) {
      this.#deps.log.info('chat.turn.held', { session: session.id, turn: message.turn, message: message.id, runs: holding.length });
      // a run may have ended while the message was being kept
      await this.#checkHeld(session.id);
      return { turn: message.turn, message };
    }
    if (variants === undefined) {
      // the agent's first step takes the timeline on (`prep`)
      if (answerers.length > 0) { this.#keepPrep(turn, timeline); }
      await timeline.span('wake', () => this.#wake(session, record, answerers));
    } else {
      const end = await this.#parts.compare.fork({ session: saved, turn: record, variants });
      if (end !== undefined) { await this.settle(turn, end); }
    }
    return { turn, message };
  }

  prep(turn: TurnId): Timeline | undefined {
    const kept = this.#prep.get(turn);
    this.#prep.delete(turn);
    return kept?.timeline;
  }

  /** Keep a send's timeline for its agent's first step (`prep`); ones no step took for a while are dropped. */
  #keepPrep(turn: TurnId, timeline: Timeline): void {
    const now = performance.now();
    for (const [id, kept] of this.#prep) { if (now - kept.at > PREP_KEPT) { this.#prep.delete(id); } }
    this.#prep.set(turn, { timeline, at: now });
  }

  /**
   * A message sent while the chat's agent answers an earlier one: it joins that turn. The agent reads it at its next
   * step (after the calls it waits on), its pending calls and their cards stay where they are, and its answer, in the
   * same turn, answers both; nothing is said about it in the chat. Should the agent have finished meanwhile, it is
   * woken for the message in a turn of its own.
   */
  async #joined(session: Session, message: ChatMessage, busy: Run): Promise<{ turn: TurnId; message: ChatMessage }> {
    const { store, log } = this.#deps;
    log.info('chat.turn.joined', { session: session.id, turn: busy.turn, run: busy.id, message: message.id });
    const now = await store.table('runs').get(busy.id);
    if (now !== undefined && isSettled(now.status)) {
      // it finished before it could read it: it reads it now, in a turn of its own
      const row = await store.table('sessions').get(session.id);
      const content = message.received === undefined && message.notified === undefined ? plainText(message.parts) : this.#parts.enricher.render(message);
      if (row !== undefined) { await store.table('sessions').update(session.id, { transcript: [...row.transcript, { role: 'user', content }] }); }
      await this.followUp({ turn: busy.turn, agent: busy.caller });
    }
    return { turn: busy.turn, message };
  }

  /**
   * A person's message in a subagent's chat, opened like any chat: it joins the turn the subagent is working on, and
   * the subagent reads it at its next step (it goes into its conversation after the replies of the calls it waits on),
   * so the person can steer it, answer it or tell it to wrap up while it works; no new turn starts, nothing is
   * interrupted, and its answer still goes back to the chat that started it. A subagent that stopped is carried on by
   * the message, as Continue does (`StoreSubagentService.tell`): its last limits, the message as what to do next, and
   * its answer back to the chat that started it.
   */
  async #toSubagent(session: Session, input: { author: ActorId; parts: OutgoingPart[]; received?: ReceivedFrom | undefined; notified?: NotifiedVia | undefined; clientId?: string | undefined }, actor: ActorId): Promise<{ turn: TurnId; message: ChatMessage }> {
    const { store, clock, random, log, bus } = this.#deps;
    const working = (await allRows(store.table('runs'), { where: { session: session.id, key: SUBAGENT_KEY, status: { in: ACTIVE_RUN_STATUSES } } }))[0];
    if (working === undefined) { return this.#carryOnSubagent(session, input); }
    const parts = await this.#keepFiles(session, actor, input.parts.flatMap((part): MessagePart[] => (part.type === 'text' ? [{ type: 'text', text: part.text }] : part.type === 'file' ? [{ type: 'file', ref: part.ref, name: part.name }] : [])));
    const text = plainText(parts).trim();
    const message: ChatMessage = {
      id: mintId('message', random), session: session.id, turn: working.turn, author: input.author, role: 'user', parts, runs: [], status: 'done', replyAll: false, answerers: [], createdAt: clock(),
      ...(input.received === undefined ? {} : { received: input.received }),
      ...(input.notified === undefined ? {} : { notified: input.notified }),
    };
    const person = await store.table('actors').get(input.author);
    const who = person?.kind === 'user' ? ` from="${escapeAttribute(person.name)}"` : '';
    // another chat's agent wrote it (`hub/chat_send`): it reads as that chat's, never as the person's
    const note = input.received !== undefined ? receivedMessageXml(input.received, text)
      // the person answered a notice it sent (`hub/notify_me`): which button, or their reply
      : input.notified !== undefined ? notifiedMessageXml(input.notified, text)
      : `<person_message${who} note="The person you work for wrote this while you work: read it, and follow it before you go on.">\n${escapeBody(text)}\n</person_message>`;
    await store.tx(async (tx) => {
      await tx.table('messages').insert(message);
      const row = await tx.table('sessions').get(session.id);
      if (row !== undefined) { await tx.table('sessions').update(session.id, { transcript: [...row.transcript, { role: 'user', content: note }] }); }
    });
    bus.publish('message', { message, ...(input.clientId === undefined ? {} : { clientId: input.clientId }) });
    log.info('chat.subagent.told', { session: session.id, turn: working.turn, run: working.id, message: message.id });
    return { turn: working.turn, message };
  }

  /** A person's message to a stopped subagent: it carries on with the message as what to do next (`#toSubagent`). */
  async #carryOnSubagent(session: Session, input: { author: ActorId; parts: OutgoingPart[]; received?: ReceivedFrom | undefined }): Promise<{ turn: TurnId; message: ChatMessage }> {
    if (input.parts.some((part) => part.type !== 'text')) { throw new ChatError('invalid', 'This subagent has stopped: write what it should do next, and it carries on. Files can\'t go with that message.'); }
    const text = input.parts.map((part) => (part.type === 'text' ? part.text : '')).join('\n').trim();
    try {
      const { turn, message } = await this.#parts.subagents().tell(session, text, input.author, input.received);
      return { turn: turn.id, message };
    } catch (error) {
      if (error instanceof SubagentNotResumable) { throw new ChatError('conflict', error.message); }
      throw error;
    }
  }

  /**
   * A subagent's first message (`hub/subagent`, `chat/subagents.ts`): the command its caller wrote, sent into the
   * subagent's own chat as a message is, so it is read the same way: the hub's extras (the time, the systems), the
   * suggested and loaded fns and context, the person's recalled memories and the hooks' blocks. It is written by the
   * calling agent for the person, and makes the subagent's turn (under `parentTurn`, with `limits`), whose agent the
   * caller starts. Nobody is notified of it.
   */
  async subagentTurn(input: {
    session: Session; author: ActorId; text: string; user: UserInfo; actor: ActorId; client?: ClientInfo | undefined; limits: ResolvedLimits; parentTurn: TurnId;
    /** A stopped subagent carried on by another chat's message (`hub/chat_send`): this message is that one, received. */
    received?: ReceivedFrom | undefined;
  }): Promise<Turn> {
    const { session } = input;
    const turn = mintId('turn', this.#deps.random);
    const access = await this.#deps.access.scope(input.actor);
    const { parts: extraParts, suggestions, announcedSystems } = await this.#parts.enricher.enrich({ session, turn, text: input.text, user: input.user });
    const message: ChatMessage = {
      id: mintId('message', this.#deps.random), session: session.id, turn, author: input.author, role: 'user', parts: [{ type: 'text', text: input.text }, ...extraParts], runs: [], status: 'done',
      replyAll: false, answerers: [], createdAt: this.#deps.clock(), ...(suggestions === undefined ? {} : { suggestions }),
      ...(input.received === undefined ? {} : { received: input.received }),
    };
    const record: Turn = {
      ...this.#turn({ id: turn, session, message: message.id, user: input.user, actor: input.actor, client: input.client, limits: input.limits, running: true }),
      parentTurn: input.parentTurn,
    };
    await this.#deps.store.tx(async (store) => {
      await store.table('turns').insert(record);
      await store.table('messages').insert(message);
      if (announcedSystems !== undefined) { await store.table('sessions').update(session.id, { announcedSystems }); }
    });
    this.#deps.bus.publish('message', { message });
    await this.#parts.sessions.save(session.id, {
      ...this.#sessionAfterSend(session, message, input.text, await this.#loads(session, extraParts, access), []),
      ...(announcedSystems === undefined ? {} : { announcedSystems }), status: 'running',
    });
    this.#deps.log.info('chat.subagent.turn', { session: session.id, turn, parentTurn: input.parentTurn, parts: message.parts.length });
    return record;
  }

  /**
   * The person's own run in the chat, as its own turn: it starts no agent and closes with the run (`#settleWith`), so
   * nothing waits on an answer, no time limit is left ticking and no model is called until the person says something.
   */
  async invoke(input: { session: SessionId; author: ActorId; fn: QualifiedName; args: Json; on?: InstanceName | undefined; client: ClientInfo; rerunOf?: RunId | undefined }): Promise<{ turn: TurnId; run: RunId }> {
    const { session, user, asker } = await this.#begin(input.session, input.author, input.client);
    const fn = await this.#deps.catalog.fn(input.fn);
    const access = await this.#deps.access.scope(input.author);
    if (fn === undefined || !access.seesFn(fn)) { throw new ChatError('not-found', `No fn ${input.fn}.`); }
    const connection = access.connection(fn, input.args);
    if (connection?.state === 'missing') { throw new ChatError('unavailable', `${input.fn} acts as you: connect your account on the ${connection.page} page first.`); }
    if (connection?.state === 'no-account') { throw new ChatError('invalid', noAccount(input.fn, connection).message); }
    if (!allowsSystem(session, fn.system)) { throw new ChatError('unavailable', `The ${fn.system} system is not enabled in this session.`); }
    if (fn.available !== true) { throw new ChatError('unavailable', `${input.fn} can't be used now: ${fn.available.detail}.`); }
    const turn = mintId('turn', this.#deps.random);
    const limits = await this.#deps.limits.resolve({ user, session: session.id, turn });
    const messageId = mintId('message', this.#deps.random);
    const record = this.#turn({ id: turn, session, message: messageId, user, actor: asker.actor, client: input.client, limits, running: true });
    await this.#deps.store.table('turns').insert(record);
    let started: Awaited<ReturnType<ChatDeps['runs']['start']>>;
    try {
      started = await this.#deps.runs.start({
        fn: input.fn, args: input.args, turn, session: session.id, key: 'invoke', actor: input.author, caller: input.author, priority: limits.priority,
        ...(input.on === undefined ? {} : { on: input.on }), background: false, handlers: [], budget: { cost: limits.turn.cost, time: limits.turn.time },
        ...(input.rerunOf === undefined ? {} : { rerunOf: input.rerunOf }),
      });
    } catch (error) {
      // A run that never started must not leave its turn running forever.
      this.#deps.log.warn('chat.turn.invoke.refused', { session: session.id, turn, fn: input.fn, error: messageOf(error) });
      await this.settle(turn, 'failed');
      throw error;
    }
    const { run, settled } = started;
    const message: ChatMessage = {
      id: messageId, session: session.id, turn, author: input.author, role: 'user', parts: [{ type: 'invocation', run, fn: input.fn }], runs: [run], status: 'done',
      replyAll: false, answerers: [], createdAt: this.#deps.clock(),
    };
    const cleared = await this.#deps.store.tx(async (store) => {
      await store.table('turns').update(turn, { root: run });
      await store.table('messages').insert(message);
      return dropChatSuggestions(store, session.id);
    });
    this.#deps.log.info('chat.turn.invoked', { session: session.id, turn, fn: input.fn, run });
    this.#deps.bus.publish('message', { message });
    if (cleared) { this.#deps.bus.publish('chat.suggestions', { session: session.id, texts: [] }); }
    await this.#parts.sessions.save(session.id, { status: 'running' });
    this.#settleWith(turn, run, settled).catch((error: unknown) => { this.#deps.log.error('chat.turn.settle.failed', { turn, error: messageOf(error) }); });
    return { turn, run };
  }

  async begin(input: { turn: TurnId; author: ActorId; replyTo?: MessageId }): Promise<ChatMessage> {
    const turn = await this.#deps.store.table('turns').get(input.turn);
    if (turn?.session === undefined) { throw new ChatError('not-found', `No session turn ${input.turn}.`); }
    const replyTo = input.replyTo ?? turn.message;
    const message: ChatMessage = {
      id: mintId('message', this.#deps.random), session: turn.session, turn: turn.id, author: input.author, role: 'assistant', parts: [], runs: [], status: 'streaming',
      ...(replyTo === undefined ? {} : { replyTo }), replyAll: false, answerers: [], createdAt: this.#deps.clock(),
    };
    await this.#deps.store.table('messages').insert(message);
    const session = await this.#deps.store.table('sessions').get(turn.session);
    // with citations on, cites stream whole, numbered on from the chat's last one
    const cites = session?.citations === true ? { hold: this.#deps.settings.chat.FNLOOM_CITE_HOLD_CHARS, first: await nextCiteNumber(this.#deps.store, session, message.id) } : undefined;
    // a held value split across two deltas is still masked: the answer's text and reasoning each stream through their own mask
    const guard = this.#deps.vault?.guard;
    const masks = guard === undefined ? undefined : { text: guard.stream('chat-stream'), reasoning: guard.stream('chat-stream') };
    this.#parts.streams.open(message.id, turn.session, cites, masks);
    this.#deps.bus.publish('message', { message });
    return message;
  }

  stream(message: MessageId, delta: { text?: string; reasoning?: string }): void {
    const appended = this.#parts.streams.append(message, delta);
    if (appended === undefined) {
      this.#deps.log.debug('chat.stream.closed', { message });
      return;
    }
    this.#publishDelta(appended.streamed, message, appended);
  }

  /** What a message's vault masks still hold, sent out: before a fn call takes its place, and when the message is finished. */
  #flushStream(message: MessageId): void {
    const flushed = this.#parts.streams.flush(message);
    if (flushed.streamed !== undefined) { this.#publishDelta(flushed.streamed, message, flushed); }
  }

  /** A masked delta out to the browser: its reasoning, then its text. */
  #publishDelta(streamed: StreamedText, message: MessageId, delta: { readonly text: string; readonly reasoning: string }): void {
    if (delta.reasoning !== '') { this.#deps.bus.publish('message.reasoning', { session: streamed.session, message, text: delta.reasoning }); }
    if (delta.text !== '') { this.#publishText(streamed, message, delta.text); }
  }

  /** Streamed text out to the browser: as it is, or with citations on, held back from a `<cite` until it closes and the whole cite sent first. */
  #publishText(streamed: StreamedText, message: MessageId, text: string): void {
    const { bus } = this.#deps;
    const cites = streamed.cites;
    if (cites === undefined) { bus.publish('message.token', { session: streamed.session, message, text }); return; }
    for (const piece of cites.filter.push(text)) {
      if (piece.type === 'cite') { bus.publish('message.cite', { session: streamed.session, message, cite: streamedCite(piece.cite, cites.first) }); }
      bus.publish('message.token', { session: streamed.session, message, text: piece.text });
    }
  }

  /**
   * A finished message's body with its cites taken out (each marker in its place) and resolved, numbered on from the
   * chat's last one, when citations were on as it streamed (or are on now, for a message that never streamed).
   */
  async #cite(row: ChatMessage, body: MessagePart[], streamed: StreamedText | undefined): Promise<{ parts: MessagePart[]; citations?: Citation[] }> {
    const { store, settings } = this.#deps;
    const session = await store.table('sessions').get(row.session);
    const on = streamed === undefined ? session?.citations === true : streamed.cites !== undefined;
    if (!on || session === undefined) { return { parts: body }; }
    const { parts, cites } = citeParts(body, settings.chat.FNLOOM_CITE_HOLD_CHARS);
    const first = cites.length === 0 ? 1 : await nextCiteNumber(store, session, row.id);
    const citations = await resolveCites({ store, valueChars: settings.chat.FNLOOM_CITE_VALUE_CHARS }, cites, session, first);
    return { parts, citations };
  }

  async suggested(message: MessageId, record: SuggestionRecord): Promise<void> {
    const row = await this.#deps.store.table('messages').get(message);
    if (row === undefined || row.suggestions !== undefined) { return; }
    const updated = await this.#deps.store.table('messages').update(message, { suggestions: record });
    this.#deps.bus.publish('message', { message: updated });
  }

  async track(message: MessageId, calls: ReadonlyArray<{ readonly run: RunId; readonly fn: QualifiedName }>): Promise<void> {
    if (calls.length === 0) { return; }
    const row = await this.#deps.store.table('messages').get(message);
    if (row === undefined) { throw new ChatError('not-found', `No message ${message}.`); }
    // each call takes its place after what streamed before it, so the message keeps the model's order (a tail held back
    // in case it began a vault value is finished text by now)
    this.#flushStream(message);
    const placed = this.#parts.streams.call(message, calls);
    const added = calls.map((call) => call.run).filter((run) => !row.runs.includes(run));
    if (added.length === 0 && placed === 0) { return; }
    const updated = added.length === 0 ? row : await this.#deps.store.table('messages').update(message, { runs: [...row.runs, ...added] });
    // Mid-stream, the browser's copy has the streamed reasoning, text and calls, so the update carries them too.
    this.#deps.bus.publish('message', { message: this.#parts.streams.overlay(updated) });
  }

  async attach(run: RunId, part: AttachedPart): Promise<ChatMessage> {
    const { store, bus } = this.#deps;
    const row = await store.table('runs').get(run);
    if (row?.session === undefined) { throw new ChatError('not-found', `Run ${run} belongs to no session.`); }
    const latest = (await store.table('messages').find({ where: { turn: row.turn, role: 'assistant' }, order: [['createdAt', 'desc']], limit: 1 })).items[0];
    const target = latest ?? await this.#invocationCarrier(row.turn, run, row.system, row.session);
    if (target === undefined) { throw new ChatError('conflict', `Turn ${row.turn} has no assistant message to attach to yet.`); }
    const kept = await this.#delivered(row, part);
    const updated = await store.table('messages').update(target.id, { parts: [...target.parts, kept], runs: target.runs.includes(run) ? target.runs : [...target.runs, run] });
    bus.publish('message', { message: this.#parts.streams.overlay(updated) });
    return updated;
  }

  /**
   * A file a fn sends the person (a `{ file }` link, `ctx.link`): kept as a hub resource of the turn's person, so the
   * chat offers it as a download (`downloadResource`) and the model reads only its name, type, size and uri, never its
   * contents. A link that names its resource already, or with no file kept (some tests), stays as it is.
   */
  async #delivered(run: Run, part: AttachedPart): Promise<AttachedPart> {
    const files = this.#deps.files;
    if (part.type !== 'link' || !('file' in part.link) || part.link.uri !== undefined || files === undefined || run.session === undefined) { return part; }
    const actor = (await this.#deps.store.table('turns').get(run.turn))?.user.id ?? run.actor;
    const { uri } = await files.keep({ ref: part.link.file, name: part.link.title }, { actor, session: run.session }, 0);
    return { type: 'link', link: { ...part.link, uri } };
  }

  /**
   * A turn a person started with `!` has no agent answering it, so what its run attaches lands on a message of its
   * own: an assistant message by the system that ran the fn, carrying the run's card. Undefined for any other turn
   * (its agent's answer is where attachments go, once it has begun).
   */
  async #invocationCarrier(turnId: TurnId, run: RunId, system: SystemName, session: SessionId): Promise<ChatMessage | undefined> {
    const { store, bus } = this.#deps;
    const turn = await store.table('turns').get(turnId);
    const asked = turn?.message === undefined ? undefined : await store.table('messages').get(turn.message);
    if (asked?.parts.some((part) => part.type === 'invocation') !== true) { return undefined; }
    const author = (await store.table('systems').get(system))?.actor ?? asked.author;
    const carrier: ChatMessage = {
      id: mintId('message', this.#deps.random), session, turn: turnId, author, role: 'assistant', parts: [], runs: [run], status: 'done', replyTo: asked.id,
      replyAll: false, answerers: [], createdAt: this.#deps.clock(),
    };
    await store.table('messages').insert(carrier);
    bus.publish('message', { message: carrier });
    return carrier;
  }

  async finish(message: MessageId, parts: MessagePart[], status: 'done' | 'failed', how?: { readonly takenOver?: true; readonly keep?: true }): Promise<ChatMessage> {
    const row = await this.#deps.store.table('messages').get(message);
    if (row === undefined) { throw new ChatError('not-found', `No message ${message}.`); }
    if (row.role !== 'assistant') { throw new ChatError('conflict', 'Only an assistant message is finished.'); }
    this.#flushStream(message);
    const streamed = this.#parts.streams.close(message);
    // a taken-over answer keeps everything it streamed, its text too (no final answer replaces it)
    const kept = how?.takenOver === true || how?.keep === true ? [...(streamed?.parts ?? []), ...parts] : streamed === undefined ? parts : finishedParts(streamed.parts, parts);
    const cited = await this.#cite(row, kept, streamed);
    const body = cited.parts;
    const cacheMiss = await cacheMissOf(this.#deps, row).catch((error: unknown) => {
      this.#deps.log.warn('chat.cache-miss.failed', { message, error: messageOf(error) });
      return undefined;
    });
    const finished = await this.#deps.store.table('messages').update(message, {
      parts: [...body, ...row.parts.filter(isAttached)], status, ...(how?.takenOver === true ? { takenOver: true as const } : {}), ...(cacheMiss === undefined ? {} : { cacheMiss }), ...(cited.citations === undefined ? {} : { citations: cited.citations }),
    });
    this.#deps.bus.publish('message', { message: finished });
    const session = await this.#deps.store.table('sessions').get(row.session);
    const repliedTo = row.replyTo === undefined ? undefined : await this.#deps.store.table('messages').get(row.replyTo);
    const turn = await this.#deps.store.table('turns').get(row.turn);
    // The turn's own author hears when the turn settles, so a reply here is only news to someone else.
    if (session !== undefined && repliedTo !== undefined && repliedTo.author !== turn?.actor) { await this.#notifyReply(session, finished, repliedTo); }
    return finished;
  }

  async settle(id: TurnId, status: TurnEnd): Promise<void> {
    const turn = await this.#deps.store.table('turns').get(id);
    if (turn === undefined) { throw new ChatError('not-found', `No turn ${id}.`); }
    if (turn.status !== 'running' && turn.status !== 'paused') { return; }
    await this.#deps.store.table('turns').update(id, { status, endedAt: this.#deps.clock() });
    this.#deps.log.info('chat.turn.settled', { turn: id, session: turn.session, status });
    if (turn.session === undefined) { return; }
    // a compare variant's turn: its fork rests, and the compared turn ends once every variant has
    const fork = (await this.#deps.store.table('sessions').get(turn.session))?.fork;
    if (fork !== undefined) {
      await this.#deps.store.table('sessions').update(turn.session, { status: 'idle' });
      const end = await this.#parts.compare.settled(fork.turn);
      if (end !== undefined) { await this.settle(fork.turn, end); }
      return;
    }
    const running = await this.#deps.store.table('turns').count({ session: turn.session, status: 'running' });
    const session = running === 0 ? await this.#parts.sessions.save(turn.session, { status: 'idle' }) : await this.#deps.store.table('sessions').get(turn.session);
    this.#deps.bus.publish('session.controls', { session: turn.session, controls: await this.#parts.sessions.controls(turn.session) });
    if (session !== undefined) { await this.#notifyFinished(await runningChat(this.#deps.store, session), turn, status); }
    // the next messages to offer, after the turn has settled, so they never hold up the answer (`chat/chat-suggestions.ts`)
    if (running === 0 && this.#parts.suggester !== undefined) { void this.#parts.suggester.afterTurn(id, status); }
  }

  /** End an invoked turn the way its run ends; a run that can't report back fails the turn. */
  async #settleWith(turn: TurnId, run: RunId, settled: Promise<RunSettled>): Promise<void> {
    let end: TurnEnd;
    try {
      end = turnEndOf(await settled);
    } catch (error) {
      this.#deps.log.error('chat.turn.invoke.failed', { turn, run, error: messageOf(error) });
      end = 'failed';
    }
    await this.settle(turn, end);
  }

  /** The session, the author as a user, and who-and-when, for a new turn. */
  async #begin(id: SessionId, author: ActorId, client: ClientInfo): Promise<{ session: Session; user: UserInfo; asker: Asker }> {
    const session = await this.#parts.sessions.require(id, author);
    if (session.archived) { throw new ChatError('conflict', 'This session is archived.'); }
    if (participantOf(session, author)?.role === 'agent') { throw new ChatError('forbidden', 'Agents answer through their runs.'); }
    refuseViewer(session, author);
    const asker = await this.#parts.people.asker(session.id, author, client);
    // the browser's zone stays on the profile, for the person's schedules and background work
    await this.#parts.people.remember(author, client).catch((error: unknown) => { this.#deps.log.warn('chat.place.remember.failed', { actor: author, error: messageOf(error) }); });
    // a browser whose clock is wrong reads every time it shows wrongly too: noted for whoever looks into it
    const skew = clockSkew(client.now, this.#deps.clock());
    if (skew !== undefined) { this.#deps.log.warn('chat.client.clock-skew', { actor: author, aheadMs: skew }); }
    // the chat as the turn runs it: what its owner's admin locked is the admin's, in a chat made before the lock too
    return { session: await runningChat(this.#deps.store, session), user: asker.user, asker };
  }

  async #repliedTo(session: Session, id: MessageId): Promise<ChatMessage> {
    const message = await this.#deps.store.table('messages').get(id);
    if (message?.session !== session.id) { throw new ChatError('invalid', 'A reply must be to a message in the same session.'); }
    return message;
  }

  #turn(input: { id: TurnId; session: Session; message?: MessageId | undefined; user: UserInfo; actor: ActorId; client?: ClientInfo | undefined; limits: ResolvedLimits; running: boolean }): Turn {
    const now = this.#deps.clock();
    const errors = this.#deps.settings.chat.FNLOOM_TURN_ERRORS;
    return {
      id: input.id, session: input.session.id, ...(input.message === undefined ? {} : { message: input.message }), actor: input.actor, user: input.user,
      time: timeInfo(now, input.user.timeZone), ...(input.client === undefined ? {} : { client: input.client }), status: input.running ? 'running' : 'done',
      limits: input.limits, cost: 0, errors: errors === 0 ? 'feed-back' : { max: errors }, start: startOf(input.session), createdAt: now, ...(input.running ? {} : { endedAt: now }),
    };
  }

  async continueTurn(id: TurnId, by: ActorId): Promise<{ turn: TurnId; run: RunId }> {
    const { store, clock, log, bus } = this.#deps;
    const turn = await store.table('turns').get(id);
    if (turn?.session === undefined) { throw new ChatError('not-found', `No turn ${id}.`); }
    const session = await this.#parts.sessions.require(turn.session, by);
    if (session.archived) { throw new ChatError('conflict', 'This session is archived.'); }
    if (participantOf(session, by)?.role === 'agent') { throw new ChatError('forbidden', 'Agents answer through their runs.'); }
    refuseViewer(session, by);
    const root = turn.root === undefined ? undefined : await store.table('runs').get(turn.root);
    if (!continuableTurn(turn, root)) { throw new ChatError('conflict', 'Only a turn whose agent stopped at its step limit or was cancelled can continue.'); }
    if ((await this.#parts.sessions.lastTurn(session.id))?.id !== id) { throw new ChatError('conflict', 'Only the last turn of the session can continue.'); }
    if ((await this.#answering(session)).length > 0) { throw new ChatError('conflict', 'An agent is answering in this session. Continue once it finishes.'); }
    const { endedAt: _endedAt, ...going } = turn;
    // running again before its run is, so the run settling ends it as usual; its time budget starts again now. Read
    // and set in one transaction, so a second Continue of the same stop (a double click) is refused, not run twice.
    const claimed = await store.tx(async (tx) => {
      if ((await tx.table('turns').get(id))?.status !== turn.status) { return false; }
      await tx.table('turns').put({ ...going, status: 'running', continuedAt: clock() });
      return true;
    });
    if (!claimed) { throw new ChatError('conflict', 'This turn is already carrying on.'); }
    await this.#parts.sessions.save(session.id, { status: 'running' });
    try {
      await this.#deps.agents.continue(root.id, by);
    } catch (error) {
      await store.table('turns').put(turn);
      await this.#parts.sessions.save(session.id, { status: session.status });
      log.warn('chat.turn.continue.refused', { turn: id, run: root.id, error: messageOf(error) });
      throw new ChatError('conflict', messageOf(error));
    }
    log.info('chat.turn.continued', { session: session.id, turn: id, run: root.id, by, was: turn.status });
    bus.publish('session.controls', { session: session.id, controls: await this.#parts.sessions.controls(session.id) });
    return { turn: id, run: root.id };
  }

  async followUp(input: { turn: TurnId; agent: ActorId }): Promise<TurnId | undefined> {
    const { store, random, log } = this.#deps;
    const earlier = await store.table('turns').get(input.turn);
    const session = earlier?.session === undefined ? undefined : await store.table('sessions').get(earlier.session);
    if (earlier === undefined || session === undefined || session.archived) { return undefined; }
    // a message held for the chat's runs answers what they reported (it is in the transcript before it): no turn of
    // its own, and the held one starts now if that was the last run it waited on (owed, should it be called off)
    const held = await this.#heldTurns(session.id);
    if (held.length > 0) {
      for (const turn of held) { await store.table('turns').update(turn.id, { owed: true }); }
      const released = await this.#checkHeld(session.id);
      log.info('chat.turn.follow-up.held', { session: session.id, after: earlier.id, held: held.length, released: released.length });
      return released[0];
    }
    if ((await this.#answering(session)).length > 0) { return undefined; }
    const id = mintId('turn', random);
    const limits = await this.#deps.limits.resolve({ user: earlier.user, session: session.id, turn: id });
    const record = this.#turn({ id, session, user: earlier.user, actor: earlier.actor, client: earlier.client, limits, running: true });
    await store.table('turns').insert(record);
    await this.#parts.sessions.save(session.id, { status: 'running' });
    log.info('chat.turn.follow-up', { session: session.id, turn: id, after: earlier.id });
    await this.#wake(session, record, [input.agent]);
    return id;
  }

  async hold(input: { session: SessionId; turn: TurnId; action: HoldAction; by: ActorId }): Promise<boolean> {
    const turn = await this.#deps.store.table('turns').get(input.turn);
    await this.#parts.sessions.require(input.session, input.by);
    if (turn?.session !== input.session) { throw new ChatError('not-found', `No turn ${input.turn}.`); }
    if (turn.actor !== input.by) { throw new ChatError('forbidden', 'Only the person who sent a held message can send it now or call it off.'); }
    return this.#release(turn.id, input.action === 'now' ? 'now' : 'cancel');
  }

  watchHolds(): () => void {
    const { bus, store, log } = this.#deps;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const check = (session: SessionId): void => {
      void this.#checkHeld(session).catch((error: unknown) => { log.warn('chat.turn.hold.check-failed', { session, error: messageOf(error) }); });
    };
    // a run of a chat ended: its held messages start once every run they wait on has, a moment later, so the run's
    // `<background-result>` is in the transcript first (it usually releases them itself, through `followUp`)
    const stop = bus.subscribe('run.update', ({ session, update }) => {
      if (session === undefined || update.type !== 'status' || !isSettled(update.status)) { return; }
      const timer = setTimeout(() => { timers.delete(timer); check(session); }, HOLD_GRACE);
      timers.add(timer);
    });
    // messages held before a restart: their runs may have ended meanwhile
    void allRows(store.table('turns'), { where: { status: 'running' } }).then((running) => {
      for (const session of new Set(running.flatMap((turn) => (turn.waitingFor === undefined || turn.session === undefined ? [] : [turn.session])))) { check(session); }
    }).catch((error: unknown) => { log.warn('chat.turn.hold.recover-failed', { error: messageOf(error) }); });
    return () => {
      stop();
      for (const timer of timers) { clearTimeout(timer); }
      timers.clear();
    };
  }

  /** The runs of a session among `runs` that haven't ended (`waitFor`): runs of other chats and unknown ones are left out. */
  async #stillGoing(session: SessionId, runs: readonly RunId[]): Promise<RunId[]> {
    const rows = await Promise.all([...new Set(runs)].map((run) => this.#deps.store.table('runs').get(run)));
    return rows.flatMap((run) => (run?.session === session && !isSettled(run.status) ? [run.id] : []));
  }

  /** A session's held turns (`Turn.waitingFor`), oldest first. */
  async #heldTurns(session: SessionId): Promise<Turn[]> {
    const running = await allRows(this.#deps.store.table('turns'), { where: { session, status: 'running' }, order: [['createdAt', 'asc']] });
    return running.filter((turn) => turn.waitingFor !== undefined);
  }

  /** Start each held turn of a session whose runs have all ended; the turns started. */
  async #checkHeld(session: SessionId): Promise<TurnId[]> {
    const started: TurnId[] = [];
    for (const turn of await this.#heldTurns(session)) {
      const runs = await Promise.all((turn.waitingFor ?? []).map((run) => this.#deps.store.table('runs').get(run)));
      if (runs.some((run) => run !== undefined && !isSettled(run.status))) { continue; }
      if (await this.#release(turn.id, 'settled')) { started.push(turn.id); }
    }
    return started;
  }

  /**
   * Stop holding a turn: its runs ended (`settled`), or the person said send it now (`now`) or call it off (`cancel`).
   * Claimed in one transaction, so it happens once. Its messages say so; a sent one wakes its agents with the turn's
   * time counted from now, and a cancelled one ends the turn (and, when a run reported back meanwhile, the agent
   * follows that up in a turn of its own). False when it was no longer held.
   */
  async #release(id: TurnId, how: 'settled' | 'now' | 'cancel'): Promise<boolean> {
    const { store, clock, bus, log } = this.#deps;
    const at = clock();
    const claimed = await store.tx(async (tx) => {
      const turn = await tx.table('turns').get(id);
      if (turn?.waitingFor === undefined || turn.status !== 'running') { return undefined; }
      const { waitingFor: _waitingFor, owed: _owed, ...rest } = turn;
      const next: Turn = how === 'cancel' ? rest : { ...rest, continuedAt: at };
      await tx.table('turns').put(next);
      return { was: turn, now: next };
    });
    if (claimed === undefined || claimed.now.session === undefined) { return false; }
    const { was, now: turn } = claimed;
    const sessionId = claimed.now.session;
    const held = (await allRows(store.table('messages'), { where: { turn: id } })).filter((message) => message.hold?.state === 'waiting');
    for (const message of held) {
      if (message.hold === undefined) { continue; }
      const updated = await store.table('messages').update(message.id, { hold: { ...message.hold, state: how === 'cancel' ? 'cancelled' : 'sent', at } });
      bus.publish('message', { message: updated });
    }
    log.info('chat.turn.hold.released', { session: turn.session, turn: id, how, runs: was.waitingFor?.length ?? 0 });
    const answerers = held.find((message) => message.id === turn.message)?.answerers ?? held[0]?.answerers ?? [];
    if (how === 'cancel') {
      await this.settle(id, 'cancelled');
      const agent = answerers[0];
      if (was.owed === true && agent !== undefined) { await this.followUp({ turn: id, agent }); }
      return true;
    }
    const session = await this.#parts.sessions.save(sessionId, { status: 'running' });
    await this.#wake(await runningChat(store, session), turn, answerers);
    return true;
  }

  /** The agent runs answering in a session now (each a turn's root, not a tool call). */
  async #answering(session: Session, except?: TurnId): Promise<Run[]> {
    return (await allRows(this.#deps.store.table('runs'), { where: { session: session.id, kind: AGENT_KIND, status: { in: ACTIVE_RUN_STATUSES } } }))
      .filter((run) => run.parent === undefined && run.turn !== except);
  }

  /** What sending changes on the session: the first message names it, hooks' loads join its tools and context. */
  #sessionAfterSend(session: Session, message: ChatMessage, text: string, loads: { tools: QualifiedName[]; context: QualifiedName[] }, commanded: readonly QualifiedName[]): Partial<Session> {
    const context = [...loads.context, ...commanded];
    return {
      ...(session.title === UNTITLED && text !== '' ? { title: clip(text, this.#deps.settings.chat.FNLOOM_TITLE_LENGTH) } : {}),
      ...(loads.tools.length > 0 ? { tools: [...new Set([...session.tools, ...loads.tools])] } : {}),
      ...(context.length > 0 ? { context: [...new Set([...session.context, ...context])] } : {}),
      // each fn and context is suggested once in a chat (`HubMessageEnricher`)
      ...suggestedAfter(session, message.parts),
      ...(message.answerers.length > 0 ? { status: 'running' as const } : {}),
    };
  }

  /**
   * The context each `/command` pulls in. Refused unless the context exists, has that command, belongs to a system the
   * session enables, can be used now, and every required argument is given.
   */
  async #commands(session: Session, parts: readonly OutgoingPart[], access: AccessScope): Promise<QualifiedName[]> {
    const names: QualifiedName[] = [];
    for (const part of parts) {
      if (part.type !== 'command') { continue; }
      const context = await this.#deps.catalog.context(part.context);
      if (context?.decl.command === undefined || !access.seesContext(context)) { throw new ChatError('not-found', `No command for ${part.context}.`); }
      if (!allowsSystem(session, context.system)) { throw new ChatError('unavailable', `The ${context.system} system is not enabled in this session.`); }
      const available = await this.#deps.catalog.availability(part.context);
      if (available !== true) { throw new ChatError('unavailable', `/${context.decl.command.name} can't be used now: ${available.detail}.`); }
      if (await this.#deps.store.table('itemSwitches').get({ system: context.system, section: 'commands', name: `/${context.decl.command.name}` }) !== undefined) {
        throw new ChatError('unavailable', `/${context.decl.command.name} can't be used now: an admin switched it off.`);
      }
      const missing = context.decl.command.args.filter((arg) => arg.required && (part.args[arg.name] ?? '').trim() === '').map((arg) => arg.name);
      if (missing.length > 0) { throw new ChatError('invalid', `/${context.decl.command.name} needs ${missing.join(', ')}.`); }
      names.push(context.name);
    }
    return names;
  }

  /**
   * The files a message carries, each kept as a hub resource (`ChatDeps.files`) with its uri, and a small text file's
   * text, so the model reads it at once. A sender's own `uri` and `text` are dropped; a file that can't be kept keeps
   * only its content ref (logged).
   */
  async #keepFiles(session: Session, actor: ActorId, parts: readonly MessagePart[]): Promise<MessagePart[]> {
    const files = this.#deps.files;
    const maxChars = this.#deps.settings.chat.FNLOOM_FILE_INLINE_CHARS;
    return Promise.all(parts.map(async (part): Promise<MessagePart> => {
      if (part.type !== 'file') { return part; }
      // a picture's marks go with it (only a picture's: marks on anything else are dropped); the sender's own uris never
      const marks = part.markup !== undefined && part.ref.mime.startsWith('image/')
        ? { markup: part.markup, ...(part.marked !== undefined && part.marked.mime.startsWith('image/') ? { marked: part.marked } : {}) }
        : {};
      const bare: MessagePart = { type: 'file', ref: part.ref, name: part.name, ...marks };
      if (files === undefined) { return bare; }
      try {
        const kept = await files.keep({ ref: part.ref, name: part.name, ...marks }, { actor, session: session.id }, maxChars);
        return {
          ...bare, uri: kept.uri, ...(kept.text === undefined ? {} : { text: kept.text }), ...(kept.truncated === true ? { truncated: true } : {}),
          ...(kept.markupUri === undefined ? {} : { markupUri: kept.markupUri }), ...(kept.markedUri === undefined ? {} : { markedUri: kept.markedUri }),
        };
      } catch (error) {
        this.#deps.log.warn('chat.file.keep-failed', { session: session.id, name: part.name, hash: part.ref.hash, error: messageOf(error) });
        return bare;
      }
    }));
  }

  /**
   * The fns and context hooks asked to load, the fns the suggestions chooser loaded, and the readers of the files the
   * message carries (`fileReaders`), kept to what the session allows and can use now.
   */
  async #loads(session: Session, extras: readonly MessagePart[], access: AccessScope, parts: readonly MessagePart[] = []): Promise<{ tools: QualifiedName[]; context: QualifiedName[] }> {
    const asked = extras.flatMap((p) => (p.type === 'hook' ? p.blocks : [])).flatMap((b) => (b.type === 'load' ? [b] : []));
    const usable = async (names: readonly QualifiedName[], sees: (name: QualifiedName) => Promise<boolean>): Promise<QualifiedName[]> => {
      const checked = await Promise.all(names.map(async (name) => allowsSystem(session, splitName(name).system) && (await this.#deps.catalog.availability(name)) === true && await sees(name)));
      return names.filter((_, i) => checked[i] === true);
    };
    // a subagent's chat loads only the fns its lists allow
    const seesFn = (name: QualifiedName): Promise<boolean> => Promise.resolve(access.mayUse({ name, system: splitName(name).system }) && allowsFn(session, name));
    const seesContext = (name: QualifiedName): Promise<boolean> => seesContextNamed(access, (n) => this.#deps.catalog.context(n), name, session.id);
    // the fns the suggestions chooser loaded for the turn join the tools too (their context is in the message itself)
    return { tools: await usable([...asked.flatMap((b) => b.fns ?? []), ...loadedFnsIn(extras), ...fileReaders(parts)], seesFn), context: await usable(asked.flatMap((b) => b.context ?? []), seesContext) };
  }

  /** Wake each answering agent; any agent run still busy in the session goes to the background first. */
  async #wake(session: Session, turn: Turn, answerers: readonly ActorId[]): Promise<void> {
    if (answerers.length === 0) { return; }
    const busy = await this.#answering(session, turn.id);
    await Promise.all(busy.map(async (run) => this.#deps.agents.interrupt(run.id)));
    if (busy.length > 0) { await this.#restart(turn); }
    const started: RunId[] = [];
    for (const actor of answerers) {
      const agent = await this.#agent(actor);
      if (agent === undefined) { continue; }
      try {
        const { run } = await this.#deps.agents.start({
          kind: AGENT_KIND, fn: agent.fn, args: {}, turn: turn.id, session: session.id, key: `answer:${agent.fn}`, actor: turn.actor, caller: agent.id,
          priority: turn.limits.priority, background: false, handlers: [], budget: { cost: turn.limits.turn.cost, time: turn.limits.turn.time },
        });
        started.push(run);
      } catch (error) {
        this.#deps.log.error('chat.turn.wake.failed', { turn: turn.id, agent: agent.fn, error: messageOf(error) });
      }
    }
    const root = started[0];
    if (root === undefined) {
      await this.settle(turn.id, 'failed');
      return;
    }
    await this.#deps.store.table('turns').update(turn.id, { root });
  }

  /**
   * The agents a new turn took over from answered their open calls into the transcript, before this turn's messages:
   * the turn starts after those (so undoing it keeps them).
   */
  async #restart(turn: Turn): Promise<void> {
    const session = turn.session === undefined ? undefined : await this.#deps.store.table('sessions').get(turn.session);
    if (session === undefined || turn.start === undefined) { return; }
    await this.#deps.store.table('turns').update(turn.id, { start: { ...turn.start, transcript: session.transcript.length } });
  }

  async #agent(actor: ActorId): Promise<AgentActor | undefined> {
    const row = await this.#deps.store.table('actors').get(actor);
    return row?.kind === 'agent' && !row.disabled ? row : undefined;
  }

  /**
   * Tell the people in a session about a new message, each as their notify choice asks and only while they aren't
   * looking: the author of the message replied to hears of the reply (unless they chose `none`), and everyone else who
   * chose `all` hears of the message. The author is never told of their own message.
   */
  async #notifyMessage(session: Session, message: ChatMessage, repliedTo: ChatMessage | undefined): Promise<void> {
    // a message only the model reads (a form's answers) is no news to anyone
    if (hiddenMessage(message)) { return; }
    await this.#notifyReply(session, message, repliedTo);
    const repliedAuthor = repliedTo?.author;
    for (const person of peopleOf(session)) {
      if (person.actor === message.author || person.actor === repliedAuthor || person.notify !== 'all' || this.#parts.presence.looking(person.actor, session.id)) { continue; }
      await this.#parts.notifications.notify({
        user: person.actor, reason: 'message', title: `New message in ${session.title}`, body: clip(unmark(plainText(message.parts)), NOTIFICATION_BODY), link: { session: session.id },
      });
    }
  }

  /** Tell the author of the message replied to, when they are someone else and not looking. */
  async #notifyReply(session: Session, message: ChatMessage, repliedTo: ChatMessage | undefined): Promise<void> {
    if (repliedTo === undefined || repliedTo.author === message.author) { return; }
    const person = participantOf(session, repliedTo.author);
    if (person === undefined || person.role === 'agent' || person.notify === 'none' || this.#parts.presence.looking(person.actor, session.id)) { return; }
    await this.#parts.notifications.notify({
      user: person.actor, reason: 'replied', title: `New reply in ${session.title}`, body: clip(unmark(plainText(message.parts)), NOTIFICATION_BODY), link: { session: session.id },
    });
  }

  /** Tell the people who want to know that a turn finished while they were away. */
  async #notifyFinished(session: Session, turn: Turn, status: TurnEnd): Promise<void> {
    const answer = (await this.#deps.store.table('messages').find({ where: { turn: turn.id, role: 'assistant' }, order: [['createdAt', 'desc']], limit: 1 })).items[0];
    const outcome = { done: 'finished', failed: 'failed', cancelled: 'was cancelled' } as const satisfies Record<TurnEnd, string>;
    const body = answer === undefined ? `The turn ${outcome[status]}.` : clip(unmark(plainText(answer.parts)), NOTIFICATION_BODY);
    const audience = peopleOf(session).filter((p) => p.notify === 'all' || (p.notify === 'replies' && p.actor === turn.actor));
    // a turn a limit stopped says which, so the Inbox leads straight to changing it
    const root = status === 'failed' && turn.root !== undefined ? await this.#deps.store.table('runs').get(turn.root) : undefined;
    const limit = root?.outcome?.status === 'failed' ? root.outcome.error.limit : undefined;
    const title = limit === undefined ? `${session.title} ${outcome[status]}` : `${session.title} stopped: ${limitWords(limit)}`;
    for (const person of audience) {
      if (this.#parts.presence.looking(person.actor, session.id)) { continue; }
      await this.#parts.notifications.notify({ user: person.actor, reason: status === 'failed' ? 'turn-failed' : 'turn-finished', title, body, link: { session: session.id } });
    }
  }
}

