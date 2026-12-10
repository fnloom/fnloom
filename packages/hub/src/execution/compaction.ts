/**
 * Chat compaction: when a chat's last prompt, as its provider
 * reported it, reaches a share of its model's window, the chat's own model writes a summary of the conversation so far,
 * and from then on the model reads that summary (`compactionMessage`, the first user message) in place of the messages
 * it stands for. The system prompt and the fn declarations stay as they are, so the provider's prompt cache keeps
 * serving them to the chat's own calls.
 *
 * - **When:** when the next message is sent (before it goes in, so it stays whole after the summary); between a turn's
 *   steps (its calls answered, none running); when a person asks (Compact now); and before a model switch that the
 *   chat's prompt would be over the new model's threshold for (by the model being switched from, which can hold it).
 * - **The call:** the request the chat's agent would send now (the same system prompt, fn declarations and messages:
 *   `HubAgentLoop.compactionRequest`), with one more user message asking for the summary (`compactionPrompt`), and the
 *   reply capped explicitly at the size and a quarter, held to the model's most. No fn is declared (`withoutFns`): the
 *   call only writes a summary, so a fn's schema a provider refuses can never stop it; the fn calls and results in the
 *   messages are written out as text. Purpose `compaction`: a run's when it runs in a turn (its turn's budgets), else the hub's own work
 *   charged to the person it serves. A reply cut at its cap is kept and marked; a refused or failed call leaves the chat
 *   as it was (its history fitted without a model, as before) and the line says why.
 * - **Which model:** the chat's own, whose cache holds the conversation; when the chat's last call is older than
 *   `oldChatMinutes` (its cache is likely cold) and the Compaction role has a model, that one (0 minutes: always it).
 * - **After:** `Session.compacted` points at it; the full transcript is kept (turns' starts and undo cut it by index);
 *   the chat's fns gain `hub/chat_search` and `hub/chat_read`. A later compaction reads the summary as part of the
 *   conversation, so it folds it in. Undo puts the one before back.
 */
import type { Message, Request, Usage } from '@aeye/core';
import { LlmPayloadType, parseValue } from '@fnloom/sdk';
import {
  CHAT_READ_FN, CHAT_SEARCH_FN, Json, workingTranscript, COMPACTION_OPTION, COMPACTION_PURPOSE, COMPACTION_SETTING, CompactionSettings, compactionMessage, mintId, ModelChoice, promptTokenCount,
  type ActorId, type Compaction, type CompactionCheck, type CompactionId, type CompactionModelWhy, type CompactionsView, type CompactionTrigger, type ModelCall,
  type ResolvedCompaction, type Run, type Session, type SessionCompacted, type SessionId, type Turn, type CompactionSettingFrom,
} from '@fnloom/core';
import type { PlannedPrompt, TokenEstimates } from '../contextor/index.ts';
import { AUTO_MODEL } from '../contextor/limits.ts';
import { PromptTooLarge } from '../contextor/planner.ts';
import { splitThinking } from '../contextor/render.ts';
import { isPersonMessage } from '../contextor/history.ts';
import { messageOf } from './errors.ts';
import type { ModelResolver } from './models.ts';
import type { ExecutionBase, ExecutionDeps, LlmEngine } from './ports.ts';
import { CallReceipts, LlmCallScope, type HubCallContext, type HubCallMetadata } from './scope.ts';

/** The model calls of a chat looked through for its last prompt's size. */
const LOOKBACK = 50;

/**
 * A request with no fn in it: no fns declared or chosen, each fn call an assistant made written into its words
 * ("Called fs/read with {...}"), and each fn result sent as a user message saying whose result it is. Providers refuse
 * fn calls and results in a request that declares no fns, and the summary only needs to read what happened. Reasoning
 * kept on an assistant message is dropped with its calls, since it belonged to the calls it led to.
 */
