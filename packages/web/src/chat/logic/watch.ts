/**
 * Watching a run live, wherever a run shows (its details, its chat card, its background chip's menu): what there is to
 * watch, and the words of the way in.
 *
 * - `plan`: a `hub/plan` run. While it writes the plan, "Watch the plan" opens the plan viewer on the plan so far,
 *   questions appearing as they are written; once it is done, "Open the plan". A plan made with `research` names its
 *   research run (the plan's latest research), whose agent can be watched in turn.
 * - `agent`: a run that hosts an agent in a chat of its own (a `hub/subagent` call, a plan's research, `hub/plan_research`,
 *   whose plan agent works in its own read-only chat): "Watch the agent" opens that chat, live, while it works; "Open the
 *   agent's chat" after.
 * - `transcript`: an agent run with its own conversation that isn't a chat (a saved llm fn another run called): "Watch the
 *   agent" opens the run's Transcript tab, live while it runs.
 */
import { ContextPlan, ContextPlanArgs, isSettled, PLAN_RESEARCH_FN, SUBAGENT_FN, type RunId } from '@fnloom/core';
import type { RunView } from './runs.ts';

/** The fn whose runs are plans. */
export const PLAN_FN = 'hub/plan';

/** The fns whose run hosts an agent in a chat of its own. */
export const AGENT_HOST_FNS: ReadonlySet<string> = new Set([SUBAGENT_FN, PLAN_RESEARCH_FN]);

/** What there is to watch of a run. */
export type WatchKind = 'plan' | 'agent' | 'transcript';

/** What a run offers to watch, if anything; `transcript` only where the run's Transcript tab shows (its details). */
export function watchKind(run: Pick<RunView, 'fn'>, transcript = false): WatchKind | undefined {
  if (run.fn === PLAN_FN) { return 'plan'; }
  if (AGENT_HOST_FNS.has(run.fn)) { return 'agent'; }
  return transcript ? 'transcript' : undefined;
}

/** The way in, in words: "Watch …" while the run goes on, "Open …" after. */
export function watchLabel(kind: WatchKind, live: boolean): string {
  if (kind === 'plan') { return live ? 'Watch the plan' : 'Open the plan'; }
  if (kind === 'agent') { return live ? 'Watch the agent' : 'Open the agent\'s chat'; }
  return live ? 'Watch the agent' : 'Read the transcript';
}

/** Whether the run is still going (its way in reads "Watch"). */
export function isLive(run: Pick<RunView, 'status'>): boolean {
  return !isSettled(run.status);
}

/** A plan run's research: its latest research run (once the plan is done and records it), and whether it was asked for with the plan. */
export function planResearch(run: Pick<RunView, 'fn' | 'args' | 'outcome' | 'status'>): { readonly asked: boolean; readonly run?: RunId; readonly live: boolean } | undefined {
  if (run.fn !== PLAN_FN) { return undefined; }
  const plan = ContextPlan.safeParse(run.outcome?.status === 'done' ? run.outcome.result : undefined);
  const latest = plan.success ? plan.data.research.at(-1) : undefined;
  const args = ContextPlanArgs.safeParse(run.args);
  const asked = args.success && args.data.research !== undefined;
  if (latest === undefined) { return asked ? { asked, live: false } : undefined; }
  return { asked, run: latest.run, live: latest.status === 'waiting' || latest.status === 'running' };
}
