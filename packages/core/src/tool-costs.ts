/**
 * Cost and tokens by tool: what each fn costs in tokens and money, so the costly ones (large results, long
 * descriptions, big args) can be found and slimmed down.
 *
 * A model call has one actual cost and token count (its provider's usage). Its input held parts (the system prompt,
 * the fn definitions, earlier messages, the results of earlier fn calls) and its output held parts (reasoning, the
 * answer's text, the args of each fn call it made). Each part's tokens are estimated from its text (about four
 * characters a token), then the estimates are scaled so they add up exactly to the actual counts, input and output
 * each against its own count and price, cached input apart at the cached price, and each part gets its share of the
 * actual cost (`splitCallCost`). A fn's cost is then its args (its share of the output of the call that made them),
 * its definition (its share of the input of every call it was loaded in) and its result (its share of the input of
 * every later call that carried it, until it was compacted away). Because the shares add up to each call's real cost,
 * the totals by fn plus reasoning, text, the system prompt and the rest of the conversation equal the chat's cost.
 *
 * A call with no reported usage falls back to the plain estimate at the model's prices, marked `estimated`; each share
 * keeps its raw estimate and the scale it was given, so a scale far from 1 shows the estimate was poor.
 */
import { DEFAULT_CHARS_PER_TOKEN, estimateTokens } from '@aeye/ai/tokens';
import { z } from 'zod';
import { fnOfStoredToolName } from './model-names.ts';
import { promptTokenCount, type LlmMessage, type LlmRequest, type LlmUsage } from './llm.ts';
import type { LlmResponse } from './records/runs.ts';
import { ActorId, LlmInteractionId, ModelCallId, RunId, SessionId, Timestamp, TurnId, Usd } from './primitives.ts';

/** Characters a token is estimated at when no tokenizer is at hand (aeye's `DEFAULT_CHARS_PER_TOKEN`). */
export const CHARS_PER_TOKEN = DEFAULT_CHARS_PER_TOKEN;

/** Characters a picture or file in a message is counted as (about 400 tokens). */
const PICTURE_CHARS = 1_600;

/** The part of a model call a share is for. */
export const ToolCostPart = z.enum(['system', 'definition', 'history', 'result', 'reasoning', 'text', 'args']);
export type ToolCostPart = z.infer<typeof ToolCostPart>;

/**
 * How a share's figures were found: `scaled` to the provider's reported usage and cost, `estimated` from the text and
 * prices alone, or `unpriced`: no usage was reported and the model has no usable price (none, negative like
 * OpenRouter's `-1` for a router, or not a number), so its cost is unknown and kept as 0, never made up.
 */
export const ToolCostMethod = z.enum(['scaled', 'estimated', 'unpriced']);
export type ToolCostMethod = z.infer<typeof ToolCostMethod>;

/** One part of one model call: its tokens (input, cached input, output) and its share of the call's cost. */
export const ToolCostShare = z.object({
  /** `<modelCall>:<index>`. */
  id: z.string(),
  modelCall: ModelCallId,
  interaction: LlmInteractionId.optional(),
  /** The agent run that made the model call. */
  run: RunId,
  turn: TurnId.optional(),
  session: SessionId.optional(),
  actor: ActorId.optional(),
  model: z.string(),
  /** The agent step the call was made in. */
  iteration: z.number().int().min(0),
  part: ToolCostPart,
  /** The fn the part belongs to (a definition, a result, args), qualified. */
  fn: z.string().optional(),
  /** The fn call the part belongs to (a result carried, args written): its tool call id. */
  toolCall: z.string().optional(),
  /** That fn call's run, once known. */
  fnRun: RunId.optional(),
  inputTokens: z.number().min(0),
  cachedTokens: z.number().min(0),
  outputTokens: z.number().min(0),
  cost: Usd,
  /** The raw estimate of the part's tokens, before scaling. */
  estimate: z.number().int().min(0),
  /** What the estimate was multiplied by to fit the actual count (1 when estimated). */
  scale: z.number().min(0),
  method: ToolCostMethod,
  at: Timestamp,
});
export type ToolCostShare = z.infer<typeof ToolCostShare>;

/**
 * A fn run's own cost: its args and its result while the model carried it, scaled to actual (or estimated). `calls`
 * is how many later model calls carried its result; `resultTokens` its result's size as one call reads it.
 */
