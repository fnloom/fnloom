/**
 * The executors that don't need the agent loop: a connected system (over its link), and the hub's own native fns
 * (registered here with typed implementations from the hub's contract refs).
 *
 * A system fn that declares validation hooks (`FnDecl.validate`) is checked by its system around the run: its input
 * before it starts (a refusal settles it `invalid-input` from `unavailable`, which the model reads as "not available
 * now"), its result after it is done (`retry` settles it `invalid-input` from `result` so the model tries again, up
 * to `FNLOOM_VALIDATE_RETRIES` times a turn; `stop` fails it `fatal`, which ends the turn with the reason).
 */
import { encodeValue, parseValue, type FnRef, type GinType } from '@fnloom/sdk';
import {
  splitName, type ActorId, type FnRecord, type InputProblem, type InvalidInput, type Json, type OutcomeWire, type ProgressReport, type QualifiedName, type Run, type RunId, type RunRequest, type UndoOutcome, type RunControlAction, type RunInfo, type Approver, type FnError, type UserInfo,
} from '@fnloom/core';
import type { SystemConnection } from '../link/index.ts';
import { causeOf, fnError, messageOf, RunRefused, RunStopped } from './errors.ts';
import type { ControlAnswer, ExecutionDeps, ExecutionJob, HubPreview, RunExecutor, UndoJob } from './ports.ts';

/** A run's system went away while it ran; the run is sent again when the system reconnects. */
export class SystemGone extends Error {
  override readonly name = 'SystemGone';

  constructor(system: string) {
    super(`system ${system} is not connected`);
  }
}

/** The code a run stopped by its fn's output hook fails with. */
export const OUTPUT_REFUSED = 'output-refused';

/** An input refusal as the run's outcome: the fn can't run now, and why. */
export function unavailable(reason: string): OutcomeWire {
  return { status: 'invalid-input', invalid: { source: 'unavailable', problems: [{ path: '', message: reason }] } };
}

/** A refused result as the run's outcome: the model is asked to try again. */
export function refusedResult(reason: string): OutcomeWire {
  return { status: 'invalid-input', invalid: { source: 'result', problems: [{ path: '', message: `The result was refused: ${reason.replace(/[.!?]+$/, '')}. Try again.` }] } };
}

/** How many refused results a turn keeps count of before the oldest counts are dropped. */
const RETRY_COUNTS_KEPT = 1_000;

/** Runs a run on the system that owns its kind, over that system's link. */
export class SystemExecutor implements RunExecutor {
  readonly #deps: Pick<ExecutionDeps, 'link' | 'settings'>;
  /** Refused results so far, by turn and fn. */
  readonly #refused = new Map<string, number>();

  constructor(deps: Pick<ExecutionDeps, 'link' | 'settings'>) {
    this.#deps = deps;
  }

  async execute(job: ExecutionJob, signal: AbortSignal): Promise<OutcomeWire> {
    const connection = this.#deps.link.connection(job.run.system, job.run.instance);
    if (connection === undefined) throw new SystemGone(job.run.system);
    const options = { signal: AbortSignal.any([signal, connection.signal]) };
    const hooks = job.fn.decl.validate;
    const { request } = job;
    try {
      // a resumed run was checked when it first started
      if (hooks?.input === true && request.resume === undefined) {
        const verdict = await connection.peer.call('validate', { phase: 'input', run: request.run, fn: request.fn, args: request.args }, options);
        if (!verdict.ok) return unavailable(verdict.reason);
      }
      const outcome = await connection.peer.call('run', request, options);
      if (hooks?.output !== true || outcome.status !== 'done') return outcome;
      return await this.#checkResult(connection, job, outcome, options);
    } catch (error) {
      if (connection.signal.aborted) throw new SystemGone(job.run.system);
      throw error;
    }
  }

