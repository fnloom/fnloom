/**
 * `hub/ctx_plan_approve`: approving a plan's staged context (`questions/approve.ts`), as the run's person and filed
 * under the run, so undoing the run (its turn) puts every item and the plan back. A person's own call (the Staged tab,
 * a `!` run: the caller is the person) writes with the person's own rights; a model's call carries its run, so what it
 * adds outside the person's own groups waits for a manager, as every model write does. A stale item's web pages and
 * files are read again as the person, quietly (`TableService.readAs`).
 */
import { Json, PlanApproveArgs, PlanApproveUndo, UserView, type Run } from '@fnloom/core';
import { hub, PLAN_APPROVE_UNDO } from '@fnloom/sdk';
import type { HubFnCtx, HubFns } from '../execution/executors.ts';
import { fnError, RunRefused } from '../execution/errors.ts';
import { PlanApproval, type Reread } from '../questions/approve.ts';
import { UniquenessUnavailable } from '../questions/uniqueness.ts';
import type { Asking } from '../resources/index.ts';
import type { TableService } from '../tables/index.ts';
import type { HubServices } from './index.ts';
import { PLAN_NOT_READY } from './plan-fns.ts';

/** The approval service over the hub's context owners, plans and uniqueness check. */
export function planApprovalOf(services: Pick<HubServices, 'store' | 'clock' | 'log' | 'resources'>): PlanApproval {
  return new PlanApproval({
    store: services.store, clock: () => services.clock(), log: services.log, owners: () => services.resources.owners, plans: () => services.resources.questions.plans,
    uniqueness: () => services.resources.questions.uniqueness,
    // the admin's stored plan agent settings, once they can be stored; until then the defaults
    // the admin's plan agent settings (its re-check days), else the defaults
    def: () => services.resources.questions.planAgent.def(),
  });
}

/** Who an approval writes as: the run's person, with the run only when a model called it (a person's own call is theirs). */
export function approvingAs(ctx: HubFnCtx): Asking {
  const run = ctx.request.run;
  const own = run.caller === run.user.id;
  return { actor: run.user.id, admin: run.user.role === 'admin', ...(own ? {} : { run: run.id }), ...(run.session === undefined ? {} : { session: run.session }) };
}

/** What the approval fn needs. */
export interface PlanApproveFnsDeps {
  readonly approval: () => PlanApproval;
  readonly tables: () => Pick<TableService, 'readAs'>;
  readonly services: () => Pick<HubServices, 'store' | 'resources'>;
}

/** Register `hub/ctx_plan_approve` and its undo. */
export function registerPlanApproveFns(fns: HubFns, deps: PlanApproveFnsDeps): void {
  fns.register(hub.fns.ctx_plan_approve, async (args, ctx) => {
    const actor = await deps.services().store.table('actors').get(ctx.request.run.user.id);
    const user = actor?.kind === 'user' ? UserView.parse(actor) : undefined;
    const reread: Reread | undefined = user === undefined ? undefined : (run: Run, signal) => deps.tables().readAs({ fn: run.fn, args: recordOf(run.args), ...(run.instance === undefined ? {} : { on: run.instance }) }, user, signal);
    try {
      const { result, undo } = await deps.approval().approve(PlanApproveArgs.parse(args), approvingAs(ctx), {
        run: ctx.request.run.id, signal: ctx.signal, reread,
      });
      ctx.undoWith(Json.parse(undo));
      return result;
    } catch (error) {
      if (error instanceof UniquenessUnavailable) throw new RunRefused(fnError('caller', error.message, PLAN_NOT_READY));
      throw error;
    }
  });
  fns.registerUndo(hub.fns.ctx_plan_approve, PLAN_APPROVE_UNDO, async (payload, undo) => {
    const parsed = PlanApproveUndo.parse(payload);
    const by = undo.info.user.id;
    await deps.services().resources.owners.undoRun(parsed.run, by);
    return deps.approval().undo(parsed, by);
  });
}

/** A run's args as a record (a read's args always are one). */
function recordOf(args: Run['args']): Record<string, Run['args']> {
  return typeof args === 'object' && args !== null && !Array.isArray(args) ? args : {};
}
