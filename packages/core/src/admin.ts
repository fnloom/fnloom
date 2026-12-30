/**
 * The shapes the admin pages read beyond the records themselves: a system's output lines, the models providers
 * offer, budgets with what they have spent, declared settings, the filters of the runs, LLM call and resource
 * browsers, and a reference to a rule an admin removes. The endpoints that return them are in `web.ts`'s admin group.
 */
import { z } from 'zod';
import { SettingDecl } from './manifest.ts';
import { BudgetId, InstanceName, ModelCategoryId, PolicyId, PriorityRuleId, ProviderId, QualifiedName, SystemName, Timestamp, Usd } from './primitives.ts';
import { ModelRole, TranscriptionStreaming } from './model-calls.ts';
import { IndexBuild } from './embedders.ts';
import { EmbedPrefixes } from './system-providers.ts';
import { LlmInteraction } from './records/runs.ts';
import { BudgetRule, ProviderKind } from './records/spend.ts';

/** How much a line of output matters, least first. */
export const OUTPUT_LEVELS = ['debug', 'info', 'warn', 'error'] as const;

/**
 * One line of a system's output: what it logged (`stdout` for info and below, `stderr` for warnings and errors), what
 * an installed system's process printed itself, or a note the hub wrote about it (connected, disconnected, exited).
 */
export const OutputLine = z.object({
  at: Timestamp, stream: z.enum(['stdout', 'stderr', 'hub']), text: z.string(),
  /** Its log level. What a process printed is `info`, or `warn` on its error stream; the hub's notes are `info`. */
  level: z.enum(OUTPUT_LEVELS).optional(),
  /** The instance it came from. */
  instance: InstanceName.optional(),
  /** The run it was logged in. */
  run: z.string().optional(),
});
export type OutputLine = z.infer<typeof OutputLine>;

/** The most lines one read of a system's output gives. */
export const OUTPUT_READ_MAX = 2_000;

/** What to read of a system's output (`systemLogs`): its newest lines that fit everything given. */
export const SystemLogsQuery = z.object({
  system: SystemName,
  limit: z.number().int().min(1).max(OUTPUT_READ_MAX).optional().describe('The most lines (default 500), the newest that fit.'),
  since: Timestamp.optional().describe('Only lines from this time on.'),
  until: Timestamp.optional().describe('Only lines before this time: the `at` of the oldest line read gives the ones before it.'),
  level: z.enum(OUTPUT_LEVELS).optional().describe('This level and the ones above it: warn gives warnings and errors.'),
  instance: InstanceName.optional().describe('Only this instance\'s lines.'),
  run: z.string().min(1).max(200).optional().describe('Only lines logged in this run.'),
  text: z.string().min(1).max(500).optional().describe('Only lines with these words in them, as written, in either case.'),
});
export type SystemLogsQuery = z.infer<typeof SystemLogsQuery>;

/** Whether a line fits a read's filters (all but its limit). */
export function outputFits(line: OutputLine, query: Omit<SystemLogsQuery, 'system' | 'limit'>): boolean {
  return (query.since === undefined || line.at >= query.since)
    && (query.until === undefined || line.at < query.until)
    && (query.level === undefined || OUTPUT_LEVELS.indexOf(line.level ?? (line.stream === 'stderr' ? 'warn' : 'info')) >= OUTPUT_LEVELS.indexOf(query.level))
    && (query.instance === undefined || line.instance === query.instance)
    && (query.run === undefined || line.run === query.run)
    && (query.text === undefined || line.text.toLowerCase().includes(query.text.toLowerCase()));
}

/**
 * How far the index's embedding has got (`indexStatus`): whether text is searched by meaning now (the document and
 * query embedders are both set up), how many text items there are and how many still wait for a vector, whether a
 * catch-up is embedding now or waiting to try again after a failure, and the last failure.
 */
export const IndexStatus = z.object({
  meaning: z.boolean(),
  items: z.number().int().min(0),
  pending: z.number().int().min(0),
  embedding: z.boolean(),
  retrying: z.boolean(),
  lastError: z.object({ at: Timestamp, message: z.string() }).optional(),
  /** A new space being built after the embedder changed (search reads the served one until it is done). */
  building: IndexBuild.optional(),
});
export type IndexStatus = z.infer<typeof IndexStatus>;

/** Who serves a model: a configured provider's kind (`openai`), or a provider a system brings (`<system>/<name>`). */
export const ModelProvider = z.union([ProviderKind, QualifiedName]);
export type ModelProvider = z.infer<typeof ModelProvider>;