export const RunToolCost = z.object({
  cost: Usd,
  inputTokens: z.number().min(0),
  outputTokens: z.number().min(0),
  cachedTokens: z.number().min(0),
  /** Later model calls that carried its result, and the result's size in tokens as one of them reads it. */
  calls: z.number().int().min(0),
  resultTokens: z.number().min(0),
  method: ToolCostMethod,
});
export type RunToolCost = z.infer<typeof RunToolCost>;

/** A model's prices, in dollars per million tokens (aeye's `pricing.text`). */
export interface TextPrices {
  readonly input?: number | undefined;
  readonly output?: number | undefined;
  readonly cached?: number | undefined;
  readonly cacheWrite?: number | undefined;
}

/** One part before its share is known. */
export interface CostPart {
  readonly part: ToolCostPart;
  readonly fn?: string | undefined;
  readonly toolCall?: string | undefined;
  readonly side: 'input' | 'output';
  /** Its estimated tokens. */
  readonly estimate: number;
}

/** One part with its share. */
export interface SplitPart extends CostPart {
  readonly inputTokens: number;
  readonly cachedTokens: number;
  readonly outputTokens: number;
  readonly cost: number;
  readonly scale: number;
}

/** A call's parts with their shares, and how they were found. */
export interface CallSplit {
  readonly parts: readonly SplitPart[];
  readonly method: ToolCostMethod;
}

/** Tokens a text is estimated at, with no tokenizer at hand (aeye's `estimateTokens`, at the default characters per token). */
export { estimateTokens };

/** A message's text, as far as tokens go (pictures and files count as a small fixed size each). */
function messageText(message: LlmMessage): string {
  // a picture or a file is read as its own tokens, not its data's length: counted as a small fixed size
  const content = typeof message.content === 'string' ? message.content : message.content.map((part) => (part.type === 'text' ? part.content : ' '.repeat(PICTURE_CHARS))).join('\n');
  const calls = (message.toolCalls ?? []).map((call) => `${call.name}${call.arguments}`).join('\n');
  return calls === '' ? content : `${content}\n${calls}`;
}

/** A tool name the model saw read back as the fn's name, or as it was. */
function fnNameOf(tool: string): string {
  return fnOfStoredToolName(tool) ?? tool;
}

/**
 * The parts of a call: on the input side the system prompt, each fn's definition, the earlier conversation and each
 * fn result it carried (by the fn call it answers); on the output side reasoning, text and each fn call's args.
 */
export function callParts(request: LlmRequest, response: LlmResponse | undefined, usage?: Pick<LlmUsage, 'reasoning'>): CostPart[] {
  const parts: CostPart[] = [];
  const system = request.messages.filter((m) => m.role === 'system').map(messageText).join('\n');
  if (system !== '') parts.push({ part: 'system', side: 'input', estimate: estimateTokens(system) });
  for (const tool of request.tools ?? []) {
    parts.push({ part: 'definition', fn: fnNameOf(tool.name), side: 'input', estimate: estimateTokens(`${tool.name}${tool.description ?? ''}${JSON.stringify(tool.parameters)}`) });
  }
  // which fn each tool call id was a call of, from the assistant messages that made them
  const callFn = new Map<string, string>();
  for (const message of request.messages) for (const call of message.toolCalls ?? []) callFn.set(call.id, fnNameOf(call.name));
  let history = 0;
  for (const message of request.messages) {
    if (message.role === 'system') continue;
    if (message.role === 'tool' && message.toolCallId !== undefined) {
      parts.push({ part: 'result', fn: callFn.get(message.toolCallId), toolCall: message.toolCallId, side: 'input', estimate: estimateTokens(messageText(message)) });
      continue;
    }
    history += estimateTokens(messageText(message));
  }
  if (history > 0) parts.push({ part: 'history', side: 'input', estimate: history });
  if (response !== undefined) {
    const reasoning = estimateTokens(response.reasoning ?? '') || (usage?.reasoning ?? 0);
    if (reasoning > 0) parts.push({ part: 'reasoning', side: 'output', estimate: reasoning });
    const text = estimateTokens(response.content);
    if (text > 0) parts.push({ part: 'text', side: 'output', estimate: text });
    for (const call of response.toolCalls ?? []) parts.push({ part: 'args', fn: fnNameOf(call.name), toolCall: call.id, side: 'output', estimate: Math.max(1, estimateTokens(`${call.name}${call.arguments}`)) });
  }
  return parts;
}

