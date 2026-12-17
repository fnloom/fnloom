/**
 * The plan fns over a fake `ContextPlans`: each runs as the run's person with the run's id, signal and progress;
 * planning refused because a model isn't set, or because the model gave nothing, fails the run with the reason the
 * agent passes on; anything else fails it as it is.
 */
import { ActorId, mintId, QualifiedName, type ContextPlan, type Json, type OutcomeWire, type RunId, type SessionId } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { HubFns } from '../execution/executors.ts';
import type { ExecutionJob } from '../execution/ports.ts';
import type { ContextPlans } from '../questions/plans.ts';
import { PlanNotReady } from '../questions/plans.ts';
import { PlanFailed } from '../questions/planner.ts';
import { PLAN_NOT_READY, registerPlanFns } from './plan-fns.ts';
import { fnError, RunRefused } from '../execution/errors.ts';
import type { StagedContext } from '../questions/staging.ts';

/** Matchers typed as the values they stand for, so they sit in expected objects. */
const containing = (text: string): unknown => expect.stringContaining(text);
const withFields = (fields: Record<string, unknown>): unknown => expect.objectContaining(fields);

const ADA = ActorId.parse('act_ada');
const PLAN_RUN = mintId('run');

const PLAN: ContextPlan = {
  description: 'A trip', limits: { openQuestions: 60, depth: 6, minutes: 10, cost: 2 }, stop: 'complete', cost: 0, time: 5, startedAt: 1, updatedAt: 2,
  roots: [], questions: [], counts: { questions: 0, answered: 0, open: 0, ruledOut: 0, decide: 0 }, revision: 0, staged: [], research: [],
};

interface Seen { readonly op: string; readonly args: unknown; readonly actor: ActorId; readonly run?: RunId }

/** The plan fns over plans that record what they are asked, and fail with `fail` when it is set. */
function rig(fail?: () => Error) {
  const seen: Seen[] = [];
  const progress: unknown[] = [];
  const answer = <T>(value: T): Promise<T> => (fail === undefined ? Promise.resolve(value) : Promise.reject(fail()));
  const plans: Pick<ContextPlans, 'plan' | 'get' | 'answer' | 'expand'> = {
    plan: (args, asker, ctx) => {
      seen.push({ op: 'plan', args, actor: asker.actor, run: ctx.run });
      ctx.progress?.({ fraction: 0.5, message: 'Writing the first questions' });
      return answer(PLAN);
    },
    get: (args, asker) => { seen.push({ op: 'get', args, actor: asker.actor }); return answer({ run: args.run, plan: PLAN }); },
    answer: (args, asker) => { seen.push({ op: 'answer', args, actor: asker.actor }); return answer({ run: args.run, plan: PLAN, changed: [], deeper: [], skipped: [] }); },
    expand: (args, asker, ctx) => { seen.push({ op: 'expand', args, actor: asker.actor, run: ctx.run }); return answer({ run: args.run, plan: PLAN }); },
  };
  const fns = new HubFns();
  fns.progressTo((run, report) => { progress.push({ run, report }); return Promise.resolve(); });
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the fake answers only what the plan fns call
  registerPlanFns(fns, () => plans as ContextPlans);
  const run = mintId('run');
  const call = (fn: string, args: Json): Promise<OutcomeWire> => fns.execute(
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the fns read only the run and its request
    { run: { id: run, fn: QualifiedName.parse(`hub/${fn}`) }, request: { args, run: { id: run, user: { id: ADA } } } } as unknown as ExecutionJob,
    new AbortController().signal,
  );
  return { seen, progress, call, run };
}