  /** Ask the fn's output hook about a result: keep it, ask for another try (while tries are left), or stop. */
  async #checkResult(connection: SystemConnection, job: ExecutionJob, done: Extract<OutcomeWire, { status: 'done' }>, options: { signal: AbortSignal }): Promise<OutcomeWire> {
    const key = `${job.run.turn}|${job.run.fn}`;
    const refused = this.#refused.get(key) ?? 0;
    const { request } = job;
    const verdict = await connection.peer.call('validate', { phase: 'output', run: request.run, fn: request.fn, args: request.args, result: done.result, attempt: refused + 1 }, options);
    if (verdict.ok) {
      this.#refused.delete(key);
      return done;
    }
    const cost = done.cost === undefined ? {} : { cost: done.cost };
    const action = 'action' in verdict ? verdict.action : 'retry';
    if (action === 'retry' && refused < this.#deps.settings.execution.FNLOOM_VALIDATE_RETRIES) {
      if (this.#refused.size >= RETRY_COUNTS_KEPT) this.#refused.clear();
      this.#refused.set(key, refused + 1);
      // the fn ran: its effects keep their undo, so a refused try can still be taken back
      return { ...refusedResult(verdict.reason), ...(done.undo === undefined ? {} : { undo: done.undo }), ...cost };
    }
    this.#refused.delete(key);
    return { status: 'failed', error: fnError('fatal', verdict.reason, OUTPUT_REFUSED), ...(done.undo === undefined ? {} : { undo: done.undo }), ...cost };
  }

  async control(run: Run, action: RunControlAction): Promise<ControlAnswer> {
    const connection = this.#deps.link.connection(run.system, run.instance);
    if (connection === undefined) return { accepted: false, reason: `${run.system} is not connected` };
    const answer = await connection.peer.call('control', { run: run.id, action });
    return answer.reason === undefined ? { accepted: answer.accepted } : { accepted: answer.accepted, reason: answer.reason };
  }

  /** Tell the system to cancel the run; a system that doesn't answer is settled by the hub all the same. */
  async stop(run: Run): Promise<void> {
    await this.control(run, 'cancel');
  }

  async undo(job: UndoJob): Promise<UndoOutcome> {
    const { run, fn, info, payload } = job;
    const connection = this.#deps.link.connection(run.system, run.instance);
    if (connection === undefined) return { status: 'failed', error: fnError('retry', `${run.system} is not connected`, 'unavailable') };
    return connection.peer.call('undo', {
      run: info, fn: splitName(fn.name).local, kind: fn.decl.kind, payload, ...(fn.decl.payload === undefined ? {} : { fnPayload: fn.decl.payload }),
    });
  }
}

/**
 * A hub fn's args were well formed but wrong (a name that isn't one, nothing by that name): the caller's mistake,
 * which it can fix and retry. The run settles `invalid-input` with these problems, not `failed`.
 */
export class InvalidArgs extends Error {
  override readonly name = 'InvalidArgs';
  readonly invalid: InvalidInput;

  constructor(problems: string | readonly [InputProblem, ...InputProblem[]]) {
    const list: [InputProblem, ...InputProblem[]] = typeof problems === 'string' ? [{ path: '', message: problems }] : [...problems];
    super(list.map((p) => p.message).join('; '));
    this.invalid = { source: 'validation', problems: list };
  }
}

/** What a hub fn's implementation gets besides its args. */
export interface HubFnCtx {
  readonly request: RunRequest;
  /** The fn the run is of (a saved fn of one of the hub's kinds carries its payload in its declaration). */
  readonly fn?: FnRecord | undefined;
  readonly signal: AbortSignal;
  /**
   * Record how this run is undone (its fn must have an undo registered, `HubFns.registerUndo`); the last one wins. The
   * payload is checked against the fn's declared undo type when the run settles.
   */
  undoWith(payload: Json): void;
  /**
   * Report how far the run is, as a system's fn does (`ctx.progress`): a fraction with a line saying what it is doing.
   * The chat's run card shows it while the run goes on.
   */
  progress(report: ProgressReport): void;
}

/** What a hub fn's undo gets: the run being undone, as it ran. */
export interface HubUndoCtx {
  readonly run: Run;
  readonly info: RunInfo;
}

/** A hub fn's undo, erased to JSON in. */
type HubUndoImpl = (payload: Json, ctx: HubUndoCtx) => Promise<UndoOutcome>;

/** One hub fn implementation, erased to JSON in and out (its typed form is checked when it is registered). */
type HubFnImpl = (args: Json, ctx: HubFnCtx) => Promise<Json>;

/** Who a hub fn's args are checked for before anyone is asked: the run's person and the run. */
export interface HubFnAsker {
  readonly actor: ActorId;
  readonly run: RunId;
}