/** Whole numbers for `values` that add up to `total` exactly, each as near its value as can be (largest remainder). */
function apportion(values: readonly number[], total: number): number[] {
  const sum = values.reduce((a, b) => a + b, 0);
  if (sum <= 0 || total <= 0) return values.map(() => 0);
  const raw = values.map((v) => (v / sum) * total);
  const floors = raw.map(Math.floor);
  let left = Math.round(total - floors.reduce((a, b) => a + b, 0));
  const order = raw.map((v, i) => [v - Math.floor(v), i] as const).sort((a, b) => b[0] - a[0]);
  for (const [, i] of order) { if (left <= 0) break; floors[i] = (floors[i] ?? 0) + 1; left--; }
  return floors;
}

/** Spread `cost` over `weights` so the shares add up to `cost` exactly (the last share takes the float remainder). */
function spread(weights: readonly number[], cost: number): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (weights.length === 0) return [];
  if (sum <= 0 || cost <= 0) return weights.map(() => 0);
  const shares = weights.map((w) => (w / sum) * cost);
  const last = shares.length - 1;
  shares[last] = cost - shares.slice(0, last).reduce((a, b) => a + b, 0);
  return shares;
}

/** A price per million tokens that can be used: a finite number, zero or more. A router's `-1` or a variable price is none. */
function usablePrice(price: number | undefined): number | undefined {
  return typeof price === 'number' && Number.isFinite(price) && price >= 0 ? price : undefined;
}

/** A model's prices with every unusable one dropped (`usablePrice`). */
export function usablePrices(prices: TextPrices | undefined): TextPrices {
  return {
    input: usablePrice(prices?.input), output: usablePrice(prices?.output), cached: usablePrice(prices?.cached), cacheWrite: usablePrice(prices?.cacheWrite),
  };
}

/**
 * Split one model call's actual cost over its parts. With reported usage, each side's estimates are scaled to its
 * actual tokens; cached input is taken from the start of the prompt (system, definitions, then the conversation in
 * order) at the cached price, the rest at the input price, output at the output price, and the shares are fitted to
 * the call's real cost so they add up to it exactly (a free model's $0 too). Without usage, a call that still cost
 * something is spread over its estimates; one that reported nothing is the estimates at the model's prices, or, with
 * no usable price, unknown (`unpriced`, every share 0). Prices are never read as anything but dollars a million
 * tokens, and one that can't be used (negative, not a number) counts as none; a share never exceeds the call's cost
 * when it is known.
 */
export function splitCallCost(input: { parts: readonly CostPart[]; usage?: LlmUsage | undefined; cost: number; prices?: TextPrices | undefined }): CallSplit {
  const { parts, usage } = input;
  const cost = Number.isFinite(input.cost) && input.cost > 0 ? input.cost : 0;
  const perToken = (price: number | undefined): number => (price ?? 0) / 1_000_000;
  const prices = usablePrices(input.prices);
  const priced = prices.input !== undefined && prices.output !== undefined;
  const reported = usage !== undefined && promptTokenCount(usage) + usage.output + (usage.reasoning ?? 0) > 0;
  const inputs = parts.map((part, i) => [part, i] as const).filter(([part]) => part.side === 'input');
  const outputs = parts.map((part, i) => [part, i] as const).filter(([part]) => part.side === 'output');
  const inEstimate = inputs.reduce((sum, [part]) => sum + part.estimate, 0);
  const outEstimate = outputs.reduce((sum, [part]) => sum + part.estimate, 0);
  const actualIn = reported ? promptTokenCount(usage) : inEstimate;
  const actualOut = reported ? usage.output + (usage.reasoning ?? 0) : outEstimate;
  const inTokens = apportion(inputs.map(([part]) => part.estimate), actualIn);
  const outTokens = apportion(outputs.map(([part]) => part.estimate), actualOut);
  // the cached prefix: the first `cached` prompt tokens, in prompt order (input parts are listed in that order)
  let cachedLeft = reported ? usage.cached ?? 0 : 0;
  const rows = parts.map((part) => ({ part, input: 0, cached: 0, output: 0, weight: 0 }));
  inputs.forEach(([, index], k) => {
    const row = rows[index];
    if (row === undefined) return;
    const tokens = inTokens[k] ?? 0;
    const cached = Math.min(tokens, cachedLeft);
    cachedLeft -= cached;
    row.input = tokens - cached;
    row.cached = cached;
    row.weight = row.input * perToken(prices.input) + cached * perToken(prices.cached ?? prices.input);
  });
  outputs.forEach(([, index], k) => {
    const row = rows[index];
    if (row === undefined) return;
    row.output = outTokens[k] ?? 0;
    row.weight = row.output * perToken(prices.output);
  });
  // what the shares add up to: the call's billed cost when it reported usage or a cost (a free model's $0 too), else
  // the estimate at its prices; with no usable price and nothing billed it is unknown, and stays 0
  const atPrices = rows.reduce((sum, row) => sum + row.weight, 0);
  const unpriced = !reported && cost === 0 && !priced;
  const total = reported || cost > 0 ? cost : priced ? atPrices : 0;
  // weights only spread that total: with no prices, by tokens, output at four times input (the usual ratio). They are
  // never dollars themselves.
  if (rows.every((row) => row.weight === 0)) for (const row of rows) row.weight = row.input + row.cached * 0.1 + row.output * 4;
  // a share is never more than the call cost, nor below 0 (the spread's float remainder)
  const shares = spread(rows.map((row) => row.weight), total).map((share) => Math.min(total, Math.max(0, share)));
  const inScale = inEstimate > 0 ? actualIn / inEstimate : 1;
  const outScale = outEstimate > 0 ? actualOut / outEstimate : 1;
  return {
    method: reported ? 'scaled' : unpriced ? 'unpriced' : 'estimated',
    parts: rows.map((row, i) => ({
      ...row.part, inputTokens: row.input, cachedTokens: row.cached, outputTokens: row.output, cost: shares[i] ?? 0,
      scale: reported ? (row.part.side === 'input' ? inScale : outScale) : 1,
    })),
  };
}

