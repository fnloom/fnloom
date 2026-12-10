/**
 * Run deadlines, enforced by the hub. A run may take until the earlier of its turn's time budget running out
 * (`turn.createdAt + limits.turn.time`, plus the time its calls waited for a person, `Turn.waited`) and its fn's own timeout from when this attempt started. Systems are told the
 * deadline in the run request and the SDK stops a fn there itself, but the hub doesn't rely on it: when a deadline
 * passes the hub stops the run (its executor ends the work) and settles it as failed with code `timeout`. A fn that
 * ran past its own timeout may be tried again (`retry`); a turn whose time is spent can't give more (`fatal`).
 */
import { durationWords, limitHit, SUBAGENT_FN, type FnError, type FnRecord, type Run, type RunId, type Turn } from '@fnloom/core';
import { fnError } from './errors.ts';

/** What ends a run's time: its turn's time budget, its fn's own timeout, or (a `hub/subagent` call) the longest wait for one. */
export type DeadlineBy = 'turn' | 'fn' | 'subagent';

/**
 * How long a `hub/subagent` call may wait for its subagent: as long as the subagent works. The subagent has its own
 * time (its turn's, with no ceiling unless an admin set one), which a person may raise while it works, so the call
 * isn't held to its caller's turn or to any fixed wait: it may outlive the turn (it goes on in the background when
 * the caller's turn ends, and reports back) and ends when its subagent does. Its timer is armed in steps
 * (`TIMER_STEP_MAX`) and never fires in practice.
 */
export const SUBAGENT_WAIT_MAX = Number.MAX_SAFE_INTEGER;

/** The longest one `setTimeout` waits (a longer delay fires at once): a far deadline is armed in steps of this. */
export const TIMER_STEP_MAX = 2_147_483_647;

/** When a run's time runs out, and what sets it. */
export interface RunDeadline {
  readonly at: number;
  readonly by: DeadlineBy;
}

/**
 * The deadline of an attempt that starts at `start`: the turn's (its time budget from when it began, or from when a
 * person last continued it), or the fn's timeout from `start` when that is sooner.
 */
export function runDeadline(start: number, turn: Pick<Turn, 'createdAt' | 'continuedAt' | 'limits' | 'waited'>, fn: Pick<FnRecord, 'decl' | 'name'>): RunDeadline {
  if (fn.name === SUBAGENT_FN) return { at: SUBAGENT_WAIT_MAX, by: 'subagent' };
  // time spent waiting for a person (approvals, questions) doesn't count: the turn's clock paused meanwhile
  const turnAt = (turn.continuedAt ?? turn.createdAt) + turn.limits.turn.time + (turn.waited ?? 0);
  const timeout = fn.decl.limits.timeout;
  return timeout !== undefined && start + timeout < turnAt ? { at: start + timeout, by: 'fn' } : { at: turnAt, by: 'turn' };
}

/**
 * The error a run settles with when its deadline passes, with the limit it hit (`FnError.limit`). A subagent's agent
 * run is named as the subagent (`subagent`: its chat's title), never as the agent fn it runs (`hub/chat`).
 */
export function deadlineError(
  deadline: RunDeadline, run: Pick<Run, 'fn' | 'id'> & Partial<Pick<Run, 'kind'>>, turn: Pick<Turn, 'limits' | 'id' | 'session' | 'parentTurn'>, fn: Pick<FnRecord, 'decl'>, subagent?: string,
): FnError {
  switch (deadline.by) {
    case 'fn': {
      const timeout = fn.decl.limits.timeout ?? 0;
      return {
        ...fnError('retry', `${run.fn} took longer than its ${durationWords(timeout)} limit and was stopped.`, 'timeout'),
        limit: limitHit('fn-timeout', timeout, { fn: run.fn, where: { place: 'agent', run: run.id } }),
      };
    }
    case 'subagent':
      return {
        ...fnError('fatal', `${run.fn} waited ${durationWords(SUBAGENT_WAIT_MAX)} for its subagent and was stopped.`, 'timeout'),
        limit: limitHit('subagent-time', SUBAGENT_WAIT_MAX, { fn: run.fn, where: { place: 'subagent', run: run.id } }),
      };
    case 'turn': {
      const time = turn.limits.turn.time;
      const where = { turn: turn.id, ...(turn.session === undefined ? {} : { session: turn.session }) };
      const from = turn.limits.turnFrom === undefined ? {} : { from: turn.limits.turnFrom.time };
      if (turn.parentTurn !== undefined) {
        const name = subagent === undefined || subagent === '' ? 'The subagent' : `The subagent "${subagent}"`;
        return {
          ...fnError('fatal', `${name} ran out of its time limit (${durationWords(time)})${run.kind === 'hub/llm' ? ' and was stopped' : `, so ${run.fn} was stopped`}.`, 'timeout'),
          limit: limitHit('subagent-time', time, { ...(run.kind === 'hub/llm' ? {} : { fn: run.fn }), where: { place: 'subagent', run: run.id, ...where }, ...from }),
        };
      }
      // the chat's own agent is the turn itself: it is never named by its fn
      const what = run.kind === 'hub/llm' ? 'This turn ran out of its time limit (' + durationWords(time) + ') and was stopped.' : `The turn ran out of its time limit (${durationWords(time)}), so its ${run.fn} call was stopped.`;
      return {
        ...fnError('fatal', what, 'timeout'),
        limit: limitHit('turn-time', time, { fn: run.fn, where: { place: 'turn', ...where }, ...from }),
      };
    }
  }
}

/** One timer per run, fired at its deadline. Arming a run again replaces its timer. */
export class DeadlineTimers {
  readonly #timers = new Map<RunId, ReturnType<typeof setTimeout>>();
  readonly #clock: () => number;

  constructor(clock: () => number) {
    this.#clock = clock;
  }

  /** Call `expire` once the clock reaches `at` (at once when it already has). */
  arm(run: RunId, at: number, expire: () => void): void {
    this.disarm(run);
    const wait = Math.max(0, at - this.#clock());
    // a deadline further off than one timer can wait is armed again from where the first step ends
    const timer = setTimeout(() => {
      this.#timers.delete(run);
      if (at - this.#clock() > 0 && wait > TIMER_STEP_MAX) { this.arm(run, at, expire); return; }
      expire();
    }, Math.min(wait, TIMER_STEP_MAX));
    timer.unref();
    this.#timers.set(run, timer);
  }

  /** Whether a run has a timer armed. */
  armed(run: RunId): boolean {
    return this.#timers.has(run);
  }

  disarm(run: RunId): void {
    const timer = this.#timers.get(run);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.#timers.delete(run);
  }

  /** Disarm every timer (the hub is stopping). */
  clear(): void {
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
  }
}