export function withoutFns(request: Request): Request {
  const { tools: _tools, toolChoice: _choice, toolsOneAtATime: _one, ...rest } = request;
  const names = new Map<string, string>();
  const messages: Message[] = [];
  for (const message of request.messages) {
    if (message.role === 'assistant' && message.toolCalls !== undefined && message.toolCalls.length > 0) {
      const { toolCalls, reasoning: _reasoning, ...kept } = message;
      const said = typeof kept.content === 'string' ? kept.content : kept.content.map((part) => (part.type === 'text' && typeof part.content === 'string' ? part.content : '')).join('');
      const calls = toolCalls.map((call) => { names.set(call.id, call.name); return `Called ${call.name} with ${call.arguments}`; });
      messages.push({ ...kept, content: [said, ...calls].filter((line) => line.trim() !== '').join('\n\n') });
      continue;
    }
    if (message.role === 'tool') {
      const { toolCallId, failure, ...kept } = message;
      const name = toolCallId === undefined ? undefined : names.get(toolCallId);
      const lead = `${failure === undefined ? 'Result' : 'Failed result'} of ${name ?? 'a fn call'}:`;
      messages.push({ ...kept, role: 'user', content: typeof kept.content === 'string' ? `${lead}\n${kept.content}` : [{ type: 'text', content: lead }, ...kept.content] });
      continue;
    }
    messages.push(message);
  }
  return { ...rest, messages };
}

/** The share of what an agent's prompt may hold that a chat is compacted at, when its threshold of the window is more. */
export const ROOM_SHARE = 0.9;

/** The hub's compaction defaults, from its env. */
export interface CompactionDefaults {
  readonly FNLOOM_COMPACT_AT: number;
  readonly FNLOOM_COMPACT_SHARE: number;
  readonly FNLOOM_COMPACT_MIN_TOKENS: number;
  readonly FNLOOM_COMPACT_MAX_TOKENS: number;
  readonly FNLOOM_COMPACT_OLD_MINUTES: number;
}

/** Settings at each level, highest first: the chat's, the person's, the admin's. */
export interface CompactionLevels {
  readonly chat?: CompactionSettings | undefined;
  readonly person?: CompactionSettings | undefined;
  readonly admin?: CompactionSettings | undefined;
}

/** The settings a chat compacts by: each field from the first level that sets it (chat, person, admin), else the hub's default. */
export function resolveCompaction(levels: CompactionLevels, defaults: CompactionDefaults): ResolvedCompaction {
  const pick = <K extends keyof CompactionSettings>(key: K, fallback: NonNullable<CompactionSettings[K]>): { value: NonNullable<CompactionSettings[K]>; from: CompactionSettingFrom } => {
    for (const from of ['chat', 'person', 'admin'] as const) {
      const value = levels[from]?.[key];
      if (value !== undefined) return { value, from };
    }
    return { value: fallback, from: 'default' };
  };
  const threshold = pick('threshold', defaults.FNLOOM_COMPACT_AT);
  const size = pick('size', { share: defaults.FNLOOM_COMPACT_SHARE });
  const old = pick('oldChatMinutes', defaults.FNLOOM_COMPACT_OLD_MINUTES);
  const min = Math.min(defaults.FNLOOM_COMPACT_MIN_TOKENS, defaults.FNLOOM_COMPACT_MAX_TOKENS);
  return {
    threshold: threshold.value, size: size.value, oldChatMinutes: old.value, minTokens: min, maxTokens: Math.max(min, defaults.FNLOOM_COMPACT_MAX_TOKENS),
    from: { threshold: threshold.from, size: size.from, oldChatMinutes: old.from },
  };
}

/**
 * The summary's size for a model's window, and the reply cap it is sent with: a share of the window held between the
 * least and most (or the tokens a setting gives), at most what the cap leaves; the cap is the size and a quarter, held
 * to the writing model's most.
 */
export function summaryTarget(settings: Pick<ResolvedCompaction, 'size' | 'minTokens' | 'maxTokens'>, window: number, modelMaxOutput: number): { target: number; maxOutput: number } {
  const wanted = 'tokens' in settings.size ? settings.size.tokens : Math.min(settings.maxTokens, Math.max(settings.minTokens, Math.round(settings.size.share * window)));
  const most = Math.max(1, Math.floor(modelMaxOutput / 1.25));
  const target = Math.max(1, Math.min(wanted, most));
  return { target, maxOutput: Math.max(1, Math.min(modelMaxOutput, Math.ceil(target * 1.25))) };
}

/**
 * What the model is asked for, as one more user message after the conversation: a summary another assistant can carry
 * on from, in fixed sections, folding in an earlier summary, within `target` tokens. Written for any kind of chat, after
 * the practice of Claude Code's and Codex's compaction prompts.
 */