/** A fn whose cost has something to fix, and what usually fixes it. */
export const ToolCostFlag = z.enum(['big-result', 'big-definition', 'repeated']);
export type ToolCostFlag = z.infer<typeof ToolCostFlag>;

/** What usually fixes each flag. */
export const TOOL_COST_FIXES: Record<ToolCostFlag, string> = {
  'big-result': 'Its results are often large: trim the result, page it, or summarise it.',
  'big-definition': 'Its definition is big and is paid on every model call while loaded: shorten its description and args.',
  repeated: 'It is called again and again with the same args: keep the first result, or cache it.',
};

/** One fn's usage over a period: calls, tokens in and out, cost and its share of the whole, and flags. */
export const ToolUsageRow = z.object({
  fn: z.string(),
  calls: z.number().int().min(0),
  inputTokens: z.number().min(0),
  outputTokens: z.number().min(0),
  cachedTokens: z.number().min(0),
  /** What its definition cost while loaded, its args, and its results while carried. */
  definitionCost: Usd,
  argsCost: Usd,
  /** What its results cost so far, on every later call that carried them. */
  resultCost: Usd,
  /** How many model calls read one of its results (`resultCost / resultReads` is a result's cost per later call). */
  resultReads: z.number().int().min(0),
  cost: Usd,
  share: z.number().min(0).max(1),
  /** Whether any of its figures were estimated (no reported usage). */
  estimated: z.boolean(),
  /** Its definition's size in tokens, and its largest result's. */
  definitionTokens: z.number().min(0),
  largestResult: z.number().min(0),
  flags: z.array(ToolCostFlag),
});
export type ToolUsageRow = z.infer<typeof ToolUsageRow>;

/** One fn call whose result was among the largest, with its run. */
export const BigResult = z.object({ fn: z.string(), tokens: z.number().min(0), cost: Usd, run: RunId.optional(), agentRun: RunId, session: SessionId.optional(), at: Timestamp });
export type BigResult = z.infer<typeof BigResult>;

/** Tool usage over a period: a row per fn, the whole cost of every model call, and the largest single results. */
export const ToolUsageReport = z.object({
  since: Timestamp.optional(),
  /** Every model call's cost in the period (fns, reasoning, text, system prompt and the rest together). */
  total: Usd,
  /** What the parts that are no fn's cost: the system prompt, the conversation, reasoning and text. */
  other: z.object({ system: Usd, history: Usd, reasoning: Usd, text: Usd }),
  rows: z.array(ToolUsageRow),
  biggest: z.array(BigResult),
});
export type ToolUsageReport = z.infer<typeof ToolUsageReport>;

/** Asking for tool usage: a period, and only one system's fns, one model's calls or one person's. */
export const ToolUsageQuery = z.object({
  period: z.enum(['today', 'week', 'month', 'all']).default('month'),
  system: z.string().optional(),
  model: z.string().optional(),
  person: ActorId.optional(),
});
export type ToolUsageQuery = z.infer<typeof ToolUsageQuery>;

/** Results over this many tokens are large. */
export const BIG_RESULT_TOKENS = 4_000;
/** Definitions over this many tokens are big. */
export const BIG_DEFINITION_TOKENS = 800;
