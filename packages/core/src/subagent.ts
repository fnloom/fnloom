/**
 * Subagents (`hub/subagent`): a run hands a piece of work to a fresh chat agent of its own, a child run of the caller
 * that works like the chat itself (context picks, fn suggestions, dynamic fn loading, memory recall, injected context)
 * in a hidden chat of its own, for the same person, under the caller's permissions and approvals, and within limits
 * carved out of the caller's budget. Its answer comes back as the fn's result.
 *
 * What a subagent may use is the caller's, never more: the person's access and the chat's systems and fn mode, every
 * fn list a caller above it was held to (`SubagentScope.fns`, one list per level, each must match), and its own `fns`
 * when given. The hub's finding and loading fns (`SUBAGENT_ALWAYS_FNS`) are always there, so it can look for the
 * fns it may use; `hub/subagent` itself only while it may still hand work on (`depthLeft`).
 */
import { z } from 'zod';
import type { ModelChoice } from './llm.ts';
import { FnNameValue } from './model-names.ts';
import { LimitFrom, LimitHit, LoweredLimit } from './limits.ts';
import { Duration, QualifiedName, RunId, SessionId, Timestamp, TurnId, Usd } from './primitives.ts';
import { ModelUse } from './model-visibility.ts';

/** The fn that starts a subagent. */
export const SUBAGENT_FN = QualifiedName.parse('hub/subagent');

/** The key a subagent's own agent run has under the `hub/subagent` run (so a restart picks the same one up). */
export const SUBAGENT_KEY = 'subagent';

/** The error code of a subagent call refused for its nesting (the hub's or its caller's depth limit). */
export const SUBAGENT_DEPTH = 'subagent-depth';

/**
 * The hub's own fns a subagent restricted to some fns still has: finding fns and context, loading and dropping them,
 * inspecting one, and searching its own chat. They read and load, and change nothing.
 */
export const SUBAGENT_ALWAYS_FNS: readonly QualifiedName[] = [
  'hub/fns_search', 'hub/fns_load', 'hub/fns_drop', 'hub/fns_get', 'hub/ctx_search', 'hub/ctx_load', 'hub/ctx_drop', 'hub/inspect', 'hub/load', 'hub/unload',
  'hub/chat_search', 'hub/chat_read',
].map((name) => QualifiedName.parse(name));

/** The most fn names or patterns one call may give. */
export const SUBAGENT_FNS_MAX = 50;

/** The longest command a subagent takes. */
export const SUBAGENT_COMMAND_MAX = 20_000;

/**
 * How far a subagent may go: its spend, tokens, model calls, steps and time, how deep it may hand work on, its model.
 * Its time and spend are its own (not what the caller's turn has left), held to any ceiling an admin set
 * (`LimitSettings.subagent`; none out of the box); a limit asked over one is lowered to it, and the result says so (`notes`).
 */
export const SubagentLimits = z.object({
  maxSpend: Usd.positive().optional().describe('The most it may spend on model calls, in US dollars (0.05 is five cents). Its own budget, not taken from your turn; left out, the hub\'s default for subagents. Size it to the job.'),
  maxTokens: z.number().int().min(1).optional().describe('Leave it out unless the person asked for a token cap (its spend already bounds it). The most tokens its model calls may use in all, prompt and answer together; every step sends its whole chat again, its instructions and fns alone about 10,000 tokens, so even a short lookup needs 50,000 or more. However low, it always gets its first model call.'),
  maxCalls: z.number().int().min(1).optional().describe('The most model calls it may make in all (one per step, and more when a call is retried). Leave it out unless the person asked for a call cap.'),
  maxSteps: z.number().int().min(1).optional().describe('The most steps it may take (a step is one round of fn calls; retries of a model call are not steps). Left out: no step limit, only its time and spend. Research and coding jobs routinely take hundreds of steps.'),
  timeout: z.number().int().min(1_000).optional().describe('How long it may work, in milliseconds (60000 is a minute, 3600000 an hour). Its own time, not what your turn has left; left out, the hub\'s default for subagents.'),
  depth: z.number().int().min(0).max(4).optional().describe('How many levels of subagents it may start in turn: 0 (the default) means it can\'t hand work on; 1 lets it start subagents that can\'t. The hub caps the whole chain.'),
  model: z.string().trim().min(1).optional().describe('The model it answers with: a model id the hub offers, or the name of one of the hub\'s model categories. Left out, the chat\'s own model.'),
});
export type SubagentLimits = z.infer<typeof SubagentLimits>;