export function compactionPrompt(target: number): string {
  const words = Math.max(50, Math.round(target * 0.75 / 10) * 10);
  return [
    'Your task now is to write a summary of this conversation so far, for compaction: the conversation will be replaced by your summary, and the work will carry on from it, by you or another assistant, with nothing else of what was said in view. Do not call any fns for this, and do not answer or carry on with the last request: only write the summary.',
    '',
    'Write it so whoever carries on can pick up exactly where things stand, without asking the person anything they already said. Keep every detail that will still matter, and drop what won\'t (greetings, false starts, what was tried and given up unless why matters, long outputs whose gist is enough).',
    '',
    'Use these sections, in this order, as markdown headings; leave a section out only when it has nothing in it.',
    '',
    '## Goals and requests',
    'What the person wants, across all their requests so far, the latest last. Keep their key words and any exact wording they gave (names, phrases, formats, limits) verbatim, in quotes.',
    '',
    '## Decisions',
    'What was decided or agreed, and why, including options ruled out and the reason.',
    '',
    '## Facts and values',
    'Names, numbers, dates, identifiers, addresses, item names, settings and other specifics learned, exactly as they were given or found.',
    '',
    '## Fns used and results that still matter',
    'Which fns were called for what, and the parts of their results still needed (exact values, identifiers, what was made, changed or removed). Note any call that failed, and why.',
    '',
    '## Waiting',
    'Approvals, questions to the person, work still running and anything else unfinished, with what each one waits on.',
    '',
    '## Preferences and corrections',
    'How the person likes things done, and every correction they made (what was wrong, and what they want instead).',
    '',
    '## Current state and next step',
    'Where things stand right now, and the next step, in the person\'s terms. If something was in progress, say exactly what and how far it got.',
    '',
    `If the conversation begins with an earlier summary (in <compaction>), fold everything in it that still matters into yours: yours replaces it, so whatever you leave out is gone from view (the full messages stay searchable).`,
    '',
    `Write plainly and densely. Your summary must stay within ${target.toLocaleString('en-US')} tokens (about ${words.toLocaleString('en-US')} words): that is its limit. Write only the summary, with no preamble.`,
  ].join('\n');
}

/** A summary as the model wrote it, cleaned: its thinking taken out, and a `<compaction>` wrapper it added itself. */
export function cleanSummary(text: string): string {
  const said = splitThinking(text).text.trim();
  const wrapped = /^<compaction>\s*([\s\S]*?)\s*<\/compaction>$/.exec(said);
  return (wrapped?.[1] ?? said).trim();
}

/** How long ago, in words ("3 hours"). */
function agoText(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'}`;
  const days = Math.round(hours / 24);
  return `${days} days`;
}

/** Whether a model call is one a chat's agent made (not a system's, nor the hub's own work such as a compaction). */
function agentChat(call: ModelCall): boolean {
  return call.modality === 'chat' && call.status === 'done' && call.system === undefined && call.purpose === undefined && call.run !== undefined;
}

/** The model a chat compacts with, and why. */
interface Picked {
  readonly model: string;
  readonly metadata: HubCallMetadata;
  readonly why: CompactionModelWhy;
  readonly whyText: string;
}

/** What the compactor uses. */
export interface CompactorDeps extends ExecutionBase {
  readonly catalog: ExecutionDeps['catalog'];
  readonly roles: ExecutionDeps['roles'];
  readonly llm: Pick<LlmEngine, 'streamer'> & Partial<Pick<LlmEngine, 'models'>>;
  readonly models: Pick<ModelResolver, 'resolve'>;
  /** Each model's limits and token estimates (the contextor's); without it nothing is compacted. */
  readonly tokens?: Pick<TokenEstimates, 'forModel'> | undefined;
  /** The request the chat's agent would send now with one more user message (`HubAgentLoop.compactionRequest`). */
  readonly request: (input: { session: Session; user: ActorId; model: string; metadata: HubCallMetadata; ask: string }) => Promise<{ request: Request; planned: PlannedPrompt }>;
  /** What a chat's agent's prompt may hold with a model (the window less the reply's room and the margin), when it can be told. */
  readonly room?: ((session: Pick<Session, 'agent'>, model: string) => Promise<number | undefined>) | undefined;
}

/** Where a compaction runs: in a turn (charged to its run) or as the hub's own work for a person. */
interface CompactInput {
  readonly session: Session;
  readonly trigger: CompactionTrigger;
  readonly by: ActorId;
  /** The chat's model, and the one it goes on with (another for a model switch). */
  readonly chat: { readonly model: string; readonly metadata: HubCallMetadata };
  readonly next?: { readonly model: string } | undefined;
  readonly upTo: number;
  readonly run?: Run | undefined;
  readonly turn?: Turn | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** A compaction refused before any call, as the web reads it. */
export class CompactionRefused extends Error {
  readonly reason: 'conflict' | 'not-found' | 'invalid';

