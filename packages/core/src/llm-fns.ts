/**
 * Saved llm fns: a `hub/llm` fn a person (or `hub/make_llm`) makes and the hub
 * keeps, whose payload carries its own signature (`args`, `returns`) the way a `code/program` fn's does. What the hub
 * natives (`hub/llm_save`, `hub/llm_try`, `hub/llm_remove`), the web page and the authoring agent share:
 *
 * - `LlmFnSpec`: what saving one takes (name, description, usage, signature, prompt, fns, model, limits, examples, sharing).
 * - `promptTokens` / `promptProblems`: product's rule, kept exactly: every `{{args.x}}` the prompt reads must be a
 *   declared arg (refused), while a declared arg the prompt never reads only warns (its fns may use it).
 * - `llmFnNameProblem`: the names a saved llm fn may not take (`chat…`, the reserved prefixes).
 * - `LlmFnTry`: what a dry run shows (`hub/llm_try`): the prompt rendered with sample args, the fns it would get, the
 *   model it would use and the answer's shape. No model is called and no fn runs.
 * - `RunTranscript`: an agent run's conversation as a person reviews it (the prompt, each model turn, each fn call with
 *   its args, result and approval, and the answer).
 */
import { z } from 'zod';
import { GinTypeDef } from './gin.ts';
import { ModelChoice, LlmMessage } from './llm.ts';
import { FnExample } from './manifest.ts';
import { ShareRule } from './access.ts';
import { ApprovalId, Json, LlmInteractionId, QualifiedName, RunId, Usd } from './primitives.ts';
import { FN_LOCAL_NAME_PATTERN } from './model-names.ts';
import { RunStatus } from './run.ts';

/** The kind every agent is a fn of, saved ones included. */
export const LLM_FN_KIND = 'hub/llm';

/**
 * Prefixes a saved llm fn's name may not start with: `chat` (the injection pattern `agents.startingWith(hub.fns.chat)`
 * would give it the chat agent's injected context) and the hub's own fn families, so a later hub fn never collides.
 */
export const HUB_RESERVED_FN_PREFIXES = ['chat', 'llm_', 'make_', 'fns_', 'ctx_', 'run_', 'system_'] as const;

/** The most steps a saved llm fn may take; 8 when its author says nothing. */
export const LLM_FN_MAX_ITERATIONS = 32;
export const LLM_FN_DEFAULT_ITERATIONS = 8;

/** Why a saved llm fn may not have this local name, or undefined when it may. */
export function llmFnNameProblem(name: string): string | undefined {
  if (!FN_LOCAL_NAME_PATTERN.test(name) || name.includes('.')) return `"${name}" is not a fn name: use snake_case letters, digits and _ (like triage_ticket).`;
  const reserved = HUB_RESERVED_FN_PREFIXES.find((prefix) => name.startsWith(prefix));
  if (reserved !== undefined) return `"${name}" starts with "${reserved}", which the hub keeps for its own fns: pick another name.`;
  return undefined;
}

/** Per-call limits of a saved llm fn: the most one call may spend, and how long it may take. */
export const LlmFnLimits = z.object({
  /** USD; the run fails with `budget` once its model calls have spent this much. */
  maxSpend: Usd.positive().optional(),
  /** Milliseconds; the run fails with `timeout` past it. */
  timeout: z.number().int().min(1_000).optional(),
});
export type LlmFnLimits = z.infer<typeof LlmFnLimits>;

