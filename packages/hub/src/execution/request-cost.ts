/**
 * A draft's estimated cost for one model request (the request cost warning, `core/request-warning.ts`), worked out
 * the way a compaction's estimate is (`compaction.ts`: `compactionCost`, `cacheWarm`, the model's prices):
 *
 * - **Input:** the prompt the chat's agent last sent, as its provider reported it, plus that call's answer (now part of
 *   the conversation), plus the new text and its attachments. A chat whose agent has made no call since its compaction
 *   starts from the compaction's estimate; one that has made none at all, from the request its agent would send now,
 *   as the contextor plans it (system prompt, fn declarations, conversation).
 * - **Cached:** the last prompt, when the provider likely still has it cached (`cacheWarm`: the last call went to the
 *   same model within "Prompt cache lasts") and the model has a cached-input price; then it is at that price, the rest
 *   at the input price. Otherwise all of it is at the input price.
 * - **Output:** the chat's usual answer (the mean of its agent's recent answers), else `DEFAULT_OUTPUT_TOKENS`, held to
 *   the model's most.
 *
 * Only for a model whose prices are known: a model chosen per call, a router (`routesItself`) or a model with no
 * prices gives none. One request, not a whole turn: each fn call the answer makes is another request.
 */
import { routesItself, type ActorId, type RequestCacheWhy, type RequestCostEstimate, type Session } from '@fnloom/core';
import { AUTO_MODEL } from '../contextor/limits.ts';
import { DEFAULT_CHARS_PER_TOKEN, MEDIA_PART_TOKENS, MESSAGE_FRAMING, rawTokens } from '../contextor/tokens.ts';
import { cacheWarm, compactionCost, sameModel, type CompactionPrices, type HubCompactor, type LastCall } from './compaction.ts';
import type { HubCallMetadata } from './scope.ts';

/** The answer assumed when the chat's agent has answered nothing yet. */
export const DEFAULT_OUTPUT_TOKENS = 1_000;

/** What one request's estimate is made from. */
export interface RequestCostParts {
  /** The model the next turn will use (`AUTO_MODEL` when it is chosen per call). */
  readonly model: string;
  readonly prices: CompactionPrices | undefined;
  /** The tokens the next prompt starts from (the last prompt and its answer, or the planned request). */
  readonly base: number;
  /** The new text's and attachments' tokens. */
  readonly added: number;
  readonly output: number;
  /** The chat's agent's last call since the compaction in force, if any. */
  readonly last?: Pick<LastCall, 'model' | 'provider' | 'at' | 'prompt'> | undefined;
  /** How long the prompt cache counts as warm (minutes). */
  readonly cacheMinutes: number;
  readonly now: number;
}

/** Prices a cost can be worked out from: input and output known, none negative (a router's "varies"). */
export function knownPrices(prices: CompactionPrices | undefined): prices is CompactionPrices {
  if (prices === undefined) return false;
  const all = [prices.input, prices.output, ...(prices.cached === undefined ? [] : [prices.cached])];
  return all.every((price) => Number.isFinite(price) && price >= 0);
}

/** Why the cache counts or not, for a request to `model` now. */
export function cacheWhy(parts: Pick<RequestCostParts, 'model' | 'prices' | 'last' | 'cacheMinutes' | 'now'>): RequestCacheWhy {
  const { last } = parts;
  if (last === undefined) return 'no-last-call';
  if (!sameModel(last, parts.model)) return 'other-model';
  if (parts.cacheMinutes <= 0) return 'cache-off';
  if (!cacheWarm(last, parts.model, parts.cacheMinutes, parts.now)) return 'cold';
  return parts.prices?.cached === undefined ? 'no-cached-price' : 'warm';
}