  constructor(reason: 'conflict' | 'not-found' | 'invalid', message: string) {
    super(message);
    this.reason = reason;
  }
}

/** Compacts chats. */
export class HubCompactor {
  readonly #deps: CompactorDeps;

  constructor(deps: CompactorDeps) {
    this.#deps = deps;
  }

  /** The hub's defaults, from its env. */
  get defaults(): CompactionDefaults {
    return this.#deps.settings.execution;
  }

  /** The admin's settings (the `compaction` hub option), or none. */
  async adminSettings(): Promise<{ value: CompactionSettings; setBy?: ActorId; updatedAt?: number }> {
    const row = await this.#deps.store.table('hubOptions').get(COMPACTION_OPTION);
    return row?.key === COMPACTION_OPTION ? { value: row.value, setBy: row.setBy, updatedAt: row.updatedAt } : { value: {} };
  }

  /** A person's own settings (their `hub/compaction` actor setting), or none. */
  async personSettings(actor: ActorId): Promise<CompactionSettings> {
    const row = await this.#deps.store.table('actorSettings').get({ setting: COMPACTION_SETTING, actor });
    const parsed = CompactionSettings.safeParse(row?.value);
    return parsed.success ? parsed.data : {};
  }

  async setPersonSettings(actor: ActorId, value: CompactionSettings): Promise<void> {
    await this.#deps.store.table('actorSettings').put({ setting: COMPACTION_SETTING, actor, value: Json.parse(JSON.parse(JSON.stringify(CompactionSettings.parse(value)))), setBy: actor, updatedAt: this.#deps.clock() });
  }

  async setAdminSettings(value: CompactionSettings, by: ActorId): Promise<void> {
    await this.#deps.store.table('hubOptions').put({ key: COMPACTION_OPTION, value: CompactionSettings.parse(value), setBy: by, updatedAt: this.#deps.clock() });
  }

  /** What a person's chats compact by when a chat sets nothing. */
  async forPerson(actor: ActorId): Promise<ResolvedCompaction> {
    return resolveCompaction({ person: await this.personSettings(actor), admin: (await this.adminSettings()).value }, this.defaults);
  }

  /** What a chat compacts by: its own settings, then its owner's, then the admin's, then the hub's. */
  async settings(session: Pick<Session, 'owner' | 'compactionSettings'>): Promise<ResolvedCompaction> {
    return resolveCompaction({ chat: session.compactionSettings, person: await this.personSettings(session.owner), admin: (await this.adminSettings()).value }, this.defaults);
  }