/** What `hub/subagent` takes. */
export const SubagentArgs = z.object({
  command: z.string().trim().min(1).max(SUBAGENT_COMMAND_MAX).describe('The work to hand over, written as a message to a capable colleague who knows nothing of this chat: the goal, every fact, name, path or value it needs, what to leave alone, and what to give back (its answer is all you get).'),
  limits: SubagentLimits.optional(),
  /**
   * Carry on a subagent that stopped (a limit, an error, or the person stopped it) instead of starting a new one: its
   * chat id (`session` from its result). It keeps everything it found; `command` is the follow-up instruction, and
   * `limits` give it fresh time, spend and steps from now.
   */
  resume: SessionId.optional().describe('A stopped subagent to carry on (the `session` its result gave): it keeps its chat and what it found, reads `command` as your follow-up, and gets fresh limits. Left out: a new subagent.'),
  fns: z.array(z.string().trim().min(1)).min(1).max(SUBAGENT_FNS_MAX).optional().describe('Only these fns, by name (`fs__read`) or pattern (`fs__*` for a system\'s, `database__main__*`, `*` for any): it can use nothing else, besides finding and loading fns. The ones you name (the first 12) are in its tools from the start. Left out, it may use what you may. It never gets a fn you can\'t use.'),
});
export type SubagentArgs = z.infer<typeof SubagentArgs>;

/** How a subagent ended: it answered, it stopped at a limit or a failure (its answer is what it had), or it was cancelled. */
export const SubagentStatus = z.enum(['done', 'stopped', 'cancelled']);
export type SubagentStatus = z.infer<typeof SubagentStatus>;

/** One fn a subagent called, how often, and how many of those calls failed or were refused. */
export const SubagentCall = z.object({
  fn: FnNameValue,
  count: z.number().int().min(1),
  failed: z.number().int().min(0),
  /** How many had not ended when it answered: they wait for the person's approval, or run on in the background. */
  open: z.number().int().min(1).optional(),
});
export type SubagentCall = z.infer<typeof SubagentCall>;

/** The limits a subagent ran under, as the hub worked them out from what was asked and what its caller had left. */
export const SubagentResolvedLimits = z.object({
  maxSpend: Usd,
  timeout: Duration,
  maxTokens: z.number().int().optional(),
  maxCalls: z.number().int().optional(),
  /** Absent: no step limit. */
  maxSteps: z.number().int().optional(),
  /** Limits asked over the admin's ceilings, each lowered to its ceiling. */
  lowered: z.array(LoweredLimit).optional(),
  /** Where each limit comes from: asked for, the hub's default (an env var's or the admin's), an admin ceiling, raised by a person. */
  from: z.object({ time: LimitFrom, cost: LimitFrom, steps: LimitFrom, tokens: LimitFrom, calls: LimitFrom }).partial().optional(),
  depth: z.number().int().min(0),
  model: z.string().optional(),
  fns: z.array(z.string()).optional(),
});
export type SubagentResolvedLimits = z.infer<typeof SubagentResolvedLimits>;

/** What `hub/subagent` gives back. */
export const SubagentResult = z.object({
  answer: z.string().describe('Its final answer; when it stopped early, what it had written so far (maybe nothing).'),
  status: SubagentStatus.describe('`done`: it answered. `stopped`: it hit a limit or failed (see `reason`). `cancelled`: someone stopped it.'),
  reason: z.string().optional().describe('Why it stopped or was cancelled.'),
  notes: z.array(z.string()).optional().describe('What you should know about how it ran: a limit you asked for that the hub lowered to its ceiling, and the like.'),
  calls: z.array(SubagentCall).describe('The fns it called, how often, and how many of those failed.'),
  steps: z.number().int().min(0).describe('How many steps it took.'),
  modelCalls: z.number().int().min(0),
  tokens: z.number().int().min(0),
  cost: Usd.describe('What it spent in all, in US dollars (counted in your turn\'s spend too).'),
  time: Duration.describe('How long it worked, in milliseconds.'),
  run: RunId.describe('Its agent run, which the person can open.'),
  session: SessionId,
  limits: SubagentResolvedLimits,
});
export type SubagentResult = z.infer<typeof SubagentResult>;

/**
 * What makes a session a subagent's: the `hub/subagent` run it answers for, the chat it was started from (the one its
 * approvals show in, and whose budgets count its spend), how deep it is and may still go, and what it may use.
 */
