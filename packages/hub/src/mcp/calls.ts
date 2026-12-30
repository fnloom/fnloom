/**
 * One MCP tool call as a real run (`McpRunner`): a turn for the MCP's person, or for the person who signed in to the MCP
 * themselves (an extension's MCP sign-in, `sign-ins.ts`) (their limits, at interactive priority),
 * the run of the fn with that person as its actor and the MCP's actor as its caller (so policies, approvals, budgets,
 * the ledger and metrics all apply; the label of a session token or session secret it came with kept as the run's `via`), a wait bounded by `FNLOOM_HUB_MCP_ASK_TIMEOUT` while it needs approval and
 * `FNLOOM_HUB_MCP_RUN_TIMEOUT` in all, the run cancelled when the client goes away, and the outcome as an MCP result:
 * done is its value (structured when it is an object), refused input is an error the model can correct, a failure or
 * a cancel is an error. Each MCP may start `FNLOOM_HUB_MCP_RATE` calls a minute. A client that asks for progress (a
 * `progressToken`) hears the run's: its fraction or steps as `notifications/progress`, and that it waits for approval.
 */
import { errorResult, jsonResult, type McpCaller, type McpToolResult } from '@ayepi/mcp';
import type { PeopleRules } from '../access/people.ts';
import type { Logger } from '@ayepi/log';
import type { Limiter } from '@ayepi/rate';
import { mcpProgress, mcpSubjectLabel, mcpSubjectPerson, mintId, messageOf, problemLine, UserView, type ActorId, type HubMcp, type InputProblem, type InstanceName, type Json, type ProgressWire, type QualifiedName, type Run, type RunId, type RunStatus, type Turn } from '@fnloom/core';
import { userInfo } from '../api/web/access.ts';
import type { LimitResolver, RunService } from '../execution/index.ts';
import { timeInfo } from '../execution/time.ts';
import type { HubStore } from '../store/index.ts';
import type { EventBus } from '../bus.ts';
import type { McpEnv } from './env.ts';

/** What the runner uses. */
export interface McpRunnerDeps {
  readonly store: HubStore;
  readonly runs: () => Pick<RunService, 'start' | 'get' | 'cancel'>;
  readonly limits: () => Pick<LimitResolver, 'resolve'>;
  readonly rate: Limiter;
  readonly clock: () => number;
  readonly log: Logger;
  readonly settings: Pick<McpEnv, 'FNLOOM_HUB_MCP_ASK_TIMEOUT' | 'FNLOOM_HUB_MCP_RUN_TIMEOUT'>;
  /** Wait (tests make it instant); the default is a timer. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Where each call is told as the auditable event `mcp.call`, and where a run's progress is heard for a client that asks. */
  readonly bus?: Pick<EventBus, 'publish' | 'subscribe'>;
  /** One person or several: an MCP bound to someone the hub doesn't let in (a kept person on a one-person hub) runs nothing. */
  readonly people?: Pick<PeopleRules, 'maySignIn'>;
}

/** The text a model reads for refused input: each problem at its path. */
export function problemsText(run: Pick<Run, 'fn'>, problems: readonly InputProblem[]): string {
  const lines = problems.map((p) => `- ${problemLine(p)}`);
  return `The input for ${run.fn} was refused; fix it and call again:\n${lines.join('\n')}`;
}

/** A settled run as an MCP result. */
export function resultOf(run: Run): McpToolResult {
  const outcome = run.outcome;
  if (outcome === undefined) return errorResult(`${run.fn} did not finish.`);
  switch (outcome.status) {
    case 'done': return jsonResult(outcome.result);
    case 'invalid-input': return errorResult(problemsText(run, outcome.invalid.problems));
    case 'failed': return errorResult(outcome.error.message);
    case 'cancelled': return errorResult(`${run.fn} was cancelled.`);
    case 'paused': return errorResult(`${run.fn} was paused; it goes on later.`);
  }
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return; }
    const timer = setTimeout(() => { signal.removeEventListener('abort', done); resolve(); }, ms);
    function done(): void { clearTimeout(timer); resolve(); }
    signal.addEventListener('abort', done, { once: true });
  });
}

/** Runs MCP tool calls. */
export class McpRunner {
  readonly #deps: McpRunnerDeps & Required<Pick<McpRunnerDeps, 'sleep'>>;

  constructor(deps: McpRunnerDeps) {
    this.#deps = { ...deps, sleep: deps.sleep ?? wait };
  }

