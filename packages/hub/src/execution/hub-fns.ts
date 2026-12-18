/**
 * The hub fns about runs, implemented by the execution module against the hub contract: `hub/run_status` (where a
 * run is, with its progress or result) and `hub/run_wait` (wait for a run, such as one moved to the background).
 *
 * A run that went to the background reports back by itself (`<background-result>`), so checking on one again and again
 * only burns the turn: each agent run may check on one still-running run a few times (`RUN_CHECKS`), and is told after
 * that to stop and hand over, rather than looping until its step limit.
 */
import { hub, type FnErrorType, type Infer } from '@fnloom/sdk';
import { compact, isSettled, Json, RunId, type FnError, type Run } from '@fnloom/core';
import type { HubFns, HubFnCtx } from './executors.ts';
import type { HubRunService } from './runs.ts';

/** How many times one agent run may check on (`run_status`, `run_wait`) one run that is still going, in a turn. */
export const RUN_CHECKS = 3;
/** How many (caller, run) check counts are kept before the oldest are forgotten. */
const CHECKS_KEPT = 2_000;

/** A failure as the hub contract's gin type holds it (absent fields left out, not `undefined`). */
function errorOf(error: FnError): Infer<typeof FnErrorType> {
  return compact({ class: error.class, message: error.message, code: error.code, data: error.data });
}

/** A run as `run_status` and `run_wait` report it: how far it is while it goes on, its result or error once it ended. */
function report(run: Run) {
  const outcome = run.outcome;
  return {
    status: run.status,
    ...(run.progress === undefined || isSettled(run.status) ? {} : { progress: Json.parse(run.progress) }),
    ...(outcome?.status === 'done' ? { result: outcome.result } : {}),
    ...(outcome?.status === 'failed' ? { error: errorOf(outcome.error) } : {}),
  };
}

/** Find a run by the id the model wrote, or say there is none. */
async function find(runs: Pick<HubRunService, 'get'>, id: string): Promise<Run> {
  const parsed = RunId.safeParse(id);
  const run = parsed.success ? await runs.get(parsed.data) : undefined;
  if (run === undefined) throw new Error(`There is no run ${id}.`);
  return run;
}

/** What a still-running run's check says, so the model hands over instead of checking again. */
function stillRunning(run: Run, checks: number): string {
  const left = RUN_CHECKS - checks;
  const where = run.background ? 'It keeps running in the background' : 'It keeps running';
  return `${where}: don't check on it again. When it finishes, its result comes to you by itself as a <background-result> message, and the person sees it in the chat. Tell the person what is still running and end your turn${left > 0 ? '' : ' now'}.`;
}

/** Why a check past `RUN_CHECKS` is refused. */
function refusal(id: string): string {
  return `Not checked: you have checked on ${id} ${String(RUN_CHECKS)} times in this turn and it is still running. Stop checking on it: it keeps running in the background, and when it finishes its result comes to you by itself as a <background-result> message (the person sees it in the chat too). Tell the person what is still running and end your turn now.`;
}

/** Register the run fns on the hub's fn executor. */
export function registerRunFns(fns: HubFns, runs: Pick<HubRunService, 'get' | 'waitSettled'>): void {
  /** Checks so far of a still-running run, by the agent run (else the turn) that made them and the run checked. */
  const checks = new Map<string, number>();
  const checked = (ctx: HubFnCtx, run: Run): number => {
    const key = `${ctx.request.run.parent ?? ctx.request.run.turn}|${run.id}`;
    const count = (checks.get(key) ?? 0) + 1;
    checks.delete(key);
    checks.set(key, count);
    while (checks.size > CHECKS_KEPT) { const oldest = checks.keys().next().value; if (oldest === undefined) break; checks.delete(oldest); }
    if (count > RUN_CHECKS) throw new Error(refusal(run.id));
    return count;
  };

  fns.register(hub.fns.run_status, async (args, ctx) => {
    const run = await find(runs, args.run);
    if (isSettled(run.status)) return report(run);
    const count = checked(ctx, run);
    return { ...report(run), note: stillRunning(run, count) };
  });

  fns.register(hub.fns.run_wait, async (args, ctx) => {
    const run = await find(runs, args.run);
    if (isSettled(run.status)) return report(run);
    const count = checked(ctx, run);
    const timeout = Math.max(0, Math.min(args.timeout ?? ctx.request.budget.time, ctx.request.budget.time));
    let timer: ReturnType<typeof setTimeout> | undefined;
    // the run's end alone ends the wait: going to the background, progress and a result it updates while it runs don't
    await Promise.race([
      runs.waitSettled(run.id),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, timeout); }),
      new Promise<void>((resolve) => { ctx.signal.addEventListener('abort', () => { resolve(); }, { once: true }); }),
    ]);
    clearTimeout(timer);
    const now = await find(runs, args.run);
    return isSettled(now.status) ? report(now) : { ...report(now), note: stillRunning(now, count) };
  });
}
