/**
 * The plan fns: `hub/ctx_plan` makes a plan (its run's result is the plan),
 * `hub/ctx_plan_get` reads one as it is now, `hub/ctx_answer` answers its questions and `hub/ctx_plan_expand` plans
 * deeper or re-plans; the last two change the plan run's saved result. Each runs `ContextPlans` as the run's person,
 * the same operation the Context page's endpoints run. Planning reports its progress on its run's card.
 *
 * The plan agent's own tools (`hub/plan_read`, `hub/plan_questions`, `hub/plan_annotate`, `hub/plan_stage`,
 * `hub/plan_unstage`) work on the plan of the research run they are called in (`StagedContext.scopeOf`), as its person.
 */
import { ContextAnswerArgs, ContextPlanArgs, ContextPlanExpandArgs, ContextPlanGetArgs, PlanAnnotateArgs, PlanQuestionsArgs, PlanReadArgs, PlanStageArgs, PlanUnstageArgs } from '@fnloom/core';
import { hub } from '@fnloom/sdk';
import type { HubFnCtx, HubFns } from '../execution/executors.ts';
import { fnError, RunRefused } from '../execution/errors.ts';
import { PlanNotReady, type ContextPlans } from '../questions/plans.ts';
import { PlanFailed } from '../questions/planner.ts';
import type { StagedContext } from '../questions/staging.ts';
import { UniquenessUnavailable } from '../questions/uniqueness.ts';

/** The error code of a plan refused because a model it needs isn't set. */
export const PLAN_NOT_READY = 'plan-not-ready';

/** Refuse with the reason when planning can't run (a model missing, the model gave nothing). */
async function refusing<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof PlanNotReady || error instanceof UniquenessUnavailable) throw new RunRefused(fnError('caller', error.message, PLAN_NOT_READY));
    if (error instanceof PlanFailed) throw new RunRefused(fnError('caller', error.message, 'plan-failed'));
    throw error;
  }
}

/** The run a plan fn works in, as `ContextPlans` takes it. */
function runCtx(ctx: HubFnCtx) {
  return { run: ctx.request.run.id, signal: ctx.signal, progress: (report: Parameters<HubFnCtx['progress']>[0]) => { ctx.progress(report); } };
}

/** Who a plan agent's tool works for: the run's person, in that run. */
function asking(ctx: HubFnCtx) {
  return { actor: ctx.request.run.user.id, run: ctx.request.run.id };
}

/** Register the plan fns, and the plan agent's tools when staging is built (it needs context owners). */
export function registerPlanFns(fns: HubFns, plans: () => ContextPlans, staging?: () => StagedContext | undefined): void {
  fns.register(hub.fns.ctx_plan, (args, ctx) => refusing(() => plans().plan(ContextPlanArgs.parse(args), { actor: ctx.request.run.user.id }, runCtx(ctx))));
  fns.register(hub.fns.ctx_plan_get, (args, ctx) => plans().get(ContextPlanGetArgs.parse(args), { actor: ctx.request.run.user.id }));
  fns.register(hub.fns.ctx_answer, (args, ctx) => plans().answer(ContextAnswerArgs.parse(args), { actor: ctx.request.run.user.id }));
  fns.register(hub.fns.ctx_plan_expand, (args, ctx) => refusing(() => plans().expand(ContextPlanExpandArgs.parse(args), { actor: ctx.request.run.user.id }, runCtx(ctx))));
  if (staging === undefined) return;
  const staged = (): StagedContext => {
    const service = staging();
    if (service === undefined) throw new RunRefused(fnError('caller', 'staging context needs context owners, which this hub does not run', PLAN_NOT_READY));
    return service;
  };
  fns.register(hub.fns.plan_read, async (args, ctx) => {
    const scope = await staged().scopeOf(ctx.request.run.id);
    return staged().read(scope, PlanReadArgs.parse(args));
  });
  fns.register(hub.fns.plan_questions, (args, ctx) => refusing(async () => {
    const scope = await staged().scopeOf(ctx.request.run.id);
    return plans().addQuestions({ ...PlanQuestionsArgs.parse(args), run: scope.plan }, { actor: ctx.request.run.user.id }, runCtx(ctx));
  }));
  fns.register(hub.fns.plan_annotate, async (args, ctx) => {
    const scope = await staged().scopeOf(ctx.request.run.id);
    return staged().annotate(scope, PlanAnnotateArgs.parse(args), asking(ctx));
  });
  fns.register(hub.fns.plan_stage, (args, ctx) => refusing(async () => {
    const scope = await staged().scopeOf(ctx.request.run.id);
    return staged().stage(scope, PlanStageArgs.parse(args).items, asking(ctx), { signal: ctx.signal });
  }));
  fns.register(hub.fns.plan_unstage, async (args, ctx) => {
    const scope = await staged().scopeOf(ctx.request.run.id);
    return staged().unstage(scope, PlanUnstageArgs.parse(args), asking(ctx));
  });
}
