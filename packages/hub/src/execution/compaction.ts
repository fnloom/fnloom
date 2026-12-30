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
 *   reply capped explicitly at the size and a quarter, held to the model's most. Purpose `compaction`: a run's when it
 *   runs in a turn (its turn's budgets), else the hub's own work charged to the person it serves. A reply cut at its cap
 *   is kept and marked; a refused or failed call leaves the chat as it was (its history fitted without a model, as
 *   before) and the line says why.
 * - **Which model, and how:** the cheapest by estimate (`#plan`, `compactionCost`) of: the chat's own model sent the
 *   chat's own request with its fns declared but not callable (`toolChoice: 'none'`), so its provider's prompt cache
 *   reads the prefix (`cached`: only while that cache is likely warm, the chat's last call to the same model within
 *   `oldChatMinutes`); the chat's own model with no fn declared (`withoutFns`, the calls and results written out as
 *   text, so a fn's schema a provider refuses can never stop it: `plain`); the Compaction role's model the same way
 *   (`role`). `alwaysCompactionModel` makes it the role's. A refused `cached` request falls back to the next cheapest.
 *   The record keeps each way's estimate and a line saying why.
 * - **After:** `Session.compacted` points at it; the full transcript is kept (turns' starts and undo cut it by index);
 *   the chat's fns gain `hub/chat_search` and `hub/chat_read`. A later compaction reads the summary as part of the
 *   conversation, so it folds it in. Undo puts the one before back.
 */
import type { Message, Request, Usage } from '@aeye/core';
import { LlmPayloadType, parseValue } from '@fnloom/sdk';
import {
  CHAT_READ_FN, CHAT_SEARCH_FN, Json, workingTranscript, COMPACTION_OPTION, COMPACTION_PURPOSE, COMPACTION_SETTING, CompactionSettings, compactionMessage, formatCost, mintId, ModelChoice, promptTokenCount,
  type ActorId, type Compaction, type CompactionCheck, type CompactionEstimate, type CompactionOption, type CompactionId, type CompactionModelWhy, type CompactionsView, type CompactionCause, type ModelCall,
  type ResolvedCompaction, type Run, type Session, type SessionCompacted, type SessionId, type Turn, type CompactionSettingFrom,
} from '@fnloom/core';
import type { PlannedPrompt, TokenEstimates, TokenEstimator } from '../contextor/index.ts';
import { AUTO_MODEL } from '../contextor/limits.ts';
import { PromptTooLarge } from '../contextor/planner.ts';
import { splitThinking } from '../contextor/render.ts';
import { isPersonMessage } from '../contextor/history.ts';
import { chatPolicyFor } from '../chat/setting-policy.ts';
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
  /** How long a prompt cache counts as warm (minutes); also read as FNLOOM_COMPACT_OLD_MINUTES. Shared with the request cost estimate. */
  readonly FNLOOM_PROMPT_CACHE_MINUTES: number;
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
  const old = pick('oldChatMinutes', defaults.FNLOOM_PROMPT_CACHE_MINUTES);
  const always = pick('alwaysCompactionModel', false);
  const min = Math.min(defaults.FNLOOM_COMPACT_MIN_TOKENS, defaults.FNLOOM_COMPACT_MAX_TOKENS);
  return {
    threshold: threshold.value, size: size.value, oldChatMinutes: old.value, alwaysCompactionModel: always.value, minTokens: min, maxTokens: Math.max(min, defaults.FNLOOM_COMPACT_MAX_TOKENS),
    from: { threshold: threshold.from, size: size.from, oldChatMinutes: old.from, alwaysCompactionModel: always.from },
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

/** A model's text prices, in dollars per million tokens (`cached`: prompt tokens read from its prompt cache). */
export interface CompactionPrices {
  readonly input: number;
  readonly output: number;
  readonly cached?: number | undefined;
}

/**
 * A compaction's estimated cost: the prompt's uncached tokens at the input price, its cached ones at the cached-input
 * price (the input price when the model has none), and the summary's size at the output price. Undefined without prices.
 */
export function compactionCost(estimate: Pick<CompactionEstimate, 'input' | 'cached' | 'output'>, prices: CompactionPrices | undefined): number | undefined {
  if (prices === undefined) return undefined;
  const cached = Math.min(estimate.cached, estimate.input);
  return ((estimate.input - cached) * prices.input + cached * (prices.cached ?? prices.input) + estimate.output * prices.output) / 1_000_000;
}

/**
 * The ways a compaction could be written, cheapest first: the priced ones by estimated cost (in the given order when
 * equal), then those that couldn't be priced, in the given order (the preference when nothing is priced).
 */
export function byCost<T extends Pick<CompactionEstimate, 'cost'>>(estimates: readonly T[]): T[] {
  const priced = estimates.filter((one) => one.cost !== undefined).sort((a, b) => (a.cost ?? 0) - (b.cost ?? 0));
  return [...priced, ...estimates.filter((one) => one.cost === undefined)];
}

/** A cost as the line says it, written as money is everywhere (`formatCost`): "$0.0123", "$0.0004". */
export function estimateText(cost: number): string {
  return formatCost(cost);
}

/** How each option reads after the model's name in the line. */
const OPTION_WORDS = {
  cached: 'its own request, prompt cache warm',
  plain: 'no fns',
  role: 'the Compaction role\'s model',
} as const satisfies Record<CompactionOption, string>;

/** One way a compaction could be written: the model, the request it would send, its estimate. */
interface Candidate extends CompactionEstimate {
  readonly metadata: HubCallMetadata;
  readonly sent: Request;
  readonly target: number;
  readonly maxOutput: number;
}

/** The ways a compaction will be tried, in order, with why the first. */
interface Plan {
  readonly order: readonly Candidate[];
  readonly estimates: readonly CompactionEstimate[];
  readonly why: CompactionModelWhy;
  readonly whyText: string;
}

/** A chat's agent's last model call since the compaction in force: its model, when it ended, its prompt's and its answer's tokens. */
export interface LastCall {
  readonly model: string;
  readonly provider: string;
  readonly at: number;
  readonly prompt: number;
  readonly output: number;
}

/** Whether a model call went to `model` (a bare id, or `provider/id`). */
export function sameModel(call: Pick<ModelCall, 'model' | 'provider'>, model: string): boolean {
  return call.model === model || `${call.provider}/${call.model}` === model;
}

/**
 * Whether a chat's prompt cache is likely still warm for a request to `model` now: its agent's last call went to the
 * same model (not one chosen per call) within the cache's lifetime (`oldChatMinutes`, "Prompt cache lasts"; 0: never).
 * The one rule a compaction's `cached` way and a draft's cost estimate (`request-cost.ts`) both go by.
 */
export function cacheWarm(last: Pick<LastCall, 'model' | 'provider' | 'at'> | undefined, model: string, minutes: number, now: number): boolean {
  if (last === undefined || model === AUTO_MODEL || !sameModel(last, model)) return false;
  return minutes > 0 && now - last.at <= minutes * 60_000;
}

/** What a summary call wrote. */
interface Written {
  readonly summary: string;
  readonly cutShort: boolean;
  readonly cost: number;
  readonly cached?: number;
  readonly modelCall?: Compaction['modelCall'];
}

/** A candidate's estimate as the record keeps it. */
function estimateOf(candidate: Candidate): CompactionEstimate {
  return { option: candidate.option, model: candidate.model, input: candidate.input, cached: candidate.cached, output: candidate.output, ...(candidate.cost === undefined ? {} : { cost: candidate.cost }) };
}

/** The line a priced choice gives: "Compacted with m (no fns): cheapest (est. $0.012 vs $0.041 with the cache, $0.03 with r)". */
function whyLine(chosen: Pick<CompactionEstimate, 'option' | 'model' | 'cost'>, estimates: readonly CompactionEstimate[], label: string): string {
  const others = estimates.filter((one) => one.option !== chosen.option && one.cost !== undefined)
    .map((one) => `${estimateText(one.cost ?? 0)} ${one.option === 'role' ? `with ${one.model}` : one.option === 'plain' ? 'with no fns' : 'with the cache'}`);
  const est = chosen.cost === undefined ? '' : ` (est. ${estimateText(chosen.cost)}${others.length === 0 ? '' : ` vs ${others.join(', ')}`})`;
  return `Compacted with ${chosen.model} (${OPTION_WORDS[chosen.option]}): ${label}${est}`;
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
  readonly trigger: CompactionCause;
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

  /**
   * What a chat compacts by: its own settings, then its owner's, then the admin's, then the hub's. When its owner's
   * admin locked the chat's Compaction (the chat settings policy), its own settings don't count, in a chat that set
   * them before the lock too.
   */
  async settings(session: Pick<Session, 'owner' | 'compactionSettings'>): Promise<ResolvedCompaction> {
    const locked = session.compactionSettings !== undefined && (await chatPolicyFor(this.#deps.store, session.owner)).settings.compaction?.locked === true;
    return resolveCompaction({ chat: locked ? undefined : session.compactionSettings, person: await this.personSettings(session.owner), admin: (await this.adminSettings()).value }, this.defaults);
  }

  /**
   * The chat's prompt now: its agent's last call's, as the provider reported it, or, when a compaction is newer than
   * that call, the estimate after it; with when the chat last called a model (its agent or a compaction).
   */
  async size(session: Pick<Session, 'id' | 'compacted'>): Promise<{ tokens: number; lastCallAt?: number; last?: LastCall; typicalOutput?: number }> {
    const calls = (await this.#deps.store.table('modelCalls').find({ where: { session: session.id, modality: 'chat' }, order: [['startedAt', 'desc']], limit: LOOKBACK })).items;
    const agents = calls.filter(agentChat);
    const last = agents[0];
    const warm = calls.find((call) => call.status === 'done' && (agentChat(call) || call.purpose === COMPACTION_PURPOSE));
    // what the chat's agent usually answers with: the mean answer of its recent calls
    const outputs = agents.flatMap((call) => (call.units.modality === 'chat' ? [call.units.output] : []));
    const typical = outputs.length === 0 ? {} : { typicalOutput: Math.round(outputs.reduce((sum, one) => sum + one, 0) / outputs.length) };
    const active = session.compacted === undefined ? undefined : await this.#deps.store.table('compactions').get(session.compacted.compaction);
    const lastCallAt = warm?.startedAt;
    if (active?.tokensAfter !== undefined && (last === undefined || last.startedAt < active.createdAt)) return { tokens: active.tokensAfter, ...(lastCallAt === undefined ? {} : { lastCallAt }), ...typical };
    if (last === undefined) {
      // an imported chat (`chat-transfer.ts`) has no model calls of this hub's: its agent's newest recorded call says how big its prompt was
      const [recorded] = (await this.#deps.store.table('llmInteractions').find({
        where: { session: session.id, system: { exists: false }, status: 'done' }, order: [['queuedAt', 'desc']], limit: 1, unread: { request: { messages: [] }, response: undefined },
      })).items;
      if (recorded?.usage !== undefined) return { tokens: promptTokenCount(recorded.usage), ...typical };
    }
    const tokens = last?.units.modality === 'chat' ? promptTokenCount(last.units) : 0;
    const output = last?.units.modality === 'chat' ? last.units.output : 0;
    // the chat's agent's last call, whose prompt (the same prefix a compaction's own request starts with) its provider may still have cached
    const agent: LastCall | undefined = last === undefined ? undefined : { model: last.model, provider: last.provider, at: last.endedAt ?? last.startedAt, prompt: tokens, output };
    return { tokens, ...(lastCallAt === undefined ? {} : { lastCallAt }), ...(agent === undefined ? {} : { last: agent }), ...typical };
  }

  /**
   * The tokens of the request a chat's agent would send now with no new message (its system prompt, fn declarations
   * and conversation, as the contextor plans them), for a chat with no call of its agent to measure from. Nothing is
   * called; undefined when it can't be planned (the agent is gone, or the chat doesn't fit the model).
   */
  async plannedTokens(session: Session, user: ActorId, model: string, metadata: HubCallMetadata): Promise<number | undefined> {
    try {
      return (await this.#deps.request({ session, user, model, metadata, ask: '' })).planned.estimate;
    } catch (error) {
      this.#deps.log.info('compaction.planned-failed', { session: session.id, model, error: messageOf(error) });
      return undefined;
    }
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
    const continuing = input.next?.model ?? input.chat.model;
    const window = tokens === undefined ? 0 : (await tokens.forModel(continuing)).limits.contextWindow;
    let plan: Plan | undefined;
    let planned: unknown;
    try {
      plan = await this.#plan(input, settings, size, window);
    } catch (error) {
      planned = error;
    }
    const first = plan?.order[0];
    let record: Compaction = {
      id: mintId('compaction', this.#deps.random), session: session.id, status: 'running', trigger: input.trigger, by: input.by, upTo: input.upTo,
      ...(session.compacted === undefined ? {} : { previous: session.compacted.compaction }),
      // the line goes before the message it was made for (a send's, or a step's when its exchange stays whole), else where it was made
      ...(input.turn?.message !== undefined && (input.trigger === 'threshold' || input.upTo < session.transcript.length) ? { before: input.turn.message } : {}),
      ...(input.turn === undefined ? {} : { turn: input.turn.id }), ...(input.run === undefined ? {} : { run: input.run.id }),
      summary: '', target: first?.target ?? 1, maxOutput: first?.maxOutput ?? 1, model: first?.model ?? input.chat.model,
      ...(first?.metadata.provider === undefined ? {} : { provider: first.metadata.provider }), why: plan?.why ?? 'chat-model', whyText: plan?.whyText ?? '',
      ...(first === undefined ? {} : { option: first.option }), ...(plan === undefined ? {} : { estimates: [...plan.estimates] }),
      tokensBefore: size.tokens, window, cost: 0, cutShort: false, undone: false, createdAt: clock(),
    };
    await store.table('compactions').insert(record);
    bus.publish('compaction', { compaction: record });
    log.info('compaction.started', { session: session.id, compaction: record.id, trigger: input.trigger, model: record.model, option: record.option ?? null, why: record.why, target: record.target, tokens: size.tokens });
    try {
      if (plan === undefined || first === undefined) throw planned instanceof Error ? planned : new Error('no model can write the summary');
      let written: Written | undefined;
      let tried = first;
      for (const candidate of plan.order) {
        if (candidate !== first) {
          // the cached request was refused (as a provider may, with fns declared but none callable): the next cheapest way, with no fns
          record = await store.table('compactions').update(record.id, {
            model: candidate.model, option: candidate.option, target: candidate.target, maxOutput: candidate.maxOutput, why: plan.why === 'always' ? plan.why : 'cheapest',
            whyText: `${whyLine(candidate, plan.estimates, 'next cheapest')}; ${tried.model} refused its own request with fns declared`,
            ...(candidate.metadata.provider === undefined ? {} : { provider: candidate.metadata.provider }),
          });
        }
        try {
          written = await this.#write(input, candidate);
          break;
        } catch (error) {
          if (candidate.option !== 'cached' || input.signal?.aborted === true) throw error;
          log.warn('compaction.cached-refused', { session: session.id, model: candidate.model, error: messageOf(error) });
          tried = candidate;
        }
      }
      if (written === undefined) throw new Error('no model could write the summary');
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

  /** A model's token estimator (its limits and calibration), when the hub has the contextor's. */
  async estimator(model: string): Promise<TokenEstimator | undefined> {
    return this.#deps.tokens === undefined ? undefined : this.#deps.tokens.forModel(model);
  }

  /** A model's text prices from the hub's model list, when it has them. */
  prices(model: string, provider: string | undefined): CompactionPrices | undefined {
    const models = this.#deps.llm.models?.() ?? [];
    const found = models.find((one) => (one.id === model || `${one.provider}/${one.id}` === model) && (provider === undefined || one.provider === provider))
      ?? models.find((one) => one.id === model || `${one.provider}/${one.id}` === model);
    return found?.pricing;
  }

  /**
   * The ways this compaction can be written, cheapest first by estimate (`compactionCost`), and why the first:
   * - `cached`: the chat's own model, sent the chat's own request (the same system prompt, fn declarations and messages)
   *   with the fns declared but not callable (`toolChoice: 'none'`), so the provider's prompt cache reads the prefix it
   *   holds. Only while that cache is likely warm: the chat's agent's last call went to the same model, within the
   *   cache's lifetime (`oldChatMinutes`), and the model has a cached-input price (or no prices at all).
   * - `plain`: the chat's own model with no fns, each call written out as text (`withoutFns`); its prompt is all uncached.
   * - `role`: the Compaction role's model, the same way, when a role is set and it can take the chat.
   * With `alwaysCompactionModel`, only `role` (when set). A request a model can't take is left out.
   */
  async #plan(input: CompactInput, settings: ResolvedCompaction, size: { tokens: number; last?: LastCall }, window: number): Promise<Plan> {
    const { tokens } = this.#deps;
    const { chat } = input;
    const role = await this.#deps.roles.resolve('compact');
    const now = this.#deps.clock();
    const last = size.last;
    const age = last === undefined ? Number.POSITIVE_INFINITY : now - last.at;
    const warm = cacheWarm(last, chat.model, settings.oldChatMinutes, now);
    const draft = async (option: CompactionOption, model: string, metadata: HubCallMetadata): Promise<Candidate[]> => {
      const writerMax = tokens === undefined ? 4096 : (await tokens.forModel(model)).limits.maxOutputTokens;
      const { target, maxOutput } = summaryTarget(settings, window, writerMax);
      const { request, planned } = await this.#deps.request({ session: input.session, user: input.by, model, metadata, ask: compactionPrompt(target) });
      const prices = this.prices(model, metadata.provider);
      const make = (kind: CompactionOption, sent: Request, cached: number): Candidate => {
        const estimate = { option: kind, model, input: planned.estimate, cached: Math.min(cached, planned.estimate), output: target };
        const cost = compactionCost(estimate, prices);
        return { ...estimate, ...(cost === undefined ? {} : { cost }), metadata, sent, target, maxOutput };
      };
      if (option === 'role') return [make('role', { ...withoutFns(request), maxTokens: maxOutput }, 0)];
      const plain = make('plain', { ...withoutFns(request), maxTokens: maxOutput }, 0);
      // the cache only pays where the model reads one: a model priced without a cached-input price reads none
      const caches = prices === undefined || prices.cached !== undefined;
      // the same request the chat sends, fns declared but not callable: only the ask after it is new to the cache
      return warm && caches && last !== undefined ? [make('cached', { ...request, toolChoice: 'none', maxTokens: maxOutput }, last.prompt), plain] : [plain];
    };
    const roleMetadata: HubCallMetadata | undefined = role === undefined ? undefined : { model: role.model, provider: role.provider };
    const candidates: Candidate[] = [];
    const left: string[] = [];
    const add = async (option: CompactionOption, model: string, metadata: HubCallMetadata): Promise<void> => {
      try {
        candidates.push(...await draft(option, model, metadata));
      } catch (error) {
        // a model that can't take the whole chat is left out
        if (!(error instanceof PromptTooLarge)) throw error;
        this.#deps.log.warn('compaction.too-large', { session: input.session.id, model, error: messageOf(error) });
        left.push(model);
      }
    };
    if (role !== undefined && roleMetadata !== undefined && settings.alwaysCompactionModel) {
      await add('role', role.model, roleMetadata);
      // the role's model can't take the chat: the chat's own, which holds it, writes it instead
      if (candidates.length === 0) await add('plain', chat.model, chat.metadata);
      const [only] = candidates;
      if (only === undefined) throw new Error(`neither ${role.model} nor ${chat.model} can take the whole chat`);
      const estimates = candidates.map(estimateOf);
      if (only.option !== 'role') return { order: candidates, estimates, why: 'chat-model', whyText: `Compacted with ${only.model}: the Compaction role's model (${role.model}) can't take the whole chat` };
      return { order: candidates, estimates, why: 'always', whyText: `Compacted with ${only.model}: "Always use compaction model for compaction" is on${only.cost === undefined ? '' : ` (est. ${estimateText(only.cost)})`}` };
    }
    // the chat's model chosen per call has no cache to read and no price to estimate
    if (chat.model !== AUTO_MODEL || roleMetadata === undefined) await add('plain', chat.model, chat.metadata);
    if (role !== undefined && roleMetadata !== undefined) await add('role', role.model, roleMetadata);
    if (candidates.length === 0) throw new Error(`no model can take the whole chat (${left.join(', ')})`);
    // the preference when nothing can be priced: the warm cache, then the role's model when the chat's cache is cold, then the chat's own
    const rank = (candidate: Candidate): number => (candidate.option === 'cached' ? 0 : candidate.option === 'role' && !warm ? 1 : candidate.option === 'plain' ? 2 : 3);
    const order = byCost([...candidates].sort((a, b) => rank(a) - rank(b)));
    const estimates = candidates.map(estimateOf);
    const [best] = order;
    if (best === undefined) throw new Error('no model can write the summary');
    // one way only (no role set, the cache cold): nothing to compare
    if (order.length === 1) return { order, estimates, why: best.option === 'role' ? 'role' : 'chat-model', whyText: whyLine(best, estimates, 'the only way') };
    if (best.cost !== undefined) return { order, estimates, why: 'cheapest', whyText: whyLine(best, estimates, 'cheapest') };
    // nothing priced: the reason in the old terms
    if (best.option === 'role') {
      if (chat.model === AUTO_MODEL) return { order, estimates, why: 'role', whyText: `Compacted with ${best.model}: the chat's model is chosen per call, so the Compaction role's model writes it` };
      const ago = last === undefined ? 'the chat has no model call to keep its cache warm' : `the chat's last model call was ${agoText(age)} ago`;
      return { order, estimates, why: 'old-chat', whyText: `Compacted with ${best.model}: ${ago}, so its prompt cache is likely cold (no prices to compare)` };
    }
    return { order, estimates, why: 'chat-model', whyText: `Compacted with ${best.model} (${OPTION_WORDS[best.option]}): no prices to compare` };
  }

  /** One summary call: a candidate's request (the chat's own with fns not callable, or with no fn declared), the reply capped. */
  async #write(input: CompactInput, candidate: Candidate): Promise<Written> {
    const { session } = input;
    const receipts = new CallReceipts();
    const scope = input.run === undefined || input.turn === undefined ? undefined : new LlmCallScope({
      run: input.run.id, turn: input.run.turn, session: input.run.session, fn: input.run.fn, actor: input.run.actor, iteration: 0, priority: input.run.priority, limits: input.turn.limits,
      queuedAt: this.#deps.clock(),
    });
    const ctx: HubCallContext = { receipts, purpose: COMPACTION_PURPOSE, ...(scope === undefined ? { actor: input.by, session: session.id } : { call: scope }) };
    let text = '';
    let finish: string | undefined;
    let usage: Usage | undefined;
    for await (const chunk of this.#deps.llm.streamer(candidate.sent, ctx, candidate.metadata, input.signal ?? new AbortController().signal)) {
      if (chunk.content !== undefined) text += chunk.content;
      if (chunk.finishReason !== undefined) finish = chunk.finishReason;
      if (chunk.usage !== undefined) usage = chunk.usage;
    }
    // with fns declared, a model may still try to call one: a reply with no words is a refusal, so the next way is tried
    if (candidate.option === 'cached' && cleanSummary(text) === '') throw new Error('the model wrote no summary');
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