/** One request's estimate (the model's name as given), or none when its model or its prices aren't known. */
export function requestCost(parts: RequestCostParts): RequestCostEstimate | undefined {
  const { prices } = parts;
  if (parts.model === AUTO_MODEL || routesItself(parts.model) || !knownPrices(prices)) return undefined;
  const cache = cacheWhy(parts);
  const input = Math.max(0, Math.round(parts.base + parts.added));
  const cached = cache === 'warm' && parts.last !== undefined ? Math.min(parts.last.prompt, input) : 0;
  const output = Math.max(0, Math.round(parts.output));
  const cost = compactionCost({ input, cached, output }, prices) ?? 0;
  return {
    cost, model: parts.model, input, cached, output, cache, cacheMinutes: parts.cacheMinutes,
    ...(parts.last === undefined ? {} : { lastAt: parts.last.at }),
  };
}

/** What a draft's estimate reads of the compactor: the chat's model and settings, its last call, prices and tokens. */
export type DraftCompactor = Pick<HubCompactor, 'chatModel' | 'settings' | 'size' | 'prices' | 'plannedTokens' | 'estimator'>;

/** How long a chat's planned request (for a chat with no call to measure from) is kept for the next keystrokes. */
const PLANNED_FOR = 5 * 60_000;
/** The most chats whose planned request is kept. */
const PLANNED_MOST = 200;

/**
 * Drafts' estimates. A chat with no call of its agent to measure from has its request planned (nothing called), once
 * for its state, and kept a few minutes, so writing doesn't plan it again on every pause.
 */
export class DraftCosts {
  readonly #compactor: () => DraftCompactor;
  readonly #clock: () => number;
  readonly #planned = new Map<string, { readonly at: number; readonly tokens: number | undefined }>();

  constructor(compactor: () => DraftCompactor, clock: () => number) {
    this.#compactor = compactor;
    this.#clock = clock;
  }

  /** A draft's estimate in a chat (the model's name as it is), or none when its model or prices aren't known. */
  async estimate(session: Session, user: ActorId, draft: { readonly text: string; readonly attachments: number }): Promise<RequestCostEstimate | undefined> {
    const compactor = this.#compactor();
    const { model, metadata } = await compactor.chatModel(session);
    const prices = compactor.prices(model, metadata.provider);
    // nothing to estimate: the model is chosen per call, a router, or unpriced
    if (model === AUTO_MODEL || routesItself(model) || !knownPrices(prices)) return undefined;
    const now = this.#clock();
    const [settings, size, estimator] = await Promise.all([compactor.settings(session), compactor.size(session), compactor.estimator(model)]);
    const base = size.last !== undefined ? size.last.prompt + size.last.output : size.tokens > 0 ? size.tokens : await this.#plannedTokens(compactor, session, user, model, metadata, now);
    if (base === undefined) return undefined;
    const text = draft.text.trim();
    const textTokens = estimator === undefined ? rawTokens(text.length, DEFAULT_CHARS_PER_TOKEN) : estimator.text(text);
    const added = (text === '' ? 0 : textTokens + MESSAGE_FRAMING) + draft.attachments * MEDIA_PART_TOKENS;
    const most = estimator?.limits.maxOutputTokens;
    const usual = size.typicalOutput ?? DEFAULT_OUTPUT_TOKENS;
    return requestCost({ model, prices, base, added, output: most === undefined ? usual : Math.min(usual, most), last: size.last, cacheMinutes: settings.oldChatMinutes, now });
  }

  async #plannedTokens(compactor: DraftCompactor, session: Session, user: ActorId, model: string, metadata: HubCallMetadata, now: number): Promise<number | undefined> {
    const key = JSON.stringify([session.id, model, session.transcript.length, session.compacted?.compaction ?? '', session.tools.length]);
    const kept = this.#planned.get(key);
    if (kept !== undefined && now - kept.at < PLANNED_FOR) return kept.tokens;
    const tokens = await compactor.plannedTokens(session, user, model, metadata);
    this.#planned.set(key, { at: now, tokens });
    // the oldest go first once there are too many
    while (this.#planned.size > PLANNED_MOST) { const [oldest] = this.#planned.keys(); if (oldest === undefined) break; this.#planned.delete(oldest); }
    return tokens;
  }
}
