/**
 * The plan fns: `hub/plan` makes a plan (its run's result is the plan; with `research`, the plan's research starts
 * under it once it is done, waiting on its approval card: `questions/research-start.ts`),
 * `hub/plan_get` reads one as it is now, `hub/ctx_answer` answers its questions and `hub/plan_expand` plans
 * deeper or re-plans; the last two change the plan run's saved result. Each runs `ContextPlans` as the run's person,
 * the same operation the Context page's endpoints run. Planning reports its progress on its run's card.
 *
 * The plan agent's own tools (`hub/plan_read`, `hub/plan_questions`, `hub/plan_annotate`, `hub/plan_stage`,
 * `hub/plan_unstage`) work on the plan of the chat they are called in (`Session.plan`, the plan agent's own chat), as
 * its person, within its research's limits: `plan_stage` up to its `staged` items, `plan_questions` up to its
 * `questions`; with a focus, `plan_read` reads that question and `plan_stage` names it as what an item informs.
 *
 * `hub/plan_knob` (`questions/knobs.ts`) uses one of the plan viewer's knobs on a question, as the run's person; a
 * model asked for by `hub/plan` or `hub/plan_expand` (`model`) is checked before the run starts.
 *
 * `hub/plan_research` (`questions/research.ts`) checks its args (again when the person edits them on its card),
 * shows its card, and runs the plan agent.
 */
import { ContextAnswerArgs, ContextPlanArgs, ContextPlanExpandArgs, ContextPlanGetArgs, PlanAnnotateArgs, PlanKnobArgs, PlanQuestionsArgs, PlanReadArgs, PlanResearchArgs, PlanStageArgs, PlanUnstageArgs, type PlanQuestionsResult } from '@fnloom/core';
import { hub } from '@fnloom/sdk';
import type { HubFnCtx, HubFns } from '../execution/executors.ts';
import { fnError, RunRefused } from '../execution/errors.ts';
import { PlanNotReady, type ContextPlans } from '../questions/plans.ts';
import { PlanFailed } from '../questions/planner.ts';
import type { StagedContext } from '../questions/staging.ts';
import type { PlanResearch } from '../questions/research.ts';
import type { PlanKnobs } from '../questions/knobs.ts';
import { InvalidArgs } from '../execution/executors.ts';
import type { HubStore } from '../store/index.ts';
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

/** What `hub/plan_research` runs with: the research service, and the store its run's turn and chat are read from. */
export interface ResearchFnDeps {
  readonly research: () => PlanResearch;
  readonly store: () => HubStore;
}

