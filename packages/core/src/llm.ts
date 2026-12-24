/**
 * LLM traffic on the wire: a system's LLM request forwarded to the hub (the hub is an aeye provider for systems),
 * and what streams back. These are JSON projections of aeye's `Request` / `Chunk` / `Usage`. Tool and output schemas
 * travel as their lenient JSON schema (the code shape, `@aeye/schema`'s `LENIENT`); the hub rebuilds them as `a`
 * schemas, plans them for the model it picks and decodes the model's answers back to the code shape. (zod stays here:
 * this is the link's own wire validation.)
 */
import { z } from 'zod';
import { Json, LlmInteractionId, RunId, Usd } from './primitives.ts';
import { ContentRef } from './resources.ts';

/** Which model to use: a model id, a named category, or automatic selection by weights. */
export const ModelChoice = z.union([
  z.object({ model: z.string().min(1) }),
  z.object({ category: z.string().min(1) }),
  z.object({ auto: z.object({ cost: z.number().min(0).optional(), speed: z.number().min(0).optional(), accuracy: z.number().min(0).optional() }) }),
]);
export type ModelChoice = z.infer<typeof ModelChoice>;

/**
 * Whether a model a provider serves is the one a model name means: its own id (`deepseek-r1:7b`), or its id under its
 * provider (`ollama/deepseek-r1:7b`, how the hub names a model pinned to a provider).
 */
export function namesModel(name: string, model: { readonly id: string; readonly provider: string }): boolean {
  return model.id === name || `${model.provider}/${model.id}` === name;
}

/**
 * A tool call the model asked for. `arguments` is JSON text: as the model writes it while it streams; once complete
 * (`LlmChunk.toolCall` from the hub) decoded to the code shape under the tool's own name, or as written with `invalid`
 * saying (to the model) why it doesn't fit.
 */
export const LlmToolCall = z.object({ id: z.string(), name: z.string(), arguments: z.string(), invalid: z.string().optional() });
export type LlmToolCall = z.infer<typeof LlmToolCall>;

/**
 * One part of a multi-part message. `content` is text, a URL or a data URL. `ref`: bytes too large to ride in a link
 * message, uploaded as content first (`content` is empty then); the hub reads them before the call.
 */
export const LlmContentPart = z.object({
  type: z.enum(['text', 'image', 'file', 'audio', 'video']),
  content: z.string(),
  ref: ContentRef.optional(),
  format: z.string().optional(),
  name: z.string().optional(),
});
export type LlmContentPart = z.infer<typeof LlmContentPart>;

/** A conversation message, as aeye's `Message` minus provider caches. */
export const LlmMessage = z.object({
  role: z.enum(['system', 'user', 'assistant', 'tool']),
  content: z.union([z.string(), z.array(LlmContentPart)]),
  name: z.string().optional(),
  toolCallId: z.string().optional(),
  toolCalls: z.array(LlmToolCall).optional(),
  refusal: z.string().optional(),
  tokens: z.number().int().optional(),
});
export type LlmMessage = z.infer<typeof LlmMessage>;

/**
 * Token use of one call, as aeye's `Usage` text section (the parts harness meters). Each token is counted once: the
 * prompt is `input + cached + cacheWrite` (`promptTokenCount`), so `input` alone is only what was neither read from nor
 * written to the prompt cache, and a prompt that is nearly all cache has a tiny `input`.
 */
export const LlmUsage = z.object({
  input: z.number().int().min(0),
  output: z.number().int().min(0),
  /** Prompt tokens read from the prompt cache. */
  cached: z.number().int().min(0).optional(),
  /** Prompt tokens written to the prompt cache (billed apart where the provider bills writes). */
  cacheWrite: z.number().int().min(0).optional(),
  reasoning: z.number().int().min(0).optional(),
});
export type LlmUsage = z.infer<typeof LlmUsage>;

/** The whole prompt a call sent: input plus what it read from and wrote to the prompt cache. */
export function promptTokenCount(usage: Pick<LlmUsage, 'input' | 'cached' | 'cacheWrite'>): number {
  return usage.input + (usage.cached ?? 0) + (usage.cacheWrite ?? 0);
}

/** Why a response stopped. */
export const FinishReason = z.enum(['stop', 'length', 'tool_calls', 'content_filter', 'refusal']);
export type FinishReason = z.infer<typeof FinishReason>;

