/**
 * The request cost warning (plan 2026-12-11): an admin sets a dollar threshold (Settings › Hub, "Warn before costly
 * requests"; off out of the box), and while someone writes in a chat the hub estimates what sending it would cost for
 * one model request. When the estimate is over the threshold, a quiet line above the message box says "This request
 * may be above the $X threshold" ("may": the turn's fn calls make more requests). Its details say the model, the input,
 * cached and output tokens, and why the prompt cache was or wasn't counted.
 *
 * The estimate is the hub's (`execution/request-cost.ts`): the prompt the chat's last request sent (as its provider
 * reported it) plus its answer, the new text and its attachments; at the cached-input price for the part the provider
 * likely still has cached (the last request went to the same model within the "Prompt cache lasts" minutes, and the
 * model has a cached-input price), else at the input price; plus the chat's usual answer at the output price. Only for
 * a model whose prices are known: a model chosen per call, a router, or a model with no prices gives no estimate and
 * no warning.
 *
 * Who sees what follows "Show people their own spending" (`SpendingVisibility`): someone shown no cost figures gets the
 * warning without any (`hidden`: "This request may be above the cost threshold"), and a model name they may not see is
 * blank.
 */
import { z } from 'zod';
import { formatCost } from './money.ts';
import { SessionId, Timestamp, Usd } from './primitives.ts';

/** The hub option the threshold is kept under. */
export const REQUEST_WARNING_OPTION = 'requestWarning';

/** The admin's setting: the threshold in dollars per request; absent, no warning (the default). */
export const RequestWarning = z.object({ threshold: Usd.positive().max(10_000).optional() });
export type RequestWarning = z.infer<typeof RequestWarning>;

/**
 * The setting as a person reads it: whether warnings are on, and the threshold (left out for someone shown no cost
 * figures), with who set it.
 */
export const RequestWarningView = z.object({
  on: z.boolean(),
  value: RequestWarning,
  setBy: z.string().optional(),
  updatedAt: Timestamp.optional(),
});
export type RequestWarningView = z.infer<typeof RequestWarningView>;

/** Asking for a draft's estimate: the chat, the text as written so far, and how many files are staged with it. */
export const RequestEstimateQuery = z.object({
  session: SessionId,
  text: z.string().max(400_000),
  attachments: z.number().int().min(0).max(100).default(0),
});
export type RequestEstimateQuery = z.infer<typeof RequestEstimateQuery>;

/**
 * Why the prompt cache was or wasn't counted: `warm` (the last request went to the same model within the cache's
 * lifetime), `cold` (longer ago), `no-last-call` (the chat has sent none yet, or none since its compaction),
 * `other-model` (the last request went to another model), `cache-off` (the lifetime is set to 0),
 * `no-cached-price` (the model has no cached-input price, so all of it is at the input price).
 */
export const RequestCacheWhy = z.enum(['warm', 'cold', 'no-last-call', 'other-model', 'cache-off', 'no-cached-price']);
export type RequestCacheWhy = z.infer<typeof RequestCacheWhy>;

/**
 * One request's estimate: its cost, the model (blank for someone who may not see model names), the prompt's tokens
 * (`input`, the cached ones among them), the answer's (`output`), why the cache counted or not, when the last request
 * was, and how long the cache counts as warm (minutes).
 */
export const RequestCostEstimate = z.object({
  cost: Usd,
  model: z.string(),
  input: z.number().int().min(0),
  cached: z.number().int().min(0),
  output: z.number().int().min(0),
  cache: RequestCacheWhy,
  lastAt: Timestamp.optional(),
  cacheMinutes: z.number().int().min(0),
});
export type RequestCostEstimate = z.infer<typeof RequestCostEstimate>;

/**
 * A draft's answer: whether to warn, and (for someone shown cost figures) the threshold and the estimate. No estimate
 * when warnings are off or the model's prices aren't known; `hidden` for someone shown no cost figures.
 */
export const RequestEstimate = z.object({
  warn: z.boolean(),
  threshold: Usd.optional(),
  hidden: z.boolean().optional(),
  estimate: RequestCostEstimate.optional(),
});
export type RequestEstimate = z.infer<typeof RequestEstimate>;

/** Whether an estimate is over the threshold (equal is not over). */
export function overThreshold(cost: number, threshold: number): boolean {
  return cost > threshold;
}

/** The warning's words: with the threshold when it may be shown, else without any figure. */
export function requestWarningText(threshold: number | undefined): string {
  return threshold === undefined ? 'This request may be above the cost threshold' : `This request may be above the ${formatCost(threshold)} threshold`;
}

/** How long ago, in a few words: "less than a minute ago", "3 min ago", "2 h ago". */
function agoWords(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return 'less than a minute ago';
  if (minutes < 120) return `${String(minutes)} min ago`;
  return `${String(Math.round(minutes / 60))} h ago`;
}

/** Why the cache was or wasn't counted, in words ("cached: the last request was 3 min ago, within the 5 min the prompt cache lasts"). */
export function requestCacheText(estimate: Pick<RequestCostEstimate, 'cache' | 'lastAt' | 'cacheMinutes' | 'model'>, now: number): string {
  const ago = estimate.lastAt === undefined ? '' : agoWords(now - estimate.lastAt);
  const lasts = `${String(estimate.cacheMinutes)} min`;
  switch (estimate.cache) {
    case 'warm': return `Cached: the last request was ${ago}, within the ${lasts} the prompt cache lasts`;
    case 'cold': return `Not cached: the last request was ${ago}, past the ${lasts} the prompt cache lasts`;
    case 'no-last-call': return 'Not cached: this chat has sent no request to read a cache from';
    case 'other-model': return 'Not cached: the last request went to another model';
    case 'cache-off': return 'Not cached: the prompt cache is set to last 0 minutes';
    case 'no-cached-price': return `Not cached: ${estimate.model === '' ? 'the model' : estimate.model} has no cached-input price`;
  }
}

/** The estimate's details, one line each, for the warning's tooltip and its tap. */
export function requestEstimateLines(estimate: RequestCostEstimate, now: number): string[] {
  const n = (count: number): string => count.toLocaleString('en-US');
  return [
    `About ${formatCost(estimate.cost)} for one model request; fn calls in the turn make more`,
    ...(estimate.model === '' ? [] : [`Model: ${estimate.model}`]),
    `Input: ${n(estimate.input)} tokens${estimate.cached > 0 ? `, ${n(estimate.cached)} of them cached` : ''}`,
    `Output: about ${n(estimate.output)} tokens`,
    requestCacheText(estimate, now),
  ];
}

/** A threshold as an admin types it ("0.50", "$2"): blank turns warnings off; else a positive amount up to $10,000. */
export function parseThreshold(text: string): { readonly ok: true; readonly value: number | undefined } | { readonly ok: false; readonly problem: string } {
  const typed = text.trim().replace(/^\$/, '').replaceAll(',', '').trim();
  if (typed === '') return { ok: true, value: undefined };
  const value = Number(typed);
  if (!Number.isFinite(value) || value <= 0) return { ok: false, problem: 'Enter an amount in dollars above 0, or leave it blank for no warning.' };
  if (value > 10_000) return { ok: false, problem: 'Enter an amount up to $10,000.' };
  return { ok: true, value };
}
