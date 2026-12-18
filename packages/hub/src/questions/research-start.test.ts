/**
 * A plan made with `research` (`hub/plan`): the plan comes back at once, then `hub/plan_research` starts under the
 * plan's run with the plan's research options and waits on its approval card; the plan records it `waiting`. The card
 * may be edited (the research's own check runs again on what was changed: a refused edit leaves the card as it was);
 * the approved research runs with the edited options. A research denied on its card, or refused at once, is recorded
 * `stopped` with why. Over the real run service and policies (`executionRig`), with plans and research faked.
 */
import { fn, hub } from '@fnloom/sdk';
import { ContextPlan, Json, PlanResearchArgs, PlanResearchOptions, type Approval, type InputProblem, type RunId } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { registerPlanFns } from '../boot/plan-fns.ts';
import { AGENT, ALICE, executionRig, until, type ExecutionRig } from '../execution/testing.ts';
import type { ContextPlans } from './plans.ts';
import type { PlanResearch } from './research.ts';
import { allRows } from '../store/rows.ts';
import { PLAN_RESEARCH_KEY, startResearchWithPlans } from './research-start.ts';

const PLAN: ContextPlan = ContextPlan.parse({
  description: 'Pick a host', limits: { openQuestions: 60, depth: 6, minutes: 10, cost: 2 }, stop: 'complete', cost: 0, time: 5, startedAt: 1, updatedAt: 2,
  roots: [], questions: [], counts: { questions: 0, answered: 0, open: 0, ruledOut: 0, decide: 0 }, revision: 0, staged: [], research: [],
});
const OPTIONS = PlanResearchOptions.parse({ sources: { context: 'all' }, systems: [{ system: 'web' }], target: 'me', guidance: 'Compare prices.', model: 'fast', limits: { minutes: 5 } });
/** Matchers typed as the values they stand for, so they sit in expected objects. */
const containing = (text: string): unknown => expect.stringContaining(text);

let rig: ExecutionRig;
let stop: (() => void) | undefined;
afterEach(async () => { stop?.(); stop = undefined; await rig.module.stop(); });

/** The plans each plan run made, by run, as `updatePlan` changes them. */
function fakePlans() {
  const plans = new Map<RunId, ContextPlan>();
  const service = {
    plan: (_args: unknown, _who: unknown, ctx: { run: RunId }) => { plans.set(ctx.run, PLAN); return Promise.resolve(PLAN); },
    checkModel: (): Promise<InputProblem[]> => Promise.resolve([]),
    read: (run: RunId) => {
      const plan = plans.get(run);
      return plan === undefined ? Promise.reject(new Error(`there is no plan ${run}`)) : Promise.resolve({ run: { id: run }, plan });
    },
    updatePlan: async (run: RunId, _by: unknown, change: (plan: ContextPlan) => ContextPlan | Promise<ContextPlan>) => {
      const next = await change(plans.get(run) ?? PLAN);
      plans.set(run, next);
      return next;
    },
  };
  return { plans, service };
}

/** Research that refuses the target `nope` (on the run, and as an option before the plan when `early`), and records what it ran with. */
function fakeResearch(early = true) {
  const ran: PlanResearchArgs[] = [];
  const problems = (target: string, path: string): InputProblem[] => (target === 'nope' ? [{ path, message: 'there is no context group nope you can see' }] : []);
  const service = {
    checkOptions: (options: PlanResearchOptions) => Promise.resolve(early ? problems(options.target, 'research.target') : []),
    check: (args: PlanResearchArgs) => Promise.resolve(problems(args.target, 'target')),
    resolve: (args: PlanResearchArgs) => Promise.resolve(args.target === 'nope' ? { problems: problems(args.target, 'target') } : { args }),
    preview: () => ({ title: 'Research this plan?', parts: [{ type: 'text' as const, text: 'Reads with the web.' }], irreversible: false }),
    run: (resolved: { args: PlanResearchArgs }) => {
      ran.push(resolved.args);
      return Promise.resolve({ research: 'run_x', staged: { new: 0, updates: 0, conflicts: 0, duplicate: 0 }, questions: 0, cost: 0, time: 1, stop: 'done', summary: 'Nothing new.', notes: [] });
    },
  };
  return { ran, service };
}

/** A rig with hub/plan and hub/plan_research as the hub declares them, the plan fns over the fakes, and research starting with plans. */
async function started(early = true) {
  rig = await executionRig();
  const r = rig;
  r.catalog.add('hub', 'plan', fn({ description: 'Plan.', args: hub.fns.plan.args, returns: hub.fns.plan.returns, tags: ['read'] }));
  r.catalog.add('hub', 'plan_research', fn({
    description: 'Research a plan.', args: hub.fns.plan_research.args, returns: hub.fns.plan_research.returns,
    approval: { preview: true, remember: false }, editable: { lock: ['run', 'focus'] }, effects: { mode: 'write', registry: [{ thing: 'context', action: 'create' }] },
  }));
  await r.store.table('actors').insert({ id: ALICE, kind: 'user', name: 'Alice', about: '', email: 'alice@example.com', role: 'admin', createdAt: 0, disabled: false });
  const plans = fakePlans();
  const research = fakeResearch(early);
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the fake answers only what the plan fns and research's start call
  const planService = plans.service as unknown as ContextPlans;
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the fake answers only what the research fn calls
  const researchService = research.service as unknown as PlanResearch;
  registerPlanFns(r.module.hubFns, () => planService, () => undefined, { research: () => researchService, store: () => r.store });
  stop = startResearchWithPlans({ runs: r.module.runs, plans: () => planService, log: () => r.log });
  await r.module.start();
  const turn = await r.turn();
  const plan = async (research: Json | undefined) => r.module.runs.start({
    fn: hub.fns.plan.name, args: { description: 'Pick a host for the new app', ...(research === undefined ? {} : { research }) }, turn: turn.id, key: `plan-${String(Math.random())}`,
    actor: ALICE, caller: AGENT, priority: 'interactive', background: false, handlers: [],
  });
  return { r, plans, research, plan };
}

