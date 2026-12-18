/**
 * A plan's research asked for with the plan (`research` of `hub/plan`). Research reads a written plan, so it starts once
 * the plan's run is done: `hub/plan_research` runs as a child of the plan's run, in its turn and chat, for its person,
 * with the plan's research options. It goes through its approval card like any research (the person sees what it would
 * read, search and stage into, and may change it; what they change is checked again), so the plan comes back to the
 * chat at once and the research follows.
 *
 * The plan records the research at once as `waiting` (`plan.research`), so the plan's card shows it; the research run
 * marks it `running` when it starts and how it ended when it ends. A research that never runs (denied on its card, its
 * args refused, cancelled while it waited) is recorded `stopped`, with why.
 */
import type { Logger } from '@ayepi/log';
import { ContextPlanArgs, isSettled, Json, PlanResearchArgs, type ContextPlan, type Run, type RunId } from '@fnloom/core';
import { hub } from '@fnloom/sdk';
import type { RunService } from '../execution/index.ts';
import { PLAN_FN, type ContextPlans } from './plans.ts';

/** The research fn's name. */
const RESEARCH_FN: string = hub.fns.plan_research.name;

/** The key of the research a plan starts, under its run (the same key gives the same run). */
export const PLAN_RESEARCH_KEY = 'plan-research';

/** What starting a plan's research takes. */
export interface ResearchStartDeps {
  readonly runs: Pick<RunService, 'start' | 'get' | 'onSettled'>;
  readonly plans: () => Pick<ContextPlans, 'read' | 'updatePlan'>;
  readonly log: () => Logger;
}

/** The plan's research entry for a research that never ran, from how its run ended. */
function neverRan(run: Run): { readonly stop: string; readonly summary: string } {
  const outcome = run.outcome;
  if (outcome?.status === 'invalid-input') return { stop: 'refused', summary: `Its options were refused: ${outcome.invalid.problems.map((one) => (one.path === '' ? one.message : `${one.path}: ${one.message}`)).join('; ')}` };
  if (outcome?.status === 'cancelled') return { stop: 'cancelled', summary: outcome.error?.message ?? 'It was stopped before it started.' };
  if (outcome?.status === 'failed') return { stop: 'failed', summary: outcome.error.message };
  return { stop: run.status, summary: 'It ended before it started.' };
}

/**
 * Start the research of each plan made with `research` once its run is done, and close a research that never ran.
 * Returns the stop (tests).
 */
export function startResearchWithPlans(deps: ResearchStartDeps): () => void {
  const { runs } = deps;

  /** A research that settled while its plan still has it `waiting`: recorded `stopped` with why. */
  const close = async (id: RunId): Promise<void> => {
    const run = await runs.get(id);
    if (run === undefined || !isSettled(run.status)) return;
    const args = PlanResearchArgs.safeParse(run.args);
    if (!args.success) return;
    const { plan } = await deps.plans().read(args.data.run);
    if (!plan.research.some((entry) => entry.run === id && entry.status === 'waiting')) return;
    const why = neverRan(run);
    await deps.plans().updatePlan(args.data.run, run.actor, (current): ContextPlan => ({
      ...current,
      research: current.research.map((entry) => (entry.run === id && entry.status === 'waiting' ? { ...entry, status: 'stopped', stop: why.stop, summary: why.summary.slice(0, 4000) } : entry)),
    }));
  };

  /** The research a plan run asked for, under it, waiting on its card; recorded on the plan as `waiting`. */
  const start = async (plan: Run): Promise<void> => {
    const asked = ContextPlanArgs.safeParse(plan.args);
    if (!asked.success || asked.data.research === undefined) return;
    const args = { ...asked.data.research, run: plan.id };
    const { run: research } = await runs.start({
      fn: hub.fns.plan_research.name, args: Json.parse(JSON.parse(JSON.stringify(PlanResearchArgs.parse(args)))), turn: plan.turn, ...(plan.session === undefined ? {} : { session: plan.session }), parent: plan.id,
      key: PLAN_RESEARCH_KEY, actor: plan.actor, caller: plan.caller, priority: plan.priority, background: false, handlers: [],
    });
    await deps.plans().updatePlan(plan.id, plan.actor, (current): ContextPlan => (current.research.some((entry) => entry.run === research) ? current : {
      ...current, research: [...current.research, { run: research, status: 'waiting', cost: 0, time: 0, questions: [] }],
    }));
    deps.log().info('context.plan.research.asked', { plan: plan.id, research });
    // refused at once (its args checked before anyone is asked): it settled before the plan recorded it
    await close(research);
  };

  return runs.onSettled((run, settled) => {
    if (run.fn === PLAN_FN && settled.status === 'done') {
      void start(run).catch((error: unknown) => { deps.log().error('context.plan.research.start-failed', { plan: run.id, error: error instanceof Error ? error.message : String(error) }); });
    } else if (run.fn === RESEARCH_FN) {
      void close(run.id).catch((error: unknown) => { deps.log().error('context.plan.research.close-failed', { research: run.id, error: error instanceof Error ? error.message : String(error) }); });
    }
  });
}