describe('the plan fns', () => {
  it('make, read, answer and expand a plan as the run\'s person, reporting progress on the run', async () => {
    const { seen, progress, call, run } = rig();
    expect(await call('ctx_plan', { description: 'A trip to Rome' })).toMatchObject({ status: 'done', result: { description: 'A trip', stop: 'complete' } });
    expect(await call('ctx_plan_get', { run: PLAN_RUN })).toMatchObject({ status: 'done', result: { run: PLAN_RUN } });
    expect(await call('ctx_answer', { run: PLAN_RUN, answers: [] })).toMatchObject({ status: 'done', result: { run: PLAN_RUN, changed: [] } });
    expect(await call('ctx_plan_expand', { run: PLAN_RUN, replan: true })).toMatchObject({ status: 'done', result: { run: PLAN_RUN, plan: { revision: 0 } } });
    expect(seen.map((one) => [one.op, one.actor])).toEqual([['plan', ADA], ['get', ADA], ['answer', ADA], ['expand', ADA]]);
    expect(seen[0]).toMatchObject({ args: { description: 'A trip to Rome' }, run });
    expect(seen[3]).toMatchObject({ args: { run: PLAN_RUN, replan: true }, run });
    expect(progress).toEqual([{ run, report: { fraction: 0.5, message: 'Writing the first questions' } }]);
  });

  it('refuse with the reason when a model isn\'t set or the model gave nothing, and fail plainly otherwise', async () => {
    const notReady = rig(() => new PlanNotReady('Set the Plan model first.'));
    expect(await notReady.call('ctx_plan', { description: 'A trip' })).toEqual({ status: 'failed', error: withFields({ code: PLAN_NOT_READY, message: 'Set the Plan model first.' }) });
    expect(await notReady.call('ctx_plan_expand', { run: PLAN_RUN })).toMatchObject({ status: 'failed', error: { code: PLAN_NOT_READY } });
    const failed = rig(() => new PlanFailed('The model wrote no questions.'));
    expect(await failed.call('ctx_plan', { description: 'A trip' })).toMatchObject({ status: 'failed', error: { code: 'plan-failed', message: 'The model wrote no questions.' } });
    const broken = rig(() => new Error('database gone'));
    const outcome = await broken.call('ctx_plan', { description: 'A trip' });
    expect(outcome).toMatchObject({ status: 'failed', error: { message: containing('database gone') } });
    expect(outcome.status === 'failed' ? outcome.error.code : undefined).not.toBe(PLAN_NOT_READY);
  });
});

describe('the plan agent\'s tools', () => {
  it('work on the plan of the chat they are called in, as its person, within its limits, and refuse outside one', async () => {
    const research = mintId('run');
    const scope = { plan: PLAN_RUN, research, target: 'people/act_ada', staged: 7 };
    const seen: Array<{ readonly op: string; readonly scope: unknown; readonly args: unknown; readonly actor?: ActorId; readonly most?: number | undefined }> = [];
    const inside = mintId('session');
    const staging = {
      scopeOf: (session: SessionId | undefined) => (session === inside ? Promise.resolve(scope) : Promise.reject(new RunRefused(fnError('caller', 'the plan agent\'s tools work only inside a plan\'s research', 'not-research')))),
      read: (on: unknown, args: unknown) => { seen.push({ op: 'read', scope: on, args }); return Promise.resolve({ run: PLAN_RUN, plan: PLAN, notes: [], staged: [] }); },
      stage: (on: unknown, items: unknown, who: { actor: ActorId }, options: { most?: number }) => { seen.push({ op: 'stage', scope: on, args: items, actor: who.actor, most: options.most }); return Promise.resolve({ staged: [], refused: [] }); },
    };
    const fns = new HubFns();
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the fakes answer only what the tools call
    registerPlanFns(fns, () => ({}) as ContextPlans, () => staging as unknown as StagedContext);
    const call = (session: SessionId | undefined, fn: string, args: Json): Promise<OutcomeWire> => fns.execute(
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the fns read only the run and its request
      { run: { id: research, fn: QualifiedName.parse(`hub/${fn}`) }, request: { args, run: { id: research, user: { id: ADA }, session } } } as unknown as ExecutionJob,
      new AbortController().signal,
    );
    expect(await call(inside, 'plan_read', {})).toMatchObject({ status: 'done', result: { run: PLAN_RUN } });
    const item = { title: 'Limit', question: 'What is the limit?', when: 'When exporting.', text: 'Ten thousand rows.', sources: [{ type: 'person', by: 'act_ada', at: 1 }] };
    expect(await call(inside, 'plan_stage', { items: [item] })).toMatchObject({ status: 'done', result: { staged: [], refused: [] } });
    // the research's `staged` limit goes with each stage call
    expect(seen).toEqual([{ op: 'read', scope, args: {} }, { op: 'stage', scope, args: [item], actor: ADA, most: 7 }]);
    expect(await call(mintId('session'), 'plan_read', {})).toMatchObject({ status: 'failed', error: { message: containing('only inside a plan\'s research') } });
    expect(await call(undefined, 'plan_read', {})).toMatchObject({ status: 'failed', error: { message: containing('only inside a plan\'s research') } });
  });
});