/**
 * What is wrong with a hub fn's args beyond their gin type (a record's value against the type it names), worked out
 * before the policies, so a wrong call is refused as invalid input and never put to a person.
 */
export type HubFnCheck<A> = (args: A, asker: HubFnAsker) => Promise<InputProblem[]>;

/**
 * The hub's own native fns (`hub/run_status`, `hub/search_fns`, …). Each module registers the fns it implements
 * against the hub contract's refs, so args and results are typed and checked with the contract's gin types.
 */
export class HubFns implements RunExecutor {
  readonly #impls = new Map<QualifiedName, HubFnImpl>();
  /** The hub's own kinds whose saved fns run here (`hub/records_query`), by kind. */
  readonly #kinds = new Map<string, (payload: Json, args: Json, ctx: HubFnCtx) => Promise<Json>>();
  readonly #checks = new Map<QualifiedName, HubFnCheck<Json>>();
  readonly #undos = new Map<QualifiedName, HubUndoImpl>();
  readonly #asks = new Map<QualifiedName, (args: Json) => Approver | 'allow' | undefined>();
  readonly #refusals = new Map<QualifiedName, (user: UserInfo) => FnError | undefined>();
  readonly #previews = new Map<QualifiedName, (run: Run, user: UserInfo) => Promise<HubPreview>>();
  /** Where hub fns' progress reports go (the run service, once it is built). */
  #progress: (run: RunId, report: ProgressReport) => void = () => undefined;

  /** Send hub fns' progress reports to the run service. */
  progressTo(sink: (run: RunId, report: ProgressReport) => Promise<void>): void {
    this.#progress = (run, report) => { void sink(run, report).catch(() => undefined); };
  }

  /**
   * Implement a hub fn. Its args arrive checked and in their plain form; its result is checked on the way out. A
   * `check` finds what the gin type can't say about the args, before the run is decided (`check` below).
   */
  register<A, R>(ref: FnRef<QualifiedName, A, R>, impl: (args: A, ctx: HubFnCtx) => Promise<R>, check?: HubFnCheck<A>): void {
    this.#impls.set(ref.name, async (args, ctx) => encodeValue(ref.returns, await impl(parseValue(ref.args, args), ctx)));
    if (check !== undefined) this.#checks.set(ref.name, (args, asker) => check(parseValue(ref.args, args), asker));
  }

  /**
   * Undo a hub fn's runs: the implementation records its payload with `ctx.undoWith`, and this gets it back, checked
   * against the fn's undo type, when a person undoes the run. A fn without one can't be undone.
   */
  registerUndo<U>(ref: { readonly name: QualifiedName }, type: GinType<U>, undo: (payload: U, ctx: HubUndoCtx) => Promise<UndoOutcome>): void {
    this.#undos.set(ref.name, (payload, ctx) => undo(parseValue(type, payload), ctx));
  }

  /**
   * A run's args as its fn's own check finds them, before anyone is asked: the problems, or undefined when they fit
   * (or the fn has no check). A check that can't decide leaves it to the run, which reports what it hits.
   */
  async check(run: Pick<Run, 'id' | 'fn' | 'args'>, actor: ActorId): Promise<InvalidInput | undefined> {
    const check = this.#checks.get(run.fn);
    if (check === undefined) return undefined;
    // args that don't parse were refused by the gin check before this; a check that throws leaves it to the run
    const problems = await Promise.resolve().then(() => check(run.args, { actor, run: run.id })).catch((): InputProblem[] => []);
    const [first, ...rest] = problems;
    return first === undefined ? undefined : { source: 'validation', problems: [first, ...rest] };
  }

  /**
   * Say who a hub fn's runs ask, from their args, when no policy says otherwise (`RunExecutor.asks`): `allow`, an
   * approver, or undefined for the policies' fallback.
   */
  registerAsks<A>(ref: FnRef<QualifiedName, A, unknown>, asks: (args: A) => Approver | 'allow' | undefined): void {
    this.#asks.set(ref.name, (args) => asks(parseValue(ref.args, args)));
  }

  asks(run: Pick<Run, 'fn' | 'args'>): Approver | 'allow' | undefined {
    const asks = this.#asks.get(run.fn);
    if (asks === undefined) return undefined;
    try {
      return asks(run.args);
    } catch {
      // args that don't parse were refused before this
      return undefined;
    }
  }