/** A model a provider offers, as aeye's model list describes it. `provider` is who serves it. Prices are per million tokens. */
export const ModelInfo = z.object({
  id: z.string(),
  provider: ModelProvider,
  name: z.string(),
  contextWindow: z.number().int().min(0).optional(),
  /** Per million tokens; `cached`: the price of prompt tokens read from its prompt cache, when it has one. */
  pricing: z.object({ input: Usd, output: Usd, cached: Usd.optional() }).optional(),
  /** What it can do: `chat`, `tools`, `vision`, `reasoning`, `embedding`, … */
  capabilities: z.array(z.string()),
  /** A decision model's most questions per call (aeye's `ModelInfo.maxQuestions`): callers split their questions by it. */
  maxQuestions: z.number().int().min(1).optional(),
  /** A decision model's most bytes of input and questions per call (aeye's `ModelInfo.maxRequestBytes`): callers split by it too. */
  maxRequestBytes: z.number().int().min(1).optional(),
  /**
   * An embedding model's vectors and task prefixes, as aeye's model data gives them (`ModelInfo.embedding`): the index
   * can embed with it when its `dimensions` are known, and asks it by task (aeye applies the prefixes or task type).
   */
  embedding: z.object({ dimensions: z.number().int().min(1).optional(), prefixes: EmbedPrefixes.optional() }).optional(),
  /**
   * How an image edit's mask reaches it (an image model; aeye's `ModelInfo.imageMask`): `real` (the mask itself),
   * `described` (in words, the mask as a picture after the one to edit) or `dropped`; absent when aeye doesn't say,
   * which reads as `dropped` (`ImageMaskUse`).
   */
  imageMask: z.enum(['real', 'described', 'dropped']).optional(),
  /**
   * Zero data retention (`zdr.ts`): whether the hub can call it with nothing kept at its provider, from aeye's model
   * data and the provider's record (`zdrAccount`); `zdrReason` says why not.
   */
  zdr: z.boolean().optional(),
  zdrReason: z.string().optional(),
  /** A transcription model's streaming (aeye's `transcriptionStreaming`): `live`, `text` or `none`; absent for other models. */
  transcription: TranscriptionStreaming.optional(),
  /** Why it can't be picked now: zero data retention is required and it can't keep it. Pickers show it, disabled. */
  blocked: z.string().optional(),
  /**
   * It runs only in provider batches (aeye's `ModelInfo.batchOnly`, e.g. OpenRouter's `:batch` variants), never in a
   * live call. The hub's model lists leave such a model out and pickers never offer one; `batchOf` names the model it batches.
   */
  batchOnly: z.boolean().optional(),
  batchOf: z.string().optional(),
  /**
   * Its provider no longer lists it, or says it is deprecated (aeye's model data, `metadata.lifecycle`): it works while
   * the provider still serves it, but may stop. `deprecatedSince` is the day it was first missing, when known. Pickers,
   * the models list and the hub fns that list models leave it out unless asked ("Show deprecated", `includeDeprecated`;
   * `withoutDeprecated`), but a role or chat that uses one still shows it, marked, so it can be changed (`models-sync.ts`).
   */
  deprecated: z.boolean().optional(),
  deprecatedSince: z.string().optional(),
});
export type ModelInfo = z.infer<typeof ModelInfo>;

/** Whether a model can serve a live call: not one that runs only in provider batches (`ModelInfo.batchOnly`). */
export function isLiveModel(model: { readonly batchOnly?: boolean | undefined }): boolean {
  return model.batchOnly !== true;
}

/**
 * A model as a system's aeye sees it through the hub (`models` on the hub link, `ctx.ai()` / `hubAi()`):
 * what `ModelInfo` says plus what aeye's selection needs, and the hub roles it fills. `capabilities` are aeye's
 * capability names. Only the models the system may use are listed; the hub still checks access and budgets per call.
 */
export const HubModelInfo = ModelInfo.extend({
  tier: z.enum(['flagship', 'efficient', 'legacy', 'experimental']),
  maxOutputTokens: z.number().int().min(1).optional(),
  roles: z.array(ModelRole),
});
export type HubModelInfo = z.infer<typeof HubModelInfo>;

/** A budget with what has been spent in its current period. */
export const BudgetView = BudgetRule.extend({ spent: Usd });
export type BudgetView = z.infer<typeof BudgetView>;

/** What one kind of the hub's own work (`search`, `suggestions`, `index`, `dictation`, …) spent: its cost and calls. */
export const HubWorkPurpose = z.object({ purpose: z.string(), cost: Usd, calls: z.number().int().min(0) });
export type HubWorkPurpose = z.infer<typeof HubWorkPurpose>;

/**
 * The hub's own work's spend (the ledger lines no run made), by purpose, most first: over the last day and the last 30
 * days. Shown on Admin › Budgets whether or not a budget is set.
 */
export const HubWorkSpend = z.object({ day: z.array(HubWorkPurpose), month: z.array(HubWorkPurpose) });
export type HubWorkSpend = z.infer<typeof HubWorkSpend>;

/** An actor setting a system declared. */
export const SettingView = z.object({ setting: QualifiedName, system: SystemName, decl: SettingDecl });
export type SettingView = z.infer<typeof SettingView>;


/** An LLM call in a list: everything but the request and response, which `llmCall` fetches. */
export const LlmSummary = LlmInteraction.omit({ request: true, response: true });
export type LlmSummary = z.infer<typeof LlmSummary>;



/** A rule an admin can remove, by what it is. */
export const RuleRef = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('budget'), id: BudgetId }),
  z.object({ kind: z.literal('priority'), id: PriorityRuleId }),
  z.object({ kind: z.literal('policy'), id: PolicyId }),
  z.object({ kind: z.literal('category'), id: ModelCategoryId }),
  z.object({ kind: z.literal('provider'), id: ProviderId }),
]);
export type RuleRef = z.infer<typeof RuleRef>;