/** One streamed piece of a response. */
export const LlmChunk = z.object({
  content: z.string().optional(),
  reasoning: z.string().optional(),
  /** A tool call whose name is known (arguments may still stream). */
  toolCallNamed: LlmToolCall.optional(),
  /** A tool call's arguments so far, whole (what aeye's chunk holds; a stream sends `toolCallMore` instead). */
  toolCallArguments: LlmToolCall.optional(),
  /**
   * More of a tool call's arguments: `arguments` is only the text that came since its last chunk, for the reader to
   * add on (`ChunkReader`). Sending the whole so far on every chunk made a long call quadratic on the link: a model
   * looping on a 130 KB argument sent gigabytes and ran the hub out of memory.
   */
  toolCallMore: LlmToolCall.optional(),
  /** A tool call that is complete. */
  toolCall: LlmToolCall.optional(),
  finishReason: FinishReason.optional(),
  refusal: z.string().optional(),
  usage: LlmUsage.optional(),
});
export type LlmChunk = z.infer<typeof LlmChunk>;

/**
 * A strict-mode policy, as aeye's: `true` requires strict schemas, `false` forces lenient ones, and a positive number
 * prefers strict with that priority when a model has fewer strict slots than are asked for.
 */
export const LlmStrict = z.union([z.boolean(), z.number().positive()]);
export type LlmStrict = z.infer<typeof LlmStrict>;

const ErrorDetail = z.enum(['summary', 'list', 'markers', 'full']);

/** How a bad answer is told to the model (`@aeye/schema`'s `ErrorFormatInput`): a detail level, or the whole format. */
export const LlmErrorFormat = z.union([
  ErrorDetail,
  z.object({
    detail: ErrorDetail.optional(),
    maxErrors: z.number().int().min(0).optional(),
    maxChars: z.number().int().min(0).optional(),
    suggestions: z.boolean().optional(),
    expected: z.boolean().optional(),
    context: z.number().int().min(0).optional(),
    depth: z.number().int().min(0).optional(),
    header: z.boolean().optional(),
  }),
]);
export type LlmErrorFormat = z.infer<typeof LlmErrorFormat>;

/** A tool offered to the model, with its input as (lenient) JSON schema. */
export const LlmToolSpec = z.object({
  name: z.string(), description: z.string().optional(), parameters: Json, strict: LlmStrict.optional(), errorFormat: LlmErrorFormat.optional(),
});
export type LlmToolSpec = z.infer<typeof LlmToolSpec>;

/**
 * What the model should produce: text, any JSON, or JSON matching a (lenient JSON) schema, sent as structured output
 * or as prompt text (`schemaDelivery`, aeye's `SchemaDelivery`).
 */
export const LlmResponseFormat = z.union([z.literal('text'), z.literal('json'), z.object({
  schema: Json,
  strict: LlmStrict,
  errorFormat: LlmErrorFormat.optional(),
  schemaDelivery: z.enum(['auto', 'structured', 'json', 'prompt']).optional(),
})]);
export type LlmResponseFormat = z.infer<typeof LlmResponseFormat>;

/** An LLM request as it crosses the wire. */
export const LlmRequest = z.object({
  messages: z.array(LlmMessage),
  temperature: z.number().optional(),
  maxTokens: z.number().int().optional(),
  stop: z.array(z.string()).optional(),
  tools: z.array(LlmToolSpec).optional(),
  toolChoice: z.union([z.enum(['auto', 'none', 'required']), z.object({ tool: z.string() })]).optional(),
  responseFormat: LlmResponseFormat.optional(),
  /** How bad answers are told to the model, for every schema of the request (a tool's or the output's own wins). */
  errorFormat: LlmErrorFormat.optional(),
});
export type LlmRequest = z.infer<typeof LlmRequest>;

/** An LLM request forwarded from a system (behind `ctx.llm` and the aeye provider systems use). */
export const LlmForward = z.object({
  run: RunId.optional(),
  request: LlmRequest,
  model: ModelChoice.optional(),
  stream: z.boolean(),
});
export type LlmForward = z.infer<typeof LlmForward>;

/**
 * What streams back: chunks, then the cost. The hub decodes what the model wrote through the plan it sent the request
 * with: a finished tool call comes in the code shape under the tool's own name (or with `invalid`), a structured answer
 * as one content chunk of its code shape, so the system decodes both with its own (lenient) schemas.
 */
export const LlmForwardChunk = z.discriminatedUnion('type', [
  z.object({ type: z.literal('chunk'), chunk: LlmChunk }),
  z.object({ type: z.literal('done'), usage: LlmUsage, cost: Usd, interaction: LlmInteractionId, model: z.string() }),
  z.object({ type: z.literal('error'), message: z.string(), kind: z.enum(['model', 'tool', 'limit', 'provider']) }),
]);
export type LlmForwardChunk = z.infer<typeof LlmForwardChunk>;