  /**
   * The chat's prompt now: its agent's last call's, as the provider reported it, or, when a compaction is newer than
   * that call, the estimate after it; with when the chat last called a model (its agent or a compaction).
   */
  async size(session: Pick<Session, 'id' | 'compacted'>): Promise<{ tokens: number; lastCallAt?: number }> {
    const calls = (await this.#deps.store.table('modelCalls').find({ where: { session: session.id, modality: 'chat' }, order: [['startedAt', 'desc']], limit: LOOKBACK })).items;
    const last = calls.find(agentChat);
    const warm = calls.find((call) => call.status === 'done' && (agentChat(call) || call.purpose === COMPACTION_PURPOSE));
    const active = session.compacted === undefined ? undefined : await this.#deps.store.table('compactions').get(session.compacted.compaction);
    const lastCallAt = warm?.startedAt;
    if (active?.tokensAfter !== undefined && (last === undefined || last.startedAt < active.createdAt)) return { tokens: active.tokensAfter, ...(lastCallAt === undefined ? {} : { lastCallAt }) };
    const tokens = last?.units.modality === 'chat' ? promptTokenCount(last.units) : 0;
    return { tokens, ...(lastCallAt === undefined ? {} : { lastCallAt }) };
  }

  /** The model a chat answers with: its own choice, else its agent fn's, else the chat role's. */
  async chatModel(session: Pick<Session, 'model' | 'agent'> & Partial<Pick<Session, 'owner'>>): Promise<{ model: string; metadata: HubCallMetadata }> {
    const fn = await this.#deps.catalog.fn(session.agent);
    const payload = fn === undefined ? undefined : parseValue(LlmPayloadType, fn.decl.payload);
    const metadata = await this.#deps.models.resolve(session.model ?? ModelChoice.optional().parse(payload?.model), session.owner);
    return { model: metadata.model ?? AUTO_MODEL, metadata };
  }

  /** A chat's compactions, its settings, and its prompt against its model's window. */
  async view(session: Session): Promise<CompactionsView> {
    const compactions = (await this.#deps.store.table('compactions').find({ where: { session: session.id }, order: [['createdAt', 'asc']], limit: 500 })).items;
    const { model } = await this.chatModel(session);
    const window = this.#deps.tokens === undefined ? 0 : (await this.#deps.tokens.forModel(model)).limits.contextWindow;
    return { compactions, settings: await this.settings(session), own: session.compactionSettings ?? {}, tokens: (await this.size(session)).tokens, window };
  }

  /**
   * In a turn: compact the chat first when its last prompt is at or over its threshold of the model's window. On a
   * send (`threshold`) it stands for the whole transcript before the new message; between steps (`mid-turn`), for
   * everything before the current exchange when that exchange is small, else for everything. A compaction that failed
   * in this turn isn't tried again in it. Undefined when nothing was done.
   */
  async auto(input: { session: SessionId; run: Run; turn: Turn; model: string; metadata: HubCallMetadata; trigger: 'threshold' | 'mid-turn'; signal?: AbortSignal }): Promise<Compaction | undefined> {
    const { tokens } = this.#deps;
    if (tokens === undefined) return undefined;
    const session = await this.#deps.store.table('sessions').get(input.session);
    if (session === undefined || session.archived) return undefined;
    const settings = await this.settings(session);
    const estimator = await tokens.forModel(input.model);
    const limit = await this.#limit(session, input.model, settings.threshold, estimator.limits.contextWindow);
    const { tokens: size } = await this.size(session);
    if (size === 0 || size < limit) return undefined;
    const failed = await this.#deps.store.table('compactions').find({ where: { session: session.id, turn: input.turn.id, status: 'failed' }, limit: 1 });
    if (failed.items.length > 0) return undefined;
    const from = session.compacted?.upTo ?? 0;
    let upTo = session.transcript.length;
    if (input.trigger === 'mid-turn') {
      // the current exchange stays whole when it is small next to the threshold
      const start = session.transcript.findLastIndex(isPersonMessage);
      if (start > from && estimator.messages(session.transcript.slice(start)) < limit / 2) upTo = start;
    }
    if (upTo <= from) return undefined;
    // what it would stand for must be at least twice the summary, or compacting saves little (a chat whose fixed part,
    // instructions and fn declarations, is most of its prompt would otherwise be compacted on every message)
    const { target } = summaryTarget(settings, estimator.limits.contextWindow, estimator.limits.maxOutputTokens);
    const covered = estimator.messages(workingTranscript({ transcript: session.transcript.slice(0, upTo), compacted: session.compacted }));
    if (covered < target * 2) {
      this.#deps.log.info('compaction.skipped', { session: session.id, trigger: input.trigger, tokens: size, limit, covered, target });
      return undefined;
    }
    this.#deps.log.info('compaction.due', { session: session.id, trigger: input.trigger, tokens: size, limit, window: estimator.limits.contextWindow });
    return this.compact({ session, trigger: input.trigger, by: input.turn.actor, chat: { model: input.model, metadata: input.metadata }, upTo, run: input.run, turn: input.turn, signal: input.signal });
  }

  /**
   * The prompt size a chat compacts at with a model: its threshold of the window, or nine tenths of what the agent's
   * prompt may hold there (the window less the reply's room and the margin) when that is less, so a chat is compacted
   * before its history would have to be fitted without a model.
   */
  async #limit(session: Pick<Session, 'agent'>, model: string, threshold: number, window: number): Promise<number> {
    const share = Math.floor((threshold / 100) * window);
    const room = await this.#deps.room?.(session, model);
    return room === undefined || !Number.isFinite(room) ? share : Math.min(share, Math.floor(room * ROOM_SHARE));
  }

  /** Compact a chat now (Compact now), or before switching it to another model, which is set once it is done. */
  async manual(input: { session: Session; by: ActorId; switchTo?: ModelChoice | undefined }): Promise<Compaction> {
    const { session } = input;
    if (session.status !== 'idle') throw new CompactionRefused('conflict', 'The chat is answering. Compact it once the answer finishes.');
    if (session.transcript.length <= (session.compacted?.upTo ?? 0)) throw new CompactionRefused('conflict', 'Nothing new to compact: the chat has no messages since its last compaction.');
    const chat = await this.chatModel(session);
    const next = input.switchTo === undefined ? undefined : await this.#deps.models.resolve(input.switchTo);
    const done = await this.compact({
      session, trigger: input.switchTo === undefined ? 'manual' : 'model-switch', by: input.by, chat, upTo: session.transcript.length,
      ...(next === undefined ? {} : { next: { model: next.model ?? AUTO_MODEL } }),
    });
    if (input.switchTo !== undefined && done.status === 'done') {
      const switched = await this.#deps.store.table('sessions').update(session.id, { model: input.switchTo, updatedAt: this.#deps.clock() });
      this.#deps.log.info('compaction.switched', { session: session.id, model: switched.model ?? null });
    }
    return done;
  }

  /** Whether switching a chat to `model` would compact it first (its prompt over the new model's threshold), with the cost. */
  async check(session: Session, model: ModelChoice): Promise<CompactionCheck> {
    const { tokens } = this.#deps;
    const next = await this.#deps.models.resolve(model);
    const settings = await this.settings(session);
    const { tokens: size } = await this.size(session);
    if (tokens === undefined) return { needed: false, tokens: size, window: 0, threshold: 0 };
    const window = (await tokens.forModel(next.model ?? AUTO_MODEL)).limits.contextWindow;
    const threshold = await this.#limit(session, next.model ?? AUTO_MODEL, settings.threshold, window);
    const needed = size >= threshold && session.transcript.length > (session.compacted?.upTo ?? 0);
    if (!needed) return { needed, tokens: size, window, threshold };
    const chat = await this.chatModel(session);
    const writer = await tokens.forModel(chat.model);
    const { target } = summaryTarget(settings, window, writer.limits.maxOutputTokens);
    const pricing = this.#deps.llm.models?.().find((one) => one.id === chat.model || `${one.provider}/${one.id}` === chat.model)?.pricing;
    const estimatedCost = pricing === undefined ? undefined : (size * pricing.input + target * pricing.output) / 1_000_000;
    return { needed, tokens: size, window, threshold, model: chat.model, target, ...(estimatedCost === undefined ? {} : { estimatedCost }) };
  }

  /** Write the summary and put it in force; a failure is recorded (the chat goes on as it was) and returned. */
  async compact(input: CompactInput): Promise<Compaction> {
    const { store, clock, bus, log } = this.#deps;
    const { session } = input;
    const tokens = this.#deps.tokens;
    const settings = await this.settings(session);
    const size = await this.size(session);
    const picked = input.trigger === 'model-switch' ? this.#own(input.chat, 'The model being switched from writes it: it can hold the whole chat, and its prompt cache has it.') : await this.#pick(input.chat, settings, size.lastCallAt);
    const continuing = input.next?.model ?? input.chat.model;
    const window = tokens === undefined ? 0 : (await tokens.forModel(continuing)).limits.contextWindow;
    const writerMax = tokens === undefined ? 4096 : (await tokens.forModel(picked.model)).limits.maxOutputTokens;
    const { target, maxOutput } = summaryTarget(settings, window, writerMax);
    let record: Compaction = {
      id: mintId('compaction', this.#deps.random), session: session.id, status: 'running', trigger: input.trigger, by: input.by, upTo: input.upTo,
      ...(session.compacted === undefined ? {} : { previous: session.compacted.compaction }),
      // the line goes before the message it was made for (a send's, or a step's when its exchange stays whole), else where it was made
      ...(input.turn?.message !== undefined && (input.trigger === 'threshold' || input.upTo < session.transcript.length) ? { before: input.turn.message } : {}),
      ...(input.turn === undefined ? {} : { turn: input.turn.id }), ...(input.run === undefined ? {} : { run: input.run.id }),
      summary: '', target, maxOutput, model: picked.model, ...(picked.metadata.provider === undefined ? {} : { provider: picked.metadata.provider }), why: picked.why, whyText: picked.whyText,
      tokensBefore: size.tokens, window, cost: 0, cutShort: false, undone: false, createdAt: clock(),
    };
    await store.table('compactions').insert(record);
    bus.publish('compaction', { compaction: record });
    log.info('compaction.started', { session: session.id, compaction: record.id, trigger: input.trigger, model: picked.model, why: picked.why, target, tokens: size.tokens });
    try {
      const written = await this.#write(input, picked, maxOutput, target).catch(async (error: unknown) => {
        // the role's model can't take the chat: its own model, which holds it, writes it instead
        if (!(error instanceof PromptTooLarge) || picked.why === 'chat-model') throw error;
        log.warn('compaction.role-too-small', { session: session.id, model: picked.model, error: messageOf(error) });
        const own = this.#own(input.chat, `The Compaction role's model (${picked.model}) can't take the whole chat, so the chat's own model writes it.`);
        record = await store.table('compactions').update(record.id, { model: own.model, why: own.why, whyText: own.whyText, ...(own.metadata.provider === undefined ? {} : { provider: own.metadata.provider }) });
        return this.#write(input, own, maxOutput, target);
      });
      if (written.summary === '') throw new Error('the model wrote no summary');
      const text = compactionMessage(written.summary);
      const latest = await store.table('sessions').get(session.id);
      if (latest === undefined) throw new Error(`no session ${session.id}`);
      const estimator = tokens === undefined ? undefined : await tokens.forModel(continuing);
      // the part of the prompt that isn't the conversation (instructions, fn declarations) stays; the conversation is the summary and what follows it
      const fixed = estimator === undefined ? 0 : Math.max(0, size.tokens - estimator.messages(workingTranscript(latest)));
      const compacted: SessionCompacted = { compaction: record.id, upTo: input.upTo, text };
      const after = estimator === undefined ? 0 : fixed + estimator.messages(workingTranscript({ transcript: latest.transcript, compacted }));
      await store.tx(async (tx) => {
        const now = await tx.table('sessions').get(session.id);
        if (now === undefined) return;
        await tx.table('sessions').update(session.id, { compacted, tools: [...new Set([...now.tools, CHAT_SEARCH_FN, CHAT_READ_FN])], updatedAt: clock() });
      });
      record = await store.table('compactions').update(record.id, {
        status: 'done', summary: written.summary, cutShort: written.cutShort, tokensAfter: after, cost: written.cost, endedAt: clock(),
        ...(written.modelCall === undefined ? {} : { modelCall: written.modelCall }), ...(written.cached === undefined ? {} : { cached: written.cached }),
      });
      log.info('compaction.done', { session: session.id, compaction: record.id, before: size.tokens, after, cost: written.cost, cached: written.cached ?? null, cutShort: written.cutShort });
    } catch (error) {
      const reason = messageOf(error);
      record = await store.table('compactions').update(record.id, { status: 'failed', error: reason, endedAt: clock() });
      log.warn('compaction.failed', { session: session.id, compaction: record.id, error: reason });
    }
    bus.publish('compaction', { compaction: record });
    return record;
  }