  /**
   * Refuse a hub fn's runs for a person before anyone is asked (`RunExecutor.refusal`): the error, or undefined to go
   * on. The hub fns extensions add use it for their capability and the admin rule.
   */
  registerRefusal(ref: { readonly name: QualifiedName }, refusal: (user: UserInfo) => FnError | undefined): void {
    this.#refusals.set(ref.name, refusal);
  }

  refusal(run: Pick<Run, 'fn'>, user: UserInfo): Promise<FnError | undefined> {
    return Promise.resolve(this.#refusals.get(run.fn)?.(user));
  }

  /**
   * Work out a hub fn's approval card (`RunExecutor.approvalPreview`): the fn declares `approval: { preview: true }`, and this
   * says what its run would do, with any choice the card offers (`ask`), or refuses the run.
   */
  registerPreview(ref: { readonly name: QualifiedName }, preview: (run: Run, user: UserInfo) => Promise<HubPreview>): void {
    this.#previews.set(ref.name, preview);
  }

  approvalPreview(run: Run, user: UserInfo): Promise<HubPreview | undefined> {
    const preview = this.#previews.get(run.fn);
    return preview === undefined ? Promise.resolve(undefined) : preview(run, user);
  }

  /**
   * Run the saved fns of one of the hub's own kinds (`hub/records_query`: a saved hub data query): each gets its fn's
   * payload and the run's args. A fn of the hub with its own implementation runs that instead.
   */
  registerKind(kind: QualifiedName, run: (payload: Json, args: Json, ctx: HubFnCtx) => Promise<Json>): void {
    this.#kinds.set(kind, run);
  }

  /** Whether a hub fn has an implementation. */
  has(fn: QualifiedName): boolean {
    return this.#impls.has(fn);
  }

  /** The implementation a run's fn has: its own, or its kind's (with its payload). */
  #implOf(job: ExecutionJob): HubFnImpl | undefined {
    const own = this.#impls.get(job.run.fn);
    if (own !== undefined) return own;
    const kind = this.#kinds.get(job.fn.decl.kind);
    const payload = job.fn.decl.payload;
    return kind === undefined || payload === undefined ? undefined : (args, ctx) => kind(payload, args, ctx);
  }

  async execute(job: ExecutionJob, signal: AbortSignal): Promise<OutcomeWire> {
    const impl = this.#implOf(job);
    if (impl === undefined) return { status: 'failed', error: fnError('fatal', `the hub has no implementation of ${job.run.fn}`, 'not-implemented') };
    let undo: Json | undefined;
    try {
      const result = await impl(job.request.args, { request: job.request, fn: job.fn, signal, undoWith: (payload) => { undo = payload; }, progress: (report) => { this.#progress(job.run.id, report); } });
      // an implementation that returns early when stopped (`run_wait`) still ends the way the stop asked
      if (signal.aborted && signal.reason instanceof RunStopped) throw signal.reason;
      return { status: 'done', result, ...(undo === undefined || !this.#undos.has(job.run.fn) ? {} : { undo }) };
    } catch (error) {
      if (signal.aborted && signal.reason instanceof RunStopped) throw signal.reason;
      if (error instanceof InvalidArgs) return { status: 'invalid-input', invalid: error.invalid };
      // a hub fn that refuses with its own error (a taken name, say) fails with that error's class and code
      const refused = causeOf(error, RunRefused);
      if (refused !== undefined) return { status: 'failed', error: refused.error };
      return { status: 'failed', error: fnError('caller', messageOf(error)) };
    }
  }

  /** Hub fns stop through their signal, which the run service aborts. */
  control(): Promise<ControlAnswer> {
    return Promise.resolve({ accepted: true });
  }

  /** Hub fns stop through their signal, which the run service aborts; one that ignores it is settled all the same. */
  stop(): Promise<void> {
    return Promise.resolve();
  }

  /** Undo a hub fn's run with its registered undo; one without is gone. */
  undo(job: UndoJob): Promise<UndoOutcome> {
    const undo = this.#undos.get(job.run.fn);
    return undo === undefined ? Promise.resolve({ status: 'gone' }) : undo(job.payload, { run: job.run, info: job.info });
  }
}