  /** Run `fn` with `args` for an MCP's client (on a fleet's instance `on`, when named) and answer with its outcome. */
  async call(mcp: HubMcp, fn: QualifiedName, args: Json, caller: McpCaller, signal: AbortSignal, on?: InstanceName): Promise<McpToolResult> {
    const { log, clock, bus } = this.#deps;
    // the session token's or session secret's label (a Claude session, `laptop`): kept on the run and told with the call
    const via = mcpSubjectLabel(caller.auth?.subject);
    const labelled = via === undefined ? {} : { label: via };
    // a person who signed in to the MCP themselves (an extension's MCP sign-in) runs as themselves; else the MCP's person
    const actor = mcpSubjectPerson(caller.auth?.subject) ?? mcp.user;
    const refused = (reason: string): void => { bus?.publish('mcp.call', { mcp: mcp.id, fn, actor, refused: reason, ...labelled }); };
    const rate = await this.#deps.rate.check(mcp.id, { now: clock() });
    if (!rate.allowed) {
      log.warn('mcp.call.refused', { mcp: mcp.id, fn, reason: 'rate' });
      refused('rate');
      return errorResult(`Too many calls on this MCP; try again in ${Math.ceil(rate.retryAfter / 1000)} s.`);
    }
    let turn: Turn;
    try {
      turn = await this.#turn(mcp, actor);
    } catch (error) {
      log.warn('mcp.call.refused', { mcp: mcp.id, fn, reason: messageOf(error) });
      refused(messageOf(error));
      return errorResult(messageOf(error));
    }
    let started: { run: RunId; settled: Promise<unknown> };
    try {
      started = await this.#deps.runs().start({
        fn, args, turn: turn.id, key: `mcp:${caller.session}`, actor, caller: mcp.actor, priority: turn.limits.priority, background: false, handlers: [],
        ...(on === undefined ? {} : { on }), ...(via === undefined ? {} : { via }),
      });
    } catch (error) {
      await this.#end(turn, 'failed');
      log.warn('mcp.call.refused', { mcp: mcp.id, fn, reason: messageOf(error) });
      refused(messageOf(error));
      return errorResult(messageOf(error));
    }
    log.info('mcp.call', { mcp: mcp.id, fn, run: started.run, label: caller.auth?.subject ?? 'secret', session: caller.session });
    bus?.publish('mcp.call', { mcp: mcp.id, fn, actor, run: started.run, ...labelled });
    await this.#store(turn, started.run);
    const stopHearing = await this.#hear(started.run, caller);
    const answer = await this.#await(mcp, actor, started.run, started.settled, signal);
    stopHearing();
    const run = await this.#deps.runs().get(started.run);
    await this.#end(turn, run?.status === 'done' ? 'done' : run?.status === 'cancelled' ? 'cancelled' : 'failed');
    if (answer !== undefined) return answer;
    return run === undefined ? errorResult(`The run of ${fn} is gone.`) : resultOf(run);
  }

  /**
   * Pass the run's progress to a client that asked for it (`caller.progress`): what it is now, then each update. Returns
   * the stop.
   */
  async #hear(run: RunId, caller: McpCaller): Promise<() => void> {
    const { progress } = caller;
    const bus = this.#deps.bus;
    if (progress === undefined || bus === undefined) return () => undefined;
    const report = (wire: ProgressWire | undefined, status?: RunStatus): void => {
      const now = mcpProgress(wire, status);
      if (now !== undefined) progress(now.progress, now.total, now.message);
    };
    const stop = bus.subscribe('run.update', ({ run: id, update }) => {
      if (id !== run) return;
      if (update.type === 'progress') report(update.progress);
      else if (update.type === 'status') report(undefined, update.status);
    });
    // what happened before the subscription: the run as it is now
    const current = await this.#deps.runs().get(run);
    report(current?.progress, current?.status);
    return stop;
  }

  /**
   * Wait for the run to settle; an answer of its own when the wait ends first (the client left, approval took too
   * long, or the call ran out of time), after cancelling the run.
   */
  async #await(mcp: HubMcp, actor: ActorId, run: RunId, settled: Promise<unknown>, signal: AbortSignal): Promise<McpToolResult | undefined> {
    const { settings, sleep } = this.#deps;
    const stop = new AbortController();
    const outcome = await new Promise<'settled' | 'gone' | 'unapproved' | 'timeout'>((resolve) => {
      settled.then(() => { resolve('settled'); }, () => { resolve('settled'); });
      if (signal.aborted) resolve('gone');
      else signal.addEventListener('abort', () => { resolve('gone'); }, { once: true });
      void sleep(settings.FNLOOM_HUB_MCP_ASK_TIMEOUT, stop.signal).then(async () => {
        if (!stop.signal.aborted && (await this.#deps.runs().get(run))?.status === 'awaiting-approval') resolve('unapproved');
      });
      void sleep(settings.FNLOOM_HUB_MCP_RUN_TIMEOUT, stop.signal).then(() => { if (!stop.signal.aborted) resolve('timeout'); });
    });
    stop.abort();
    if (outcome === 'settled') return undefined;
    await this.#deps.runs().cancel(run, actor);
    this.#deps.log.info('mcp.call.ended', { mcp: mcp.id, run, why: outcome });
    switch (outcome) {
      case 'gone': return errorResult('The call was cancelled by the client.');
      case 'unapproved': return errorResult('The call was not approved in time.');
      case 'timeout': return errorResult('The call took too long and was stopped.');
    }
  }

  /** A turn for one call, for the person it runs as (the MCP's, or one signed in themselves) with their limits. */
  async #turn(mcp: HubMcp, as: ActorId): Promise<Turn> {
    const { store, clock } = this.#deps;
    const actor = await store.table('actors').get(as);
    // a kept person on a hub for one person is let in nowhere, MCP calls included
    if (actor?.kind !== 'user' || actor.disabled || (this.#deps.people !== undefined && !(await this.#deps.people.maySignIn(actor.id)))) {
      throw new Error(as === mcp.user ? 'This MCP\'s person can no longer use the hub.' : 'You can no longer use this hub: ask an admin, then sign in to the MCP again.');
    }
    const user = await userInfo({ store }, UserView.parse(actor));
    const limits = await this.#deps.limits().resolve({ user, requested: 'interactive' });
    const now = clock();
    return store.table('turns').insert({
      id: mintId('turn'), actor: as, user, time: timeInfo(now, user.timeZone), status: 'running', limits, cost: 0, errors: { max: 1 }, createdAt: now,
    });
  }

  /** The turn's root run. */
  async #store(turn: Turn, root: RunId): Promise<void> {
    await this.#deps.store.table('turns').update(turn.id, { root });
  }

  /** The call ended: so did its turn. */
  async #end(turn: Turn, status: 'done' | 'failed' | 'cancelled'): Promise<void> {
    await this.#deps.store.table('turns').update(turn.id, { status, endedAt: this.#deps.clock() });
  }
}
