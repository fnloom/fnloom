/**
 * The execution module's own tunables, as an `@ayepi/env` slice with defaults in the schema. The queue sizes, tool
 * timeout, default priority, turn budget and budget margin it shares with the rest of the hub are in `queueEnv`
 * (`boot/env.ts`). Durations are milliseconds.
 */
import { alias, env } from '@ayepi/env';
import { z } from 'zod';

/** Rate limits, budget tolerance and retry pacing for runs and LLM calls. */
export const executionEnv = env({
  FNLOOM_LLM_RATE_LIMIT: z.number().int().min(1).default(600).describe('Most LLM calls that may start in one window, across every model.'),
  FNLOOM_MODEL_RATE_LIMIT: z.number().int().min(1).default(120).describe('Most LLM calls that may start in one window on any one model.'),
  FNLOOM_LLM_RATE_WINDOW: z.number().int().min(1_000).default(60_000).describe('The window both LLM rate limits count over.'),
  FNLOOM_BUDGET_OVERRUN: z.number().min(0).max(1).default(0.05).describe('How far past a budget a call may go (a fraction of the budget), so an estimate a little low never blocks.'),
  FNLOOM_TRANSIENT_TRIES: z.number().int().min(1).max(20).default(3).describe('How many times an LLM call waits out a rate limit or a full budget (the wait it names) before it gives up.'),
  FNLOOM_BUDGET_RECHECK: z.number().int().min(1_000).default(60_000).describe('How long a call waits before checking again when a budget whose rule says `wait` is full.'),
  FNLOOM_RUN_RETRY_BASE: z.number().int().min(10).default(1_000).describe('The first delay before a failed run classed `retry` runs again (doubled on each retry).'),
  FNLOOM_RUN_SYSTEM_WAIT: z.number().int().min(1_000).default(60_000).describe('How long a run waits for its system to connect (it went away, or the hub was restarting) before it fails with "<system> isn\'t connected". It goes ahead as soon as the system connects.'),
  FNLOOM_RUN_SYSTEM_RECHECK: z.number().int().min(10).default(5_000).describe('How often a run waiting for its system looks again, besides when the system connects.'),
  FNLOOM_QUEUE_POLL: z.number().int().min(1).default(250).describe('How often the queues look for due work when idle.'),
  FNLOOM_LLM_STEP_RETRIES: z.number().int().min(0).max(10).default(3).describe('How many times an agent step whose model call failed for a passing reason (a rate limit, an overloaded provider, a dropped stream, a provider error) is tried again, after a wait, before the run fails. A refused request is never tried again as it was.'),
  FNLOOM_LLM_RETRY_WAIT: z.number().int().min(0).default(2_000).describe('The first wait before a failed agent step is tried again when the provider asked for none; each later wait is four times the one before, up to a minute. A provider\'s own wait (retry-after) is used when it gives one.'),
  FNLOOM_VALIDATE_RETRIES: z.number().int().min(0).default(2).describe('How many times in a turn a fn whose output hook refused its result may be tried again before the run stops.'),
  FNLOOM_TOOL_RESULT_ROWS: z.number().int().min(0).max(100).default(5).describe('How many rows of a table result (a widget run, a fn returning a table) the model reads after its summary; the person sees the whole table.'),
  FNLOOM_HEADLESS_RESULT_ROWS: z.number().int().min(0).max(500).default(50).describe('How many rows of a table result the model reads in a run nobody watches (a nested agent, a background or scheduled run), where no one sees the table and the model answers from these rows.'),
  FNLOOM_STREAM_BLANK_RUN: z.number().int().min(64).default(2_000).describe('Blank characters in a row (spaces, newlines, or their JSON escapes) in a tool call\'s arguments or an answer\'s text that make a model stream degenerate: the hub stops it there and the call fails with a note the model can act on (`stream-guard.ts`).'),
  FNLOOM_ARGS_CHECK_TIMEOUT: z.number().int().min(100).default(5_000).describe('How long the hub waits for a fn\'s args check (`FnDecl.check`) before the policies; a check that takes longer is logged and the call goes on as if it had none.'),
  FNLOOM_AGENT_MAX_DEPTH: z.number().int().min(1).max(32).default(8).describe('How many agent runs (hub/llm fns, the chat agent included) may be nested in one run tree; a call that would go deeper is refused, with no run made, and its caller told to finish with what it has.'),
  FNLOOM_SUBAGENT_MAX_DEPTH: z.number().int().min(1).max(8).default(2).describe('How many subagents (hub/subagent) may be nested in one run tree: 1 lets a chat start subagents that can\'t start their own, 2 lets those start one more level when their caller allows it (`limits.depth`). A call that would go deeper is refused, with its caller told to do the work itself. FNLOOM_AGENT_MAX_DEPTH still holds.'),
  FNLOOM_SUBAGENT_TIME: z.number().int().min(1_000).default(1_800_000).describe('How long a subagent (hub/subagent) may work when its caller asks for no time and no default is set in Admin › Models › Budgets › Turns and subagents.'),
  FNLOOM_SUBAGENT_COST: z.number().positive().default(2).describe('The most a subagent (hub/subagent) may spend, in dollars, when its caller asks for no amount and no default is set in Admin › Models › Budgets › Turns and subagents.'),
  FNLOOM_SUBAGENT_BLOCKED: z.number().int().min(1_000).default(120_000).describe('How long a subagent waits when every fn call it is waiting on waits for the person\'s approval before it stops waiting and reports back to its caller (what it found, and what it needs approved). The approval stays asked; its result no longer goes to the subagent.'),
  FNLOOM_MODEL_POOL_BACKOFF: z.number().int().min(1).default(2_000).describe('How long an instance of a model pool (two or more instances of one system serving the same model, such as two Ollamas) whose call failed is left out before it is tried again with one call; the wait doubles after each failure.'),
  FNLOOM_MODEL_POOL_BACKOFF_MOST: z.number().int().min(1).default(60_000).describe('The longest an instance of a model pool that keeps failing is left out.'),
  FNLOOM_AGENT_TOOL_FAILURES: z.number().int().min(1).default(4).describe('Consecutive iterations whose tool calls all fail before an agent run stops.'),
  FNLOOM_COMPACT_AT: z.number().int().min(10).max(100).default(80).describe("Chat compaction's threshold, as a percent of the chat model's window: when the next message is sent (or between a turn's steps) and the last prompt, as the provider reported it, is at least this share (or nine tenths of what the agent's prompt may hold, the window less the reply's room and the margin, when that is less), the chat is compacted first. The admin's setting (Settings › Hub), a person's own and a chat's own win over it."),
  FNLOOM_COMPACT_SHARE: z.number().min(0.01).max(0.5).default(0.1).describe("A compaction summary's size as a share of the model's window, held between FNLOOM_COMPACT_MIN_TOKENS and FNLOOM_COMPACT_MAX_TOKENS, unless a setting gives a number of tokens."),
  FNLOOM_COMPACT_MIN_TOKENS: z.number().int().min(256).default(2_000).describe('The least tokens a compaction summary sized as a share of the window is asked to be.'),
  FNLOOM_COMPACT_MAX_TOKENS: z.number().int().min(256).default(16_000).describe('The most tokens a compaction summary sized as a share of the window is asked to be.'),
  FNLOOM_PROMPT_CACHE_MINUTES: alias(z.number().int().min(0).default(5).describe("How long a chat's prompt cache counts as warm after its last model call, in minutes (providers keep a prompt cache about 5 minutes); the setting `Prompt cache lasts (minutes)` (the admin's, a person's or a chat's own) wins over it. While it is warm, a compaction may send the chat's own request to its own model, fns declared but not callable, so the cache reads most of it (each compaction goes the cheapest way by estimate: that, the chat's own model with no fns, or the Compaction role's model), and a draft's cost estimate (the request cost warning) counts the cached part at the model's cached-input price. 0: never counted warm. Its old name, FNLOOM_COMPACT_OLD_MINUTES, is still read when this one isn't set."), 'FNLOOM_PROMPT_CACHE_MINUTES', 'FNLOOM_COMPACT_OLD_MINUTES'),
});

/** The parsed execution settings. */
export type ExecutionEnv = ReturnType<typeof executionEnv.parse>;