/** Register the plan fns, the plan agent's tools when staging is built (it needs context owners), and research. */
export function registerPlanFns(fns: HubFns, plans: () => ContextPlans, staging?: () => StagedContext | undefined, research?: ResearchFnDeps, knobs?: () => PlanKnobs): void {
  // a model asked for (`model`) is checked before the run starts: one the hub offers that may be used, or a category
  // with `research`, its options are checked too (all but the plan itself), so a wrong group or system is refused
  // before planning spends anything; the research starts once the plan is done (`questions/research-start.ts`)
  fns.register(hub.fns.plan, (args, ctx) => refusing(() => plans().plan(ContextPlanArgs.parse(args), { actor: ctx.request.run.user.id }, runCtx(ctx))), async (args, asker) => {
    const asked = ContextPlanArgs.parse(args);
    const problems = await plans().checkModel(asked.model);
    if (asked.research === undefined) return problems;
    if (research === undefined) return [...problems, { path: 'research', message: 'this hub can\'t research plans' }];
    return [...problems, ...await research.research().checkOptions(asked.research, asker.actor)];
  });
  fns.register(hub.fns.plan_get, (args, ctx) => plans().get(ContextPlanGetArgs.parse(args), { actor: ctx.request.run.user.id }));
  fns.register(hub.fns.ctx_answer, (args, ctx) => plans().answer(ContextAnswerArgs.parse(args), { actor: ctx.request.run.user.id }));
  fns.register(hub.fns.plan_expand, (args, ctx) => refusing(() => plans().expand(ContextPlanExpandArgs.parse(args), { actor: ctx.request.run.user.id }, runCtx(ctx))), (args) => plans().checkModel(ContextPlanExpandArgs.parse(args).model));
  if (knobs !== undefined) {
    // the plan viewer's knobs: one question of the plan, as the run's person; the Plan role's model writes what changes
    fns.register(hub.fns.plan_knob, (args, ctx) => refusing(() => knobs().use(PlanKnobArgs.parse(args), { actor: ctx.request.run.user.id }, runCtx(ctx))));
  }
  if (staging === undefined) return;
  const staged = (): StagedContext => {
    const service = staging();
    if (service === undefined) throw new RunRefused(fnError('caller', 'staging context needs context owners, which this hub does not run', PLAN_NOT_READY));
    return service;
  };
  const scopeOf = (ctx: HubFnCtx) => staged().scopeOf(ctx.request.run.session);
  fns.register(hub.fns.plan_read, async (args, ctx) => {
    const scope = await scopeOf(ctx);
    const asked = PlanReadArgs.parse(args);
    // a focused research reads its question unless the agent asks for another
    return staged().read(scope, asked.focus === undefined && scope.focus !== undefined ? { focus: scope.focus } : asked);
  });
  fns.register(hub.fns.plan_questions, (args, ctx) => refusing(async () => {
    const scope = await scopeOf(ctx);
    const asked = PlanQuestionsArgs.parse(args);
    // its research's `questions` limit: what is over it is kept out, said back in `skipped`
    const left = await staged().questionsLeft(scope);
    const add = asked.add ?? [];
    const over = left === undefined ? [] : add.slice(left);
    if (left !== undefined && left === 0 && add.length > 0 && asked.deepen === undefined) {
      throw new RunRefused(fnError('caller', `This research has added as many questions as its limits allow (${String(scope.questions ?? 0)}). Stage what you found and finish.`, 'plan-research-limit'));
    }
    const kept = left === undefined ? add : add.slice(0, left);
    const result: PlanQuestionsResult = await plans().addQuestions({ ...asked, ...(kept.length === 0 ? { add: undefined } : { add: kept }), run: scope.plan }, { actor: ctx.request.run.user.id }, runCtx(ctx));
    await staged().addedQuestions(scope, result.added, ctx.request.run.user.id);
    return { ...result, skipped: [...result.skipped, ...over.map((one) => ({ question: one.question, reason: 'over this research\'s limit of new questions' }))] };
  }));
  fns.register(hub.fns.plan_annotate, async (args, ctx) => {
    const scope = await scopeOf(ctx);
    return staged().annotate(scope, PlanAnnotateArgs.parse(args), asking(ctx));
  });
  fns.register(hub.fns.plan_stage, (args, ctx) => refusing(async () => {
    const scope = await scopeOf(ctx);
    const items = PlanStageArgs.parse(args).items.map((item) => (item.informs === undefined && scope.focus !== undefined ? { ...item, informs: [scope.focus] } : item));
    return staged().stage(scope, items, asking(ctx), { signal: ctx.signal, most: scope.staged });
  }));
  fns.register(hub.fns.plan_unstage, async (args, ctx) => {
    const scope = await scopeOf(ctx);
    return staged().unstage(scope, PlanUnstageArgs.parse(args), asking(ctx));
  });
  if (research === undefined) return;
  // its own check runs before anyone is asked, and again on args the person edits on its card
  fns.register(hub.fns.plan_research, (args, ctx) => refusing(async () => {
    const asked = PlanResearchArgs.parse(args);
    const store = research.store();
    const run = await store.table('runs').get(ctx.request.run.id);
    const turn = await store.table('turns').get(ctx.request.run.turn);
    if (run === undefined || turn === undefined) throw new Error(`run ${ctx.request.run.id} has no turn ${ctx.request.run.turn}`);
    const resolved = await research.research().resolve(asked, ctx.request.run.user.id);
    if ('problems' in resolved) {
      const [first, ...rest] = resolved.problems;
      throw new InvalidArgs(first === undefined ? 'the research can\'t start' : [first, ...rest]);
    }
    const session = ctx.request.run.session === undefined ? undefined : await store.table('sessions').get(ctx.request.run.session);
    return research.research().run(resolved, { run, turn, session, signal: ctx.signal, progress: (report) => { ctx.progress(report); } });
  }), (args, asker) => research.research().check(PlanResearchArgs.parse(args), asker.actor));
  fns.registerPreview(hub.fns.plan_research, async (run, user) => {
    const parsed = PlanResearchArgs.safeParse(run.args);
    if (!parsed.success) return { refused: { status: 'invalid-input', invalid: { source: 'validation', problems: [{ path: '', message: 'the research args don\'t fit' }] } } };
    const resolved = await research.research().resolve(parsed.data, user.id);
    if ('problems' in resolved) {
      const [first, ...rest] = resolved.problems;
      return { refused: { status: 'invalid-input', invalid: { source: 'validation', problems: first === undefined ? [{ path: '', message: 'the research can\'t start' }] : [first, ...rest] } } };
    }
    return { preview: research.research().preview(resolved) };
  });
}