const approvalOf = (r: ExecutionRig, run: RunId): Approval | undefined => r.bus.of('approval').map((event) => event.approval).filter((one) => one.run === run).at(-1);

describe('a plan made with research', () => {
  it('comes back at once, then starts its research under it waiting on its card with the options given; an edit is checked again', async () => {
    const { r, plans, research, plan } = await started();
    const made = await plan(asJson(OPTIONS));
    expect(await made.settled).toMatchObject({ status: 'done', result: { description: 'Pick a host' } });
    const child = async () => (await allRows(r.store.table('runs'))).find((one) => one.parent === made.run);
    await until(async () => (await child())?.status === 'awaiting-approval', 'the research waiting on its card');
    const waiting = await child();
    expect(waiting).toMatchObject({ fn: 'hub/plan_research', key: PLAN_RESEARCH_KEY, actor: ALICE, turn: (await r.module.runs.get(made.run))?.turn, args: { ...OPTIONS, run: made.run } });
    if (waiting === undefined) throw new Error('no research');
    // the plan records it at once, so its card shows the research waiting
    await until(() => plans.plans.get(made.run)?.research.some((entry) => entry.run === waiting.id && entry.status === 'waiting') === true, 'the plan recording it');
    const card = approvalOf(r, waiting.id);
    expect(card).toMatchObject({ status: 'pending', preview: { title: 'Research this plan?' } });
    if (card === undefined) throw new Error('no card');
    expect(card.edit?.locked).toEqual(['run', 'focus']);

    // the person changes where it stages: to a group it may not use, refused by the research's own check, the card unchanged
    await expect(r.module.policies.answer(card.id, { by: ALICE, approve: true, remember: 'once', args: asJson(PlanResearchArgs.parse({ ...OPTIONS, run: made.run, target: 'nope' })) }))
      .rejects.toMatchObject({ status: 422, message: containing('there is no context group nope') });
    expect((await r.store.table('approvals').get(card.id))?.status).toBe('pending');
    // to one it may: the research runs with what the person changed
    const answered = await r.module.policies.answer(card.id, { by: ALICE, approve: true, remember: 'once', args: asJson(PlanResearchArgs.parse({ ...OPTIONS, run: made.run, target: 'team/plans' })) });
    expect(answered.status).toBe('approved');
    expect(await r.module.runs.wait(waiting.id)).toMatchObject({ status: 'done', result: { summary: 'Nothing new.' } });
    expect(research.ran.map((args) => args.target)).toEqual(['team/plans']);
  });

  it('checks the research options before planning, and starts no research without them', async () => {
    const { r, plan } = await started();
    const refused = await plan(asJson({ ...OPTIONS, target: 'nope' }));
    expect(await refused.settled).toMatchObject({ status: 'failed', error: { message: containing('research.target') } });
    const bare = await plan(undefined);
    expect(await bare.settled).toMatchObject({ status: 'done' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await allRows(r.store.table('runs'))).filter((one) => one.fn === 'hub/plan_research')).toEqual([]);
  });

  it('records a research denied on its card, or refused at once, as stopped with why', async () => {
    const { r, plans, plan } = await started(false);
    // refused at once: its check finds the target wrong once the plan is there
    const first = await plan(asJson({ ...OPTIONS, target: 'nope' }));
    await first.settled;
    await until(() => plans.plans.get(first.run)?.research[0]?.status === 'stopped', 'the refused research recorded');
    expect(plans.plans.get(first.run)?.research[0]).toMatchObject({ status: 'stopped', stop: 'refused', summary: containing('there is no context group nope') });
    // denied on its card
    const second = await plan(asJson(OPTIONS));
    await second.settled;
    const child = async () => (await allRows(r.store.table('runs'))).find((one) => one.parent === second.run);
    await until(async () => (await child())?.status === 'awaiting-approval', 'the research card');
    const research = await child();
    const card = research === undefined ? undefined : approvalOf(r, research.id);
    if (card === undefined) throw new Error('no card');
    await r.module.policies.answer(card.id, { by: ALICE, approve: false, remember: 'once', reason: 'Not now.' });
    await until(() => plans.plans.get(second.run)?.research[0]?.status === 'stopped', 'the denied research recorded');
    expect(plans.plans.get(second.run)?.research[0]).toMatchObject({ status: 'stopped', stop: 'cancelled' });
  });
});

/** A value as JSON. */
function asJson(value: unknown): Json {
  return Json.parse(JSON.parse(JSON.stringify(value)));
}