  /** The chat's own model, with why. */
  #own(chat: CompactInput['chat'], whyText: string): Picked {
    return { model: chat.model, metadata: chat.metadata, why: 'chat-model', whyText };
  }

  /** The chat's own model (its cache holds the chat), or the Compaction role's when the chat is old or set to always. */
  async #pick(chat: CompactInput['chat'], settings: ResolvedCompaction, lastCallAt: number | undefined): Promise<Picked> {
    const role = await this.#deps.roles.resolve('compact');
    const own = this.#own(chat, 'The chat\'s own model writes it, so its provider\'s prompt cache reads the conversation it already holds.');
    if (role === undefined) return own;
    const metadata: HubCallMetadata = { model: role.model, provider: role.provider };
    if (settings.oldChatMinutes === 0) return { model: role.model, metadata, why: 'role', whyText: `The Compaction role's model (${role.model}) writes every compaction.` };
    if (chat.model === AUTO_MODEL) return { model: role.model, metadata, why: 'role', whyText: `The chat's model is chosen per call, so the Compaction role's model (${role.model}) writes it.` };
    const age = lastCallAt === undefined ? Number.POSITIVE_INFINITY : this.#deps.clock() - lastCallAt;
    if (age <= settings.oldChatMinutes * 60_000) return own;
    const ago = lastCallAt === undefined ? 'The chat has no model call to keep its cache warm' : `The chat's last model call was ${agoText(age)} ago`;
    return { model: role.model, metadata, why: 'old-chat', whyText: `${ago}, so its prompt cache is likely cold: the Compaction role's model (${role.model}) writes it.` };
  }

  /** One summary call: the chat's request with the ask after it, no fn declared (`withoutFns`), the reply capped. */
  async #write(input: CompactInput, picked: Picked, maxOutput: number, target: number): Promise<{ summary: string; cutShort: boolean; cost: number; cached?: number; modelCall?: Compaction['modelCall'] }> {
    const { session } = input;
    const { request } = await this.#deps.request({ session, user: input.by, model: picked.model, metadata: picked.metadata, ask: compactionPrompt(target) });
    // no fn declared: the summary needs none, and a fn schema a provider refuses can't fail it; the reply's cap is explicit
    const sent: Request = { ...withoutFns(request), maxTokens: maxOutput };
    const receipts = new CallReceipts();
    const scope = input.run === undefined || input.turn === undefined ? undefined : new LlmCallScope({
      run: input.run.id, turn: input.run.turn, session: input.run.session, fn: input.run.fn, actor: input.run.actor, iteration: 0, priority: input.run.priority, limits: input.turn.limits,
      queuedAt: this.#deps.clock(),
    });
    const ctx: HubCallContext = { receipts, purpose: COMPACTION_PURPOSE, ...(scope === undefined ? { actor: input.by, session: session.id } : { call: scope }) };
    let text = '';
    let finish: string | undefined;
    let usage: Usage | undefined;
    for await (const chunk of this.#deps.llm.streamer(sent, ctx, picked.metadata, input.signal ?? new AbortController().signal)) {
      if (chunk.content !== undefined) text += chunk.content;
      if (chunk.finishReason !== undefined) finish = chunk.finishReason;
      if (chunk.usage !== undefined) usage = chunk.usage;
    }
    const last = receipts.last;
    const cached = usage?.text?.cached;
    return {
      summary: cleanSummary(text), cutShort: finish === 'length', cost: receipts.cost,
      ...(cached === undefined ? {} : { cached }), ...(last === undefined ? {} : { modelCall: last.modelCall }),
    };
  }

  /**
   * Undo the compaction in force: the model reads the full messages again (the compaction before it back in force, if
   * any). Refused when it isn't the one in force, or when the messages wouldn't fit the chat's model.
   */
  async undo(id: CompactionId, by: ActorId): Promise<Compaction> {
    const { store, clock, bus, log } = this.#deps;
    const record = await store.table('compactions').get(id);
    if (record === undefined) throw new CompactionRefused('not-found', `No compaction ${id}.`);
    const session = await store.table('sessions').get(record.session);
    if (session === undefined) throw new CompactionRefused('not-found', `No compaction ${id}.`);
    if (record.undone) throw new CompactionRefused('conflict', 'This compaction was undone already.');
    if (session.compacted?.compaction !== id) throw new CompactionRefused('conflict', 'Only the latest compaction in force can be undone. Undo the later one first.');
    if (session.status !== 'idle') throw new CompactionRefused('conflict', 'The chat is answering. Undo the compaction once the answer finishes.');
    const previous = record.previous === undefined ? undefined : await store.table('compactions').get(record.previous);
    const restored: SessionCompacted | undefined = previous?.status === 'done' && !previous.undone ? { compaction: previous.id, upTo: previous.upTo, text: compactionMessage(previous.summary) } : undefined;
    const tokens = this.#deps.tokens;
    if (tokens !== undefined) {
      const { model } = await this.chatModel(session);
      const estimator = await tokens.forModel(model);
      const { tokens: now } = await this.size(session);
      // the prompt now (as reported, or as estimated since the compaction), grown by what the summary stands for less the
      // summary: only the difference is estimated, so the fixed part (instructions, fn declarations) is the provider's count
      const grown = now + Math.max(0, estimator.messages(workingTranscript({ transcript: session.transcript, compacted: restored })) - estimator.messages(workingTranscript(session)));
      const room = estimator.limits.contextWindow - estimator.limits.maxOutputTokens;
      if (grown > room) {
        throw new CompactionRefused('conflict', `The full chat is about ${grown.toLocaleString('en-US')} tokens, more than ${model} can take with room for its answer (${room.toLocaleString('en-US')}). Switch to a model with a larger window to undo it.`);
      }
    }
    await store.tx(async (tx) => {
      const now = await tx.table('sessions').get(session.id);
      if (now === undefined) return;
      const { compacted: _compacted, ...rest } = now;
      await tx.table('sessions').put({ ...rest, ...(restored === undefined ? {} : { compacted: restored }), updatedAt: clock() });
    });
    const undone = await store.table('compactions').update(id, { undone: true, undoneBy: by, undoneAt: clock() });
    log.info('compaction.undone', { session: session.id, compaction: id, by, restored: restored?.compaction ?? null });
    bus.publish('compaction', { compaction: undone });
    return undone;
  }
}