export const SubagentScope = z.object({
  /** The `hub/subagent` run this session answers for. */
  run: RunId,
  /** The `hub/subagent` run's turn. */
  turn: TurnId,
  /** The chat it was started from, through any subagents between; absent when the caller was in no chat. */
  chat: SessionId.optional(),
  /**
   * The session whose state it shares (the calling chat's, through any subagents between): its fns read and write that
   * state, so its changes show in the calling chat. Absent when the caller had no session: it keeps a state of its own.
   */
  state: SessionId.optional(),
  /** Its level: 1 for one a chat started, 2 for one that one started, and so on. */
  level: z.number().int().min(1),
  /** How many levels of subagents it may still start (0: `hub/subagent` isn't offered to it). */
  depthLeft: z.number().int().min(0),
  /** One list of fn names or patterns per caller that was held to one: a fn it uses must match each list. */
  fns: z.array(z.array(z.string())).optional(),
  /** Its step limit, when lower than its agent's. */
  maxSteps: z.number().int().min(1).optional(),
  /** The limits it runs under (what its run card shows). */
  limits: SubagentResolvedLimits,
});
export type SubagentScope = z.infer<typeof SubagentScope>;

/** A fn pattern as the hub reads it: a model-spelled name (`fs__read`, `database__main__*`) written back as `fs/read`. */
export function fnPattern(given: string): string {
  const trimmed = given.trim();
  if (trimmed.includes('/') || !trimmed.includes('__')) return trimmed;
  const [system = '', ...rest] = trimmed.split('__');
  return rest.length === 0 ? system : `${system}/${rest.join('.')}`;
}

/** Whether a fn's name matches a pattern: the name itself, or a pattern whose `*` stands for any run of characters. */
export function matchesFnPattern(name: string, pattern: string): boolean {
  const wanted = fnPattern(pattern);
  if (!wanted.includes('*')) return wanted === name;
  const source = wanted.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\/]/g, '\\$&')).join('.*');
  return new RegExp(`^${source}$`, 'u').test(name);
}

/**
 * Whether a subagent's session may use a fn: anything when it isn't a subagent's; else `hub/subagent` only while it
 * may still hand work on, the finding and loading fns always, and any other fn only when it matches every list.
 */
export function subagentAllows(scope: Pick<SubagentScope, 'fns' | 'depthLeft'> | undefined, name: string): boolean {
  if (scope === undefined) return true;
  if (name === SUBAGENT_FN) return scope.depthLeft > 0;
  if (SUBAGENT_ALWAYS_FNS.some((always) => always === name)) return true;
  return (scope.fns ?? []).every((list) => list.some((pattern) => matchesFnPattern(name, pattern)));
}

/** Why a subagent may not use a fn, in the words the model reads. */
export function subagentRefusal(scope: Pick<SubagentScope, 'fns' | 'depthLeft'>, name: string): string {
  if (name === SUBAGENT_FN) return 'this subagent may not start subagents of its own';
  const lists = scope.fns ?? [];
  const last = lists.at(-1) ?? [];
  return `this subagent may use only ${last.join(', ')}${lists.length > 1 ? ' (within what its callers were given)' : ''}`;
}

/** A model limit as `ModelChoice`: a category the hub has, or a model id. */
export function subagentModelChoice(model: string, categories: ReadonlySet<string>): ModelChoice {
  return categories.has(model) ? { category: model } : { model };
}

/**
 * A subagent as its card and its opened chat show it (`subagentView`): its chat and the chat it came from, whether it
 * is working, its limits and what it has used of them, when its time runs out, the limit it stopped at, and whether
 * it can be carried on.
 */
export const SubagentView = z.object({
  /** The `hub/subagent` call it answers for now. */
  call: RunId,
  /** Its agent run (the newest, when it was carried on). */
  agent: RunId.optional(),
  session: SessionId,
  title: z.string(),
  /** The chat it was started from (its approvals and answer go there). */
  parent: SessionId.optional(),
  /** Its level: 1 for one a chat started. */
  level: z.number().int().min(1),
  working: z.boolean(),
  /** How its agent run is now (`running`, `waiting`, `done`, `failed`, `cancelled`, …). */
  status: z.string(),
  limits: SubagentResolvedLimits,
  used: z.object({ steps: z.number().int().min(0), calls: z.number().int().min(0), cost: Usd, time: Duration }),
  startedAt: Timestamp,
  /** When its time limit runs out (from when it started or was last carried on). */
  endsAt: Timestamp.optional(),
  /** The limit it stopped at, when one stopped it. */
  stopped: LimitHit.optional(),
  /** Why it stopped, in words, when it stopped early. */
  reason: z.string().optional(),
  /** It stopped (a limit, a failure, the person) and can be carried on with Continue. */
  resumable: z.boolean(),
  /** The models its agent called, in the order first used (blank names when the hub doesn't show this person models: `model-visibility.ts`). */
  models: z.array(ModelUse).optional(),
});
export type SubagentView = z.infer<typeof SubagentView>;