/** What saving an llm fn takes (`hub/llm_save`, the page's Save, `hub/make_llm`'s save). */
export const LlmFnSpec = z.object({
  /** Its local name (`triage_ticket`); the hub names it `hub/<name>`. */
  name: z.string().min(1),
  description: z.string().min(1),
  /** For its callers: when to use it and what it gives back (its `instructions` as a fn). */
  usage: z.string().optional(),
  /** Its args: an `obj` type, each prop one arg the prompt reads as `{{args.<name>}}`. */
  args: GinTypeDef,
  /** What it answers: `text` when absent, any type for a structured answer. */
  returns: GinTypeDef.optional(),
  /** The prompt (Handlebars): `{{args.x}}` reads an arg. */
  instructions: z.string().min(1),
  /** The fns it may call, by qualified name. */
  fns: z.array(QualifiedName).default([]),
  /** The model: absent is the chat role's model; a category or a pinned model otherwise. */
  model: ModelChoice.optional(),
  maxIterations: z.number().int().min(1).max(LLM_FN_MAX_ITERATIONS).optional(),
  limits: LlmFnLimits.optional(),
  /** How many copies of itself may sit above a run of it (0: it never calls itself). */
  selfCalls: z.number().int().min(0).max(4).optional(),
  examples: z.array(FnExample).optional(),
  /** Who else may use it: private to its person when absent on a new fn; saving again keeps its sharing when absent. */
  share: ShareRule.optional(),
  /** Save over the llm fn of this name, keeping the old version. */
  replace: z.boolean().optional(),
});
export type LlmFnSpec = z.infer<typeof LlmFnSpec>;
export type LlmFnSpecInput = z.input<typeof LlmFnSpec>;

/** What a save gives back. */
export const LlmFnSaved = z.object({ fn: QualifiedName, version: z.number().int().min(1), created: z.boolean(), warnings: z.array(z.string()).default([]) });
export type LlmFnSaved = z.infer<typeof LlmFnSaved>;

/** One fn a dry run would offer, and whether it can be used now. */
export const LlmFnTryFn = z.object({ fn: z.string(), signature: z.string().optional(), available: z.boolean(), blocked: z.string().optional() });
export type LlmFnTryFn = z.infer<typeof LlmFnTryFn>;

/** What `hub/llm_try` shows: nothing is sent to a model and no fn runs. */
export const LlmFnTry = z.object({
  /** The prompt rendered with `args`. */
  prompt: z.string(),
  /** The args it was rendered with: the ones given, or sample values read off the args type. */
  args: Json,
  fns: z.array(LlmFnTryFn),
  /** The model it would use now, or why none can be used. */
  model: z.string(),
  /** The answer's type as a model is asked for it (`text`, or the result's type). */
  returns: GinTypeDef,
  /** What would stop a save (it would be refused with these). */
  problems: z.array(z.string()),
  /** What a save allows but you may want to fix (an arg the prompt never reads). */
  warnings: z.array(z.string()),
});
export type LlmFnTry = z.infer<typeof LlmFnTry>;

/** One `{{…}}` placeholder a prompt reads: its whole text and the path it reads (`args.ticket.title`). */
export interface PromptToken {
  readonly text: string;
  readonly path: string;
}

/** Handlebars words that are not data: helpers, `else`, `this` and the hub's own inputs. */
const NOT_DATA = new Set(['if', 'unless', 'each', 'with', 'else', 'this', 'lookup', 'log', 'maxIterations', 'injectedContext', 'context']);

/** Every data path the prompt's placeholders read (`{{args.x}}`, `{{#if args.y}}`, `{{{args.z}}}`), in order. */
export function promptTokens(instructions: string): PromptToken[] {
  const out: PromptToken[] = [];
  for (const match of instructions.matchAll(/\{\{\{?([^{}]*)\}?\}\}/g)) {
    const raw = (match[1] ?? '').trim();
    // a comment ({{! …}}, {{!-- … --}}) reads nothing
    if (raw.startsWith('!')) continue;
    const body = raw.replace(/^[#/^&>]\s*/, '');
    for (const word of body.split(/\s+/)) {
      const path = word.replace(/^\(+|\)+$/g, '');
      if (path === '' || path.startsWith('@') || path.startsWith('"') || path.startsWith('\'') || /^-?\d/.test(path) || path.includes('=')) continue;
      const root = path.split('.')[0] ?? '';
      if (NOT_DATA.has(root) || path.startsWith('../') || path.startsWith('this.')) continue;
      out.push({ text: match[0], path });
    }
  }
  return out;
}

/** The arg names an args type declares (an `obj`'s props); empty for anything else. */
export function declaredArgs(args: GinTypeDef): string[] {
  const props: unknown = 'props' in args ? args.props : undefined;
  return args.name === 'obj' && typeof props === 'object' && props !== null ? Object.keys(props) : [];
}

/**
 * A prompt checked against its args, product's rule: a placeholder that reads anything but a declared arg is a
 * problem (it would render empty); a declared arg the prompt never reads is only a warning, since its fns may use it.
 */
export function promptProblems(instructions: string, args: GinTypeDef): { problems: string[]; warnings: string[] } {
  const declared = new Set(declaredArgs(args));
  const problems: string[] = [];
  const read = new Set<string>();
  for (const token of promptTokens(instructions)) {
    const [root, name] = token.path.split('.');
    if (root !== 'args') {
      problems.push(declared.has(root ?? '') ? `${token.text} reads "${token.path}": write {{args.${token.path}}} to read the arg.` : `${token.text} reads "${token.path}", which is not an arg: read args as {{args.<name>}}.`);
      continue;
    }
    if (name === undefined) { read.add('*'); continue; }
    if (!declared.has(name)) {
      problems.push(`${token.text} reads args.${name}, which is not declared: add an arg "${name}" or fix the placeholder${declared.size === 0 ? '' : ` (the args are ${[...declared].join(', ')})`}.`);
      continue;
    }
    read.add(name);
  }
  const warnings = read.has('*') ? [] : [...declared].filter((name) => !read.has(name)).map((name) => `The prompt never reads the arg "${name}" ({{args.${name}}}); its fns may still use it.`);
  return { problems: [...new Set(problems)], warnings };
}

/** One fn call an agent run made, as its transcript shows it. */
export const TranscriptCall = z.object({
  toolCallId: z.string(),
  fn: z.string(),
  run: RunId.optional(),
  status: RunStatus.optional(),
  args: Json.optional(),
  result: Json.optional(),
  error: z.string().optional(),
  /** The approval it waited on (or waits on), when it asked someone. */
  approval: z.object({ id: ApprovalId, status: z.string(), approver: z.string() }).optional(),
  cost: Usd.optional(),
});
export type TranscriptCall = z.infer<typeof TranscriptCall>;

/**
 * An agent run's conversation as a person reviews it: the prompt it was given, every message (model turns, fn
 * replies), each fn call with its run, and the answer. A session's chat agent has its session for this; this is for
 * the rest (a saved llm fn, a system's agent).
 */
export const RunTranscript = z.object({
  run: RunId,
  fn: QualifiedName,
  status: RunStatus,
  args: Json,
  /** The system prompt its first model call carried (the prompt rendered with its args). */
  prompt: z.string().optional(),
  messages: z.array(LlmMessage),
  calls: z.array(TranscriptCall),
  /** Its model calls, in order, for their details. */
  llmCalls: z.array(z.object({ id: LlmInteractionId, iteration: z.number().int(), model: z.string(), routedTo: z.string().optional(), cost: Usd })),
  answer: Json.optional(),
  error: z.string().optional(),
  cost: Usd,
});
export type RunTranscript = z.infer<typeof RunTranscript>;

/** What a dry run takes: a spec (its name and description may wait) and, optionally, args to render the prompt with. */
export const LlmFnTryArgs = LlmFnSpec.partial({ name: true, description: true }).extend({
  /** Args to render the prompt with; sample values read off the args type when absent. */
  sample: Json.optional(),
});
export type LlmFnTryArgs = z.infer<typeof LlmFnTryArgs>;

/** What `hub/make_llm` is asked. */
export const MakeLlmArgs = z.object({
  /** What the fn should do, in plain words: its inputs, what it gives back, any fns it should use, and one example. */
  request: z.string().min(1),
  /** A saved llm fn to change (`hub/triage_ticket`); a new version of it is saved. */
  fn: QualifiedName.optional(),
});
export type MakeLlmArgs = z.infer<typeof MakeLlmArgs>;
