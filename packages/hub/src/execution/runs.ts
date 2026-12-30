/**
 * Runs: every call of a fn, from an agent's tool call, a person's `!`, or a run's child call. A run is checked (the fn
 * exists, is available and is a declared dep of its caller) and recorded; when its args don't fit (or its caller found
 * them unusable, as JSON that didn't parse) it settles at once as `invalid-input`, which the caller hears and may
 * retry. Otherwise it is put through the policies (it may wait for approval), queued at its priority, executed by the right executor (the system that owns its kind, the
 * hub's own fns, or the agent loop), and settled exactly once. Everything about it is in the store, so the fn tree of
 * a turn is a query away, and every change is published on the bus as a `run.update`.
 *
 * A child call has a key within its parent. Calling again with a key that already has a run gets that run back, so a
 * resumed fn that repeats its calls in order gets finished results instead of running them twice. Cancel, pause and
 * resume go as far as the run allows (`allowed`). Undo hands the run's undo payload back to its executor.
 */
import {
  ARGS_CHECK_KEY_PREFIX, clip, compact, CONCISE_LIMITS, FN_MODES, type ArgRepair, type GinCheck, INVALID_INPUT_CODE, isSettled, isUnsettled, MAIN_INSTANCE, mintId, problemLine, splitName, SystemName, type ActorId, type AllowedOperations, type FnRecord, type Json, type OutcomeWire, type ProgressReport,
  type ProgressWire, type ResumeWire, type Run, type RunId, type RunInfo, type RunRequest, type RunSettled, type RunStatus, type RunText, type RunUpdate,
  type Session, type Turn, type TurnId, type UndoOutcome, type Usd, type RunControlAction, type FnError, type InputProblem, type InvalidInput, type Compact,
  flagsVerdict, proposalSubjectOf, type CompareFork, type SessionId, type ApprovalPreview, type ProposalAsk, type Approver, type PreviewPart, type SensitivityFlag, type InstanceName, type ProposedRun, type ProposeRun, type UserInfo, type UserConnection, QualifiedName, qualify,
  SUBAGENT_FN, SUBAGENT_KEY, subagentAllows, subagentRefusal, limitHit, type LimitHit, type Approval,
} from '@fnloom/core';
import { reject as refuseAnswer } from '@ayepi/core';
import { askAgain, editOffer, lockedChanged } from './edits.ts';
import type { ApprovalEditor, EditRecheck } from './policies.ts';
import { HUB_SYSTEM, systemAvailability } from '../catalog/availability.ts';
import { installCard } from '../link/install.ts';
import { agentNames } from '../catalog/injections.ts';
import { DeadlineTimers, deadlineError, runDeadline, type RunDeadline } from './deadlines.ts';
import { fnError, HubStopping, messageOf, noAccount, notConnected, ResultUpdateRefused, RunRefused, RunStopped, RunTimedOut } from './errors.ts';
import { allRows, rows } from '../store/rows.ts';
import type { HubTable } from '../store/index.ts';
import { SystemGone } from './executors.ts';
import { AGENT_KIND, RUN_TREE_MAX, type Ledger, type LimitResolver, type PolicyEngine, type RunInput, type RunService, type StopOptions } from './index.ts';
import type { ControlAnswer, ExecutionDeps, RunCosts, RunEvents, RunExecutor, RunSettler } from './ports.ts';
import type { ExecutionQueues } from './queues.ts';
import { runTags, tag } from './queue-tags.ts';
import { defaultPlace, timeInfo } from './time.ts';
import { RunWording } from './wording.ts';
import type { ActionMessages } from './action-messages.ts';
import type { FnModeGate, ModeVerdict } from '../fns/index.ts';
import { fnMode } from '../link/review-summary.ts';
import type { AccessScope } from '../access/index.ts';
import type { StreamMask } from '../vault/guard.ts';

/**
 * Whether a run is the chat's own (`RunInfo.inChat`): a chat turn's agent or a fn it called directly, on a session, not
 * in the background (not a nested agent's own calls, a background run or an MCP call, which has no session). A person
 * watches it when they also have the session open (`RunInfo.watched`).
 */
export function chatOwn(run: Pick<Run, 'session' | 'background'>, parent: Pick<Run, 'parent'> | undefined): boolean {
  return run.session !== undefined && !run.background && parent?.parent === undefined;
}

/** Whether a run is a subagent's own agent: the agent run `hub/subagent` started (its turn is the subagent's own). */
export function isSubagentAgent(run: Pick<Run, 'kind' | 'key' | 'parent'>): boolean {
  return run.kind === AGENT_KIND && run.parent !== undefined && run.key === SUBAGENT_KEY;
}

/** Why a signal aborted, as an error. */
function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error(`stopped: ${String(reason)}`);
}

/** `work`, or the stop reason as soon as `signal` aborts, whichever comes first. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    // stopped before it began (a shutdown while the run's request was made): the work still ends, and its failure is
    // nobody's to hear, so it isn't left as an unhandled rejection
    work.catch(() => undefined);
    return Promise.reject(abortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => { reject(abortError(signal)); };
    signal.addEventListener('abort', stop, { once: true });
    work.then(
      (value) => { signal.removeEventListener('abort', stop); resolve(value); },
      (error: unknown) => { signal.removeEventListener('abort', stop); reject(error instanceof Error ? error : new Error(String(error))); },
    );
  });
}

/**
 * The problems of args that don't fit a fn's args (its signature's `check`), as refused input (`schema`), each at its
 * dotted path with `@aeye/schema`'s words for it, a few at most; none when they fit.
 */
export function invalidArgs(checked: GinCheck<unknown>): InvalidInput | undefined {
  if (checked.ok) return undefined;
  const [first, ...rest] = checked.problems.slice(0, CONCISE_LIMITS.max).map((problem): InputProblem => ({ path: problem.path, message: clip(problem.message, CONCISE_LIMITS.chars) }));
  return { source: 'schema', problems: first === undefined ? [{ path: '', message: clip(checked.message, CONCISE_LIMITS.chars) }] : [first, ...rest] };
}

/**
 * What a check repaired in args, found by comparing them as sent with the value it decoded: a string where the decoded
 * value has an object or a list is an object or list sent as a string holding its JSON (`json-string`), at its dotted
 * path. None when the args were taken as sent.
 */
export function repairsOf(sent: unknown, decoded: unknown, path: readonly string[] = []): ArgRepair[] {
  if (sent === decoded) return [];
  if (typeof sent === 'string' && typeof decoded === 'object' && decoded !== null) return [{ path: path.join('.'), repair: 'json-string' }];
  if (Array.isArray(sent) && Array.isArray(decoded)) return sent.flatMap((item: unknown, at) => repairsOf(item, decoded[at], [...path, String(at)]));
  if (isRecord(sent) && isRecord(decoded)) return Object.entries(sent).flatMap(([key, value]) => (key in decoded ? repairsOf(value, decoded[key], [...path, key]) : []));
  return [];
}

/** Whether a value is a JSON object (not null, not a list). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Repairs at the same path as one already noted are noted once. */
function mergedRepairs(...lists: ReadonlyArray<readonly ArgRepair[]>): ArgRepair[] {
  const seen = new Set<string>();
  return lists.flat().filter((repair) => !seen.has(repair.path) && (seen.add(repair.path), true));
}

/** Which executor runs a run. */
export type ExecutorKind = 'system' | 'hub' | 'agent';

/** A `status` update, with the run's words for its new phase when it has one. */
function statusUpdate(status: RunStatus, text: RunText | undefined): RunUpdate {
  return { type: 'status', status, ...(text === undefined ? {} : { text }) };
}

/** Refused input as an error's JSON data: compacted, its block too. */
function invalidData(invalid: InvalidInput): Compact<Omit<InvalidInput, 'blocked'>> & { blocked?: Compact<NonNullable<InvalidInput['blocked']>> } {
  const { blocked, ...rest } = invalid;
  return { ...compact(rest), ...(blocked === undefined ? {} : { blocked: compact(blocked) }) };
}

/** How a caller hears about a settled run. */
export function settledOf(outcome: OutcomeWire | undefined, run: RunId): RunSettled {
  if (outcome === undefined) return { status: 'background', run };
  switch (outcome.status) {
    case 'done': return { status: 'done', result: outcome.result };
    // a code caller hears refused input as a caller error carrying the problems; agents read the run's own status
    case 'invalid-input': return { status: 'failed', error: { class: 'caller', code: INVALID_INPUT_CODE, message: outcome.invalid.problems.map(problemLine).join('; '), data: invalidData(outcome.invalid) } };
    case 'failed': return { status: 'failed', error: outcome.error };
    case 'cancelled': return outcome.error === undefined ? { status: 'cancelled' } : { status: 'cancelled', error: outcome.error };
    case 'paused': return { status: 'background', run };
  }
}

/** The system that executes a fn: its own for native fns, else the system that defines its kind. */
export function executingSystem(fn: FnRecord): string {
  return fn.decl.kind === 'native' ? fn.system : splitName(fn.decl.kind).system;
}

/** The executor kind for a fn. */
export function executorKind(fn: FnRecord): ExecutorKind {
  if (fn.decl.kind === AGENT_KIND) return 'agent';
  return executingSystem(fn) === HUB_SYSTEM ? 'hub' : 'system';
}

/** A run's progress after one report: a fraction replaces the last; a step's status joins the others. */
export function mergeProgress(current: ProgressWire | undefined, report: ProgressReport): ProgressWire {
  if ('fraction' in report) return report.message === undefined ? { fraction: report.fraction } : { fraction: report.fraction, message: report.message };
  const steps = current !== undefined && 'steps' in current ? current.steps : {};
  return { steps: { ...steps, [report.step]: report.detail === undefined ? { status: report.status } : { status: report.status, detail: report.detail } } };
}

/**
 * The handlers a caller can answer for a fn: all of them when a person answers (a run they started, or one an agent
 * called on their behalf), else those the calling run named.
 */
export function suppliedHandlers(fn: FnRecord, parent: Run | undefined, named: readonly string[]): string[] {
  return parent === undefined || parent.kind === AGENT_KIND ? Object.keys(fn.decl.handlers) : named.filter((name) => name in fn.decl.handlers);
}

/** The key prefix of a run a system proposed (`propose`), apart from the keys of the calls it makes. */
export const PROPOSED_KEY = 'propose:';

/** The error code of a run a hub restart stopped while it waited on an agent it did not pick up again. */
export const INTERRUPTED_CODE = 'interrupted';

/** The error code of an agent call refused for nesting too deep (`FNLOOM_AGENT_MAX_DEPTH`, or its own `selfCalls`). */
export const AGENT_DEPTH = 'agent-depth';

/** How many copies of itself an agent fn lets sit above a run of it: its payload's `selfCalls`, 0 when absent. */
export function selfCallsOf(fn: Pick<FnRecord, 'decl'>): number {
  const payload = fn.decl.payload;
  const value = typeof payload === 'object' && payload !== null && !Array.isArray(payload) ? payload['selfCalls'] : undefined;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

/** How many runs up a call's tree a policy's `via` is looked for. */
const MAX_VIA_DEPTH = 32;

/** How soon before a run settles a wait of its may have ended and still be what stopped it. */
const RECENT_WAIT = 5_000;

/** Most ancestors one cost increment names (a deep tree goes in several, inside the same transaction). */
const CHARGE_CHUNK = 200;
/** The runs table, as a transaction's store gives it. */
type RunsTable = HubTable<'runs'>;

/**
 * A system's preview of a run that asks, as the hub keeps it: the card (with a choice it offers, and a standing rule of
 * the person's that covers the call), or how the run settles instead.
 */
type PreviewOutcome = { preview: ApprovalPreview; ask?: ProposalAsk; standing?: string } | { refused: OutcomeWire };

/** The error code of a call a fn's args check may not make (not a declared check dep, or not a `read` fn). */
export const CHECK_CALL_CODE = 'check-call';
/** The error code of a run a policy denied or its approver declined. */
export const DECLINED_CODE = 'denied';

/** Build 6: the hub fn whose runs hold the model calls a system makes outside its own runs (`systemWork`). */
export const SYSTEM_CALLS_FN: QualifiedName = 'hub/system_calls';

/**
 * Secrets in a run's args (`boot/admin-secrets.ts`): the args of a fn that carries secret values (a system's config,
 * a provider's keys) are sealed before the run is stored, so its row, its approval and anything shown from them hold
 * none in plain text; the executor gets them unsealed, and they are removed once the run settles.
 */
export interface RunArgSecrets {
  /**
   * The args to store for a new run: each secret value sealed (in a secret named for the run), anything else as given;
   * `invalid` when the caller wrote a `{ $secret }` reference of its own, which is refused (never revealed).
   */
  seal(input: { readonly run: RunId; readonly fn: QualifiedName; readonly args: Json; readonly owner: ActorId }): Promise<{ args: Json; invalid?: InvalidInput }>;
  /** A run's args as its executor gets them: the secrets sealed for this run revealed. */
  unseal(run: Pick<Run, 'id' | 'fn' | 'args'>): Promise<Json>;
  /** Remove the secrets sealed for a settled run. */
  release(run: Pick<Run, 'id' | 'fn' | 'args'>): Promise<void>;
}

/** A promise with its resolver. */
interface Waiter {
  readonly promise: Promise<RunSettled>;
  readonly resolve: (settled: RunSettled) => void;
}

function waiter(): Waiter {
  let resolve: (settled: RunSettled) => void = () => undefined;
  const promise = new Promise<RunSettled>((r) => { resolve = r; });
  return { promise, resolve };
}

/** What the run service uses besides the other modules. */
export interface RunServiceDeps extends ExecutionDeps {
  readonly policies: Pick<PolicyEngine, 'decide' | 'propose' | 'expire'>;
  readonly ledger: Pick<Ledger, 'remaining'>;
  /** The limits of a turn the hub makes for a run a system proposed outside any run. */
  readonly limits: Pick<LimitResolver, 'resolve'>;
  readonly queues: Pick<ExecutionQueues, 'enqueueRun' | 'cancelRun' | 'cancelQueued' | 'slot'>;
}


/** The run service on the hub store and the run queue. */
export class HubRunService implements RunService, RunSettler, RunEvents, RunCosts, ApprovalEditor {
  readonly #deps: RunServiceDeps;
  readonly #executors = new Map<ExecutorKind, RunExecutor>();
  readonly #waiters = new Map<RunId, Waiter>();
  /** Who waits for a run to end, whether or not it went to the background (`waitSettled`, `hub/run_wait`). */
  readonly #settleWaiters = new Map<RunId, Waiter>();
  readonly #jobs = new Map<RunId, string>();
  readonly #running = new Map<RunId, AbortController>();
  readonly #handlers = new Map<RunId, readonly string[]>();
  readonly #resumes = new Map<RunId, ResumeWire['reason']>();
  /** Restarted runs and the agent runs they waited on, until they call them again (`#awaitReattach`). */
  readonly #reattach = new Map<RunId, Set<RunId>>();
  readonly #settling = new Set<RunId>();
  /** The update of each run's saved result under way (`updateResult`), so the next waits for it. */
  readonly #resultUpdates = new Map<RunId, Promise<void>>();
  /** Runs a queue job is handling now, so a second job for the same run (a resend, a redelivery) stands aside. */
  readonly #executing = new Set<RunId>();
  /** Runs waiting for their system to connect again, and since when (`FNLOOM_RUN_SYSTEM_WAIT`). */
  readonly #gone = new Map<RunId, number>();
  /** Runs made while their system was away, each with its fn and its next look (`#awaitAdmission`). */
  readonly #admitting = new Map<RunId, { readonly fn: QualifiedName; readonly look: () => void; readonly stop: () => void }>();
  readonly #listeners = new Set<(run: Run, settled: RunSettled) => void>();
  /** Each streaming run's mask, so a secret value split across deltas is masked whole (`stream`). */
  readonly #streams = new Map<RunId, { readonly text: StreamMask; readonly reasoning: StreamMask }>();
  readonly #wording: RunWording;
  /** A timer per started run, at its deadline (`deadlines.ts`). */
  readonly #deadlines: DeadlineTimers;
  /** What a chat's fn mode lets its agent run (the fns module sets it at start). */
  #gate: FnModeGate | undefined;
  /** Seals the secrets in the args of the fns that carry them (boot sets it with the admin fns). */
  #argSecrets: RunArgSecrets | undefined;
  /**
   * Runs whose args their system is checking now (`check`: their calls must be the check's declared read deps), and
   * the calls made under them until each settles (`under`: their calls must read). Neither ever waits for approval.
   */
  readonly #checking = new Map<RunId, 'check' | 'under'>();
  /** Runs the chat's mode let go ahead without asking, with why, until they settle (`modeAllowed`). */
  readonly #modeAllowed = new Map<RunId, string>();
  /**
   * Phase 1 item 7b: waiting for a person doesn't use up a turn's time. Each open wait (an approval, or a question a
   * running call asked) with its run and the turns it pauses (its own and those above it: a subagent's waits pause the
   * turn that started it too); each paused turn since when, and by which waits; the runs whose turn deadline is held.
   */
  readonly #waits = new Map<string, { readonly run: RunId; readonly fn: QualifiedName; readonly turns: readonly TurnId[]; readonly since: number }>();
  readonly #paused = new Map<TurnId, { readonly since: number; readonly waits: Set<string> }>();
  readonly #armedTurn = new Map<RunId, TurnId>();
  readonly #held = new Map<RunId, TurnId>();
  /** The last wait for a person each run had, and when it ended: a run stopped right as its wait ended says so. */
  readonly #lastWait = new Map<RunId, { readonly fn: QualifiedName; readonly waited: number; readonly at: number }>();

  constructor(deps: RunServiceDeps) {
    this.#deps = deps;
    this.#wording = new RunWording(deps.catalog, { store: deps.store, bus: deps.bus });
    this.#deadlines = new DeadlineTimers(deps.clock);
    // a waiting run looks again when its fn's availability changes: a system that connects is written connected (and
    // `system.status` sends its runs) before the catalog works out what that makes available (`catalog.changed`)
    deps.bus.subscribe('catalog.changed', ({ fns }) => {
      const changed = new Set(fns.map((record) => record.name));
      for (const waiting of this.#admitting.values()) { if (changed.has(waiting.fn)) waiting.look(); }
    });
    deps.bus.subscribe('approval', ({ approval }) => {
      if (approval.status === 'pending') return;
      void this.#approved(approval.run, approval.status === 'approved', approval.decisions.at(-1)).catch((error: unknown) => {
        deps.log.error('run.approval-failed', { run: approval.run, error: messageOf(error) });
      });
    });
  }

  gateWith(gate: FnModeGate): void {
    this.#gate = gate;
  }

  /** Seal the secrets in run args with this from now on, removing a run's once it settles. */
  sealArgsWith(secrets: RunArgSecrets): void {
    this.#argSecrets = secrets;
    this.onSettled((run) => {
      void secrets.release(run).catch((error: unknown) => { this.#deps.log.error('run.arg-secrets.release-failed', { run: run.id, error: messageOf(error) }); });
    });
  }

  /** Word outside actions' runs (MCP tools) with the words a model writes for them (`action-messages.ts`). */
  wordWith(actions: ActionMessages): void {
    this.#wording.use(actions);
  }

  /** Set the executor for one kind of target. */
  use(kind: ExecutorKind, executor: RunExecutor): void {
    this.#executors.set(kind, executor);
  }

  async start(given: RunInput): Promise<{ run: RunId; settled: Promise<RunSettled> }> {
    const { catalog, store, clock } = this.#deps;
    let input = given;
    const fn = await catalog.fn(input.fn);
    if (fn === undefined) throw new RunRefused(fnError('caller', `There is no fn ${input.fn}.`, 'not-found'));
    // a call its caller already refused because the fn is blocked (held, off, offline, an account to connect) is still
    // kept, settled invalid-input at once and never run, so the chat sees what blocked it (`InvalidInput.blocked`)
    const blockedCall = input.invalid?.blocked !== undefined;
    if (fn.disabled && !blockedCall) throw new RunRefused(fnError('caller', `${input.fn} is turned off.`, 'disabled'));
    // an admin's test call (and what it calls) runs on an installed system, which offers nothing else yet
    const test = input.test === true || (input.parent !== undefined && (await store.table('runs').get(input.parent))?.test === true);
    // a call made while its system is coming back (the hub restarting, the system reconnecting) waits for it, queued,
    // like a run whose system went away (`#admitWhenConnected`); anything else unavailable is refused at once
    const refusal = fn.available === true ? undefined : fnError('retry', `${input.fn} is unavailable: ${fn.available.detail}`, 'unavailable');
    const away = refusal !== undefined && !blockedCall && await this.#systemAway(fn);
    if (refusal !== undefined && !blockedCall && !away && !(test && await this.#testable(fn))) throw new RunRefused(refusal);
    const turn = await store.table('turns').get(input.turn);
    if (turn === undefined) throw new RunRefused(fnError('fatal', `There is no turn ${input.turn}.`, 'not-found'));
    // a fn the turn's person may not see is as good as missing to them; a per-person fn needs a connection to act as
    const access = await this.#deps.access.scope(turn.user.id);
    if (!access.seesFn(fn)) throw new RunRefused(fnError('caller', `There is no fn ${input.fn}.`, 'not-found'));
    // the args checked against the fn's (its signature's `check`, every caller's): an object or list sent as a string
    // holding its JSON is read as that JSON, and the run says so, with what the caller repaired already (a model's call
    // core decoded); input already refused is not checked (a blocked fn's signature may not even resolve, its kind gone)
    const argsCheck = input.invalid === undefined ? (await catalog.signature(fn.name)).check(input.args) : undefined;
    const found = argsCheck?.ok === true ? repairsOf(input.args, argsCheck.value) : [];
    const repairs = mergedRepairs(input.repairs ?? [], found);
    // the args as the check read them: repaired, and without the nulls that mean "not given"
    if (argsCheck?.ok === true && argsCheck.value !== input.args) input = { ...input, args: argsCheck.value };
    if (repairs.length > 0) {
      this.#deps.log.info('run.args-repaired', { fn: fn.name, turn: input.turn, repairs: repairs.map((repair) => `${repair.path || '(args)'}: ${repair.repair}`) });
    }
    // the vault: a secret value in the args (a code fn passing what it read) is stored and sent only as its placeholder;
    // a placeholder naming an entry the person may not use, or a fn whose needs have no value for them, is refused
    // before anything is asked or run
    const vault = this.#deps.vault;
    if (vault !== undefined && !blockedCall) {
      const masked = vault.guard.maskValue(input.args, 'run');
      if (masked.hits.length > 0) input = { ...input, args: masked.value };
      // a placeholder turns into a value only in a system (the api system's send): a call of one is where the person's
      // right to use it is checked; the hub's own fns and agents only carry it as text (a prompt that names it)
      const problem = executorKind(fn) === 'system' ? await vault.callProblem(input.args, turn.user.id, fn.name) : undefined;
      if (problem !== undefined) throw new RunRefused(fnError('caller', problem, 'vault'));
      const missing = await vault.unavailable(fn, turn.user.id);
      if (missing !== undefined) throw new RunRefused(fnError('retry', missing, 'unavailable'));
    }
    // a call that leaves its key arg out for a fn it names (`FnConnectKey.fn`: make_api changing an api fn) acts through
    // that fn's own key, set as the arg, when the person sees that fn and it is the same system's
    const keyed = fn.decl.connectKey;
    const callArgs = input.args;
    if (typeof keyed === 'object' && keyed.fn !== undefined && callArgs !== null && typeof callArgs === 'object' && !Array.isArray(callArgs) && callArgs[keyed.arg] === undefined) {
      const named = QualifiedName.safeParse(callArgs[keyed.fn]);
      const other = named.success ? await catalog.fn(named.data) : undefined;
      const key = other?.decl.connectKey;
      if (other !== undefined && other.system === fn.system && access.seesFn(other) && typeof key === 'string') input = { ...input, args: { ...callArgs, [keyed.arg]: key } };
    }
    const connection = access.connection(fn, input.args);
    if (connection?.state === 'missing' && !blockedCall) throw new RunRefused(fnError('retry', `${input.fn} acts as you: connect your account on the ${connection.page} page first.`, 'unavailable'));
    if (connection?.state === 'no-account' && !blockedCall) throw new RunRefused(noAccount(input.fn, connection));
    // a call through a key that signs in, with no connection to it, could only fail in the run: refused before any
    // approval is asked for it
    const unconnected = connection === undefined && !blockedCall ? await this.#deps.connections.unconnected(fn, input.args) : undefined;
    if (unconnected !== undefined) throw new RunRefused(notConnected(unconnected));
    const parent = input.parent === undefined ? undefined : await store.table('runs').get(input.parent);
    if (input.parent !== undefined && parent === undefined) throw new RunRefused(fnError('fatal', `There is no parent run ${input.parent}.`, 'not-found'));
    if (parent !== undefined) {
      const existing = await this.#child(parent.id, input.key);
      if (existing !== undefined) {
        // a run sent again after a restart replays its calls: one made again with its key picks up the same child
        this.#reattach.get(parent.id)?.delete(existing.id);
        return { run: existing.id, settled: this.#waitFor(existing) };
      }
      await this.#checkDep(parent, fn);
      // a subagent's own calls keep to its fn lists, whatever its prompt offered it (`core/subagent.ts`)
      if (!blockedCall) await this.#checkSubagentFn(parent, fn);
      // an agent called under other agents: within the hub's nesting limit, and itself only as often as it allows
      if (fn.decl.kind === AGENT_KIND) await this.#checkAgentDepth(parent, fn);
    }
    // a call made while its parent's args are checked (or under such a call) only reads, and never waits for anyone
    const checking = parent === undefined ? undefined : this.#checking.get(parent.id);
    if (parent !== undefined && checking !== undefined) await this.#checkCall(parent, fn, checking);
    // a call made to check args never waits for anyone, so it can't wait for its system either
    if (away && checking !== undefined) throw new RunRefused(refusal);
    // a check's call that comes once the hub stopped waiting for it (its deadline passed) is never run unchecked
    if (parent !== undefined && checking === undefined && input.key.startsWith(ARGS_CHECK_KEY_PREFIX)) {
      throw new RunRefused(fnError('caller', `${parent.fn}'s args check is over, so its calls are no longer taken.`, CHECK_CALL_CODE));
    }
    const handlers = suppliedHandlers(fn, parent, input.handlers);
    const missing = Object.entries(fn.decl.handlers).filter(([name, decl]) => decl.required && !handlers.includes(name)).map(([name]) => name);
    if (missing.length > 0) throw new RunRefused(fnError('fatal', `${fn.name} needs its caller to answer ${missing.join(', ')}, which this caller can't.`, 'needs-handlers'));
    // input already refused is not checked again (a blocked fn's signature may not even resolve, its kind gone)
    const checked = input.invalid ?? (argsCheck === undefined ? undefined : invalidArgs(argsCheck));
    const system = SystemName.parse(executingSystem(fn));
    // the one place a system's run is given its instance: a fleet with no clear pick is refused input the caller can fix
    // a system's own run forwarding to another instance of its fleet (`on`, set by its code, not by an agent): the
    // instance it found holds what the call is about, as a resource URI would (`link/router.ts`)
    const parentFn = parent === undefined || input.on === undefined ? undefined : await catalog.fn(parent.fn);
    const fromFleet = parentFn !== undefined && executorKind(parentFn) === 'system' && executingSystem(parentFn) === system;
    const routed = checked === undefined && executorKind(fn) === 'system'
      ? await this.#deps.instances.route({ system, args: input.args, on: input.on, session: input.session, routing: fn.decl.routing, ...(fromFleet ? { fromFleet } : {}) })
      : undefined;
    const refused = checked ?? (routed !== undefined && 'invalid' in routed ? routed.invalid : undefined);
    const instance = routed !== undefined && 'instance' in routed ? routed.instance.instance : undefined;

    const id = mintId('run', this.#deps.random);
    // secrets in the args never rest in plain text: the row, its approval and its views hold them sealed
    const sealing = this.#argSecrets === undefined ? { args: input.args } : await this.#argSecrets.seal({ run: id, fn: fn.name, args: input.args, owner: input.actor });
    const { args } = sealing;
    // a hub fn's own check (a record's value against its type) runs on the args as given, before anyone is asked
    const early = refused ?? sealing.invalid ?? await this.#executors.get(executorKind(fn))?.check?.({ id, fn: fn.name, args: input.args }, turn.user.id);
    const { operations } = fn.decl;
    const run: Run = {
      id,
      fn: fn.name,
      fnVersion: fn.version,
      kind: fn.decl.kind,
      system,
      ...(instance === undefined ? {} : { instance }),
      root: parent?.root ?? id,
      turn: input.turn,
      ...(input.session === undefined ? {} : { session: input.session }),
      ...(parent === undefined ? {} : { parent: parent.id }),
      key: input.key,
      actor: input.actor,
      caller: input.caller,
      ...(input.via === undefined ? {} : { via: input.via }),
      ...(connection?.state === 'ready' ? { connection: connection.connection.id } : {}),
      ...(input.llmCall === undefined ? {} : { llmCall: input.llmCall }),
      ...(input.toolCallId === undefined ? {} : { toolCallId: input.toolCallId }),
      args,
      ...(repairs.length === 0 ? {} : { repairs: [...repairs] }),
      ...(test ? { test: true } : {}),
      status: 'queued',
      ...(away ? { awaitingSystem: true } : {}),
      allowed: { cancel: operations.cancel, pause: operations.pause, background: operations.background },
      cost: 0,
      totalCost: 0,
      priority: input.priority,
      background: false,
      attempt: 1,
      errors: [],
      stateChanges: [],
      createdAt: clock(),
    };
    const text = await this.#wording.text(run, { status: 'queued' }, fn);
    await store.table('runs').insert(this.#hosted(text === undefined ? run : { ...run, text }));
    this.#handlers.set(id, handlers);
    const settled = this.#waitFor(run);
    this.#publish(run, statusUpdate('queued', text));
    this.#wording.after(run, text);
    this.#deps.log.info('run.created', { run: id, fn: fn.name, turn: input.turn, parent: input.parent ?? null, key: input.key });
    // what a call under an args check calls is held to the same rules, until it settles
    if (checking !== undefined) this.#underCheck(id, settled);

    // what follows asks the system (its args check, the files it would touch, a preview) and then the policies, so a
    // run made while its system is away does it once the system connects
    const admit = async (): Promise<boolean> => this.#admit({ input, fn, run, turn, parent, checking, early, args, connection });
    if (away) {
      this.#deps.log.info('run.awaiting-system', { run: id, fn: fn.name, system });
      this.#awaitAdmission(run, fn, test, admit);
      if (input.background) await this.background(id);
      return { run: id, settled };
    }
    if (await admit() && input.background) await this.background(id);
    return { run: id, settled };
  }

  /** Whether a fn is unavailable only because its system, which has connected before, isn't connected now. */
  async #systemAway(fn: FnRecord): Promise<boolean> {
    if (fn.available === true || fn.available.unavailable !== 'system-disconnected') return false;
    const record = await this.#deps.store.table('systems').get(SystemName.parse(executingSystem(fn)));
    return record?.status === 'disconnected';
  }

  /**
   * Whether a waiting run's fn is still held only by its system: away, or just back and connected while the catalog
   * hasn't yet worked out that its fns are available again (it does that after `system.status`, then says so with
   * `catalog.changed`).
   */
  async #systemComing(fn: FnRecord): Promise<boolean> {
    if (fn.available === true || fn.available.unavailable !== 'system-disconnected') return false;
    const record = await this.#deps.store.table('systems').get(SystemName.parse(executingSystem(fn)));
    return record?.status === 'disconnected' || record?.status === 'connected';
  }

  /**
   * A run made while its system was away (`awaitingSystem`) waits queued, and goes ahead (`admit`) as soon as its fn
   * is available again: it looks when the system connects (`resend`), when the fn's availability changes
   * (`catalog.changed`, which follows the connect) and every `FNLOOM_RUN_SYSTEM_RECHECK`. Once it has waited
   * `FNLOOM_RUN_SYSTEM_WAIT` it fails with "<system> isn't connected" (`not-connected`), as a run whose system went
   * away does. A fn blocked by something else once its system is back is refused then. Its call to a system whose
   * store is still opening is held until the store is ready (`StoreService.hold`).
   */
  #awaitAdmission(run: Run, fn: FnRecord, test: boolean, admit: () => Promise<boolean>): void {
    const { clock, log, settings, catalog } = this.#deps;
    const { FNLOOM_RUN_SYSTEM_WAIT: wait, FNLOOM_RUN_SYSTEM_RECHECK: recheck } = settings.execution;
    const since = clock();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let busy = false;
    // `again`: a look asked for while one is under way (the connect's, then the catalog's) runs once that one is done
    const state = { stopped: false, again: false };
    const look = async (): Promise<void> => {
      if (state.stopped) return;
      if (busy) { state.again = true; return; }
      busy = true;
      try {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        const row = await this.#deps.store.table('runs').get(run.id);
        if (row?.status !== 'queued' || row.awaitingSystem !== true) { this.#admitting.delete(run.id); return; }
        const now = await catalog.fn(fn.name);
        const ready = now !== undefined && (now.available === true || (test && await this.#testable(now)));
        if (ready) {
          this.#admitting.delete(run.id);
          await this.#deps.store.table('runs').update(run.id, { awaitingSystem: false });
          log.info('run.system-back', { run: run.id, system: run.system, waited: clock() - since });
          await admit();
          return;
        }
        if (now === undefined || !await this.#systemComing(now)) {
          this.#admitting.delete(run.id);
          const detail = now === undefined ? 'it no longer exists' : now.available === true ? 'it is installed and waits for an admin to review it' : now.available.detail;
          await this.settle(run.id, { status: 'failed', error: fnError('caller', `${fn.name} is unavailable: ${detail}`, 'unavailable') });
          return;
        }
        const waited = clock() - since;
        if (waited >= wait) {
          this.#admitting.delete(run.id);
          log.warn('run.system-not-connected', { run: run.id, system: run.system, waited });
          await this.settle(run.id, { status: 'failed', error: fnError('caller', `${run.system} isn't connected, so ${run.fn} couldn't run. Try again once it is back.`, 'not-connected') });
          return;
        }
        // a look after a stop returns at once, so a timer set while one was under way does nothing
        timer = setTimeout(() => { void look(); }, Math.max(1, Math.min(recheck, wait - waited)));
        timer.unref();
      } catch (error) {
        this.#admitting.delete(run.id);
        log.error('run.admit-failed', { run: run.id, error: messageOf(error) });
        await this.settle(run.id, { status: 'failed', error: fnError('retry', messageOf(error), 'executor') }).catch(() => undefined);
      } finally {
        busy = false;
        if (state.again) {
          state.again = false;
          if (this.#admitting.has(run.id)) void look();
        }
      }
    };
    this.#admitting.set(run.id, { fn: fn.name, look: () => { void look(); }, stop: () => { state.stopped = true; if (timer !== undefined) clearTimeout(timer); } });
    void look();
  }

  /**
   * The rest of a run's start, once its system can be asked: its args check, the files it would touch, the chat's fn
   * mode, then the policies (run now, wait for approval, or refuse). False when that settled it.
   */
  async #admit(at: {
    readonly input: RunInput; readonly fn: FnRecord; readonly run: Run; readonly turn: Turn; readonly parent: Run | undefined;
    readonly checking: 'check' | 'under' | undefined; readonly early: InvalidInput | undefined; readonly args: Json;
    readonly connection: ReturnType<AccessScope['connection']>;
  }): Promise<boolean> {
    const { input, fn, run, turn, parent, checking, early, args, connection } = at;
    const { id } = run;
    // a fn that checks its own args (`FnDecl.check`) does so once the run exists, before anyone is asked
    const invalid = early ?? await this.#argsCheck(run, fn, turn.user);
    if (invalid !== undefined) {
      // refused input never reaches the policies or the fn: the caller hears the problems and may try again
      this.#deps.log.info('run.invalid-input', { run: id, fn: fn.name, source: invalid.source, problems: invalid.problems.length });
      await this.settle(id, { status: 'invalid-input', invalid });
      return false;
    }
    // a run its executor won't take for this person fails here, before anyone is asked to approve it
    const refusal = await this.#executors.get(executorKind(fn))?.refusal?.({ fn: fn.name, args: run.args }, turn.user);
    if (refusal !== undefined) {
      this.#deps.log.info('run.refused', { run: id, fn: fn.name, code: refusal.code ?? null });
      await this.settle(id, { status: 'failed', error: refusal });
      return false;
    }
    // a fn that touches files says first which sensitive ones the call would touch: a refusal stops it here
    const flagged = fn.decl.flags === true ? await this.#flags(run, fn, turn.user) : { flags: [] };
    if ('refused' in flagged) {
      await this.settle(id, flagged.refused);
      return false;
    }
    const sensitive = flagsVerdict(flagged.flags);
    if (sensitive.effect === 'refuse') {
      this.#deps.log.info('run.flags-refused', { run: id, fn: fn.name, flags: flagged.flags.length });
      await this.settle(id, { status: 'invalid-input', invalid: { source: 'validation', problems: [{ path: '', message: sensitive.reason }] } });
      return false;
    }
    // a chat's fn mode stands in front of the policies for the calls its agent makes
    const mode = await this.#mode(run, fn, parent, flagged.flags);
    if (mode.effect === 'refuse') {
      await this.settle(id, { status: 'failed', error: fnError('caller', mode.reason, 'chat-mode') });
      return false;
    }
    // the preview is asked for only when an approval is made; a refusal settles the run with the system's reason
    const previewed: { refused?: OutcomeWire; ask?: ProposalAsk } = {};
    // Full access lets a call go ahead without asking, the sensitive files it touches included (a refusing rule stopped
    // it above); so does auto mode's model, which was shown those files and judged the secret used, not exposed
    const modeAllows = mode.effect === 'allow';
    if (mode.effect === 'allow') this.#modeAllowed.set(id, mode.reason);
    // "Run again" of a call the person approved is approved by pressing it, when nothing about it changed (Phase 1 item 4)
    const rerun = input.rerunOf === undefined ? undefined : await this.#rerun(input.rerunOf, run, fn, turn.user.id, flagged.flags);
    if (rerun?.approved === true) this.#modeAllowed.set(id, `the person pressed Run again on ${input.rerunOf ?? ''}`);
    const asksSensitive = sensitive.effect === 'ask' && !modeAllows && rerun?.approved !== true;
    // the flags lead the card of a call that touches sensitive files, before what the system or auto mode says; a mode
    // that let the call through to a card anyway says why (a ceiling approves nothing, auto's model wants you to decide)
    const flagParts: PreviewPart[] = asksSensitive ? [{ type: 'flags', flags: flagged.flags }] : [];
    const modeParts: PreviewPart[] = [
      ...(mode.effect === 'ask' ? [{ type: 'text' as const, text: mode.reason }] : mode.effect === 'pass' && mode.note !== undefined ? [{ type: 'text' as const, text: mode.note }] : []),
      ...(rerun?.note === undefined ? [] : [{ type: 'text' as const, text: rerun.note }]),
    ];
    const asked: ApprovalPreview | undefined = flagParts.length > 0
      ? { title: `${fn.name} touches sensitive files`, parts: [...flagParts, ...modeParts], irreversible: false }
      : mode.effect === 'ask' ? { title: `Auto mode asks you about ${fn.name}`, parts: modeParts, irreversible: false }
        : modeParts.length > 0 ? { title: `Allow ${fn.name}?`, parts: modeParts, irreversible: false } : undefined;
    // the system's answer, asked for once: a fn with a standing rule reads it before the card is made
    let previewAnswer: Promise<PreviewOutcome> | undefined;
    const answerOnce = (): Promise<PreviewOutcome> => (previewAnswer ??= this.#preview(run, fn, turn.user, connection?.state === 'ready' ? connection.connection : undefined, chatOwn(run, parent)));
    // never when the chat's mode asks the person about this call
    const standing = fn.decl.approval?.preview === true && fn.decl.approval.standing === true && mode.effect !== 'ask'
      ? async (): Promise<string | undefined> => {
        const answer = await answerOnce();
        if (!('preview' in answer) || answer.standing === undefined) return undefined;
        this.#modeAllowed.set(id, answer.standing);
        return answer.standing;
      }
      : undefined;
    const preview = fn.decl.approval?.preview === true
      ? async (): Promise<ApprovalPreview | undefined> => {
        const answer = await answerOnce();
        if ('preview' in answer) {
          if (answer.ask !== undefined) previewed.ask = answer.ask;
          return { ...answer.preview, parts: [...flagParts, ...modeParts, ...answer.preview.parts] };
        }
        previewed.refused = answer.refused;
        return undefined;
      }
      : asked === undefined ? undefined : () => Promise.resolve(asked);
    // a fn whose asking depends on its args says who it asks, unless a policy says otherwise (`RunExecutor.asks`)
    const asks = this.#executors.get(executorKind(fn))?.asks?.({ fn: fn.name, args: input.args });
    const decision = await this.#deps.policies.decide({
      fn: fn.name, actor: input.actor, turnUser: turn.user.id, args, run: id, caller: input.caller, ...(await this.#approvalSession(input.session)),
      ...(asks === 'allow' ? { autoAllowed: true } : asks === undefined ? {} : { ask: asks }),
      ...(preview === undefined ? {} : { preview, form: () => previewed.ask }),
      ...(standing === undefined ? {} : { standing }),
      ...(asksSensitive ? { sensitive: true } : {}),
      ...(mode.effect === 'ask' ? { ask: { by: 'turn-user' } } : {}),
      ...(mode.effect === 'allow' ? { autoAllowed: true } : {}),
      ...(rerun?.approved === true ? { rerunApproved: true } : {}),
      timeLeft: this.#timeLeft(turn),
      ...(await this.#withinParent(fn, parent) ? { withinParent: true } : {}),
      // an A/B compare's variant (its session is a fork): what would change something asks in each variant
      ...(await this.#variantOf(input.session)),
      // the fns of the runs this call is made under, for policies that match by caller (`FnMatch.via`)
      ...(parent === undefined ? {} : { via: await this.#via(parent) }),
      // a per-person fn its person keeps on 'ask first' waits for the connection's owner
      ...(connection?.state === 'ready' && connection.option.ask ? { ask: connection.connection.owner === turn.user.id ? { by: 'turn-user' } : { by: 'actor', actor: connection.connection.owner } } : {}),
      ...(checking === undefined || parent === undefined ? {} : { noAsk: `${fn.name} would wait for approval, and a call made to check ${parent.fn}'s args can't wait for anyone.` }),
    });
    if (previewed.refused !== undefined) {
      await this.settle(id, previewed.refused);
    } else if (decision.effect === 'deny') {
      await this.settle(id, { status: 'failed', error: fnError('caller', `Not allowed: ${decision.reason}`, DECLINED_CODE) });
    } else if (decision.effect === 'ask') {
      await this.#moveTo(run, { status: 'awaiting-approval' }, fn);
      await this.personWaitStarted(id, `approval:${id}`);
    } else {
      this.#enqueue(run);
    }
    return true;
  }

  /**
   * Whether a "Run again" is approved by pressing it: the earlier run is of the same fn and fn version, with the same
   * args, and the same person approved it on a card that listed the same sensitive files (or none). Otherwise the card
   * says what is the same as before and what changed.
   */
  async #rerun(of: RunId, run: Run, fn: FnRecord, person: ActorId, flags: readonly SensitivityFlag[]): Promise<{ approved: boolean; note?: string }> {
    const { store, log } = this.#deps;
    const before = await store.table('runs').get(of);
    if (before?.fn !== fn.name) return { approved: false };
    const approvals = await allRows(store.table('approvals'), { where: { run: of, status: 'approved' } });
    const approval = approvals.find((a) => a.decisions.at(-1)?.by === person);
    const seen = (approval?.preview?.parts ?? []).flatMap((part) => (part.type === 'flags' ? part.flags : []));
    const changed = [
      ...(before.fnVersion === run.fnVersion ? [] : ['the fn was updated']),
      ...(stableJson(before.args) === stableJson(run.args) ? [] : ['its args are different']),
      ...(sameFlags(seen, flags) ? [] : ['it touches other sensitive files']),
    ];
    if (approval !== undefined && changed.length === 0) {
      log.info('run.rerun-approved', { run: run.id, of, approval: approval.id });
      return { approved: true };
    }
    const note = approval === undefined
      ? 'Run again of an earlier call that you didn\'t approve on a card, so it asks you now.'
      : `Run again: the same as the call you approved before, except that ${changed.join(' and ')}.`;
    return { approved: false, note };
  }

  /**
   * An approval answered with the call's args edited, checked again as a new call (`ApprovalEditor`, `edits.ts`): the
   * args against the fn's type and the args it locks; sealed secrets (a `{ $secret }` the person wrote is refused); the
   * account it acts as (an edit may not switch it); the executor's and the fn's own checks; the sensitive files it
   * touches; the chat's fn mode; a fresh preview from its system; and the policies, worked out without making an
   * approval. Anything that refuses the changed call refuses the answer (422, the card stays); otherwise the args to store
   * and the card the changed call has, with `asked` when it needs a fresh look (`askAgain`). The run keeps its instance.
   */
  async recheckEdit(at: { readonly approval: Approval; readonly run: Run }, sent: Json): Promise<EditRecheck> {
    const { approval, run } = at;
    const { catalog, store } = this.#deps;
    const refused = (code: string, message: string): never => { throw refuseAnswer(422, code, message); };
    const fn = await catalog.fn(run.fn);
    const offer = fn === undefined ? undefined : editOffer(fn, approval, run.args);
    if (fn === undefined || offer === undefined) throw refuseAnswer(409, 'EDIT_NOT_ALLOWED', 'This call can\'t be changed before it runs: approve or decline it as it is.');
    const turn = await store.table('turns').get(run.turn);
    if (turn === undefined) throw refuseAnswer(409, 'EDIT_NOT_ALLOWED', `There is no turn ${run.turn}.`);
    const checked = (await catalog.signature(fn.name)).check(sent);
    const invalid = invalidArgs(checked);
    if (!checked.ok || invalid !== undefined) return refused('ARGS_INVALID', (invalid?.problems ?? []).map(problemLine).join('; ') || 'The changed args don\'t fit.');
    let args: Json = checked.value;
    const locked = lockedChanged(run.args, args, offer.locked ?? []);
    if (locked.length > 0) refused('ARGS_LOCKED', `${fn.name} doesn't let ${locked.join(', ')} be changed.`);
    if (stableJson(args) === stableJson(run.args)) return { same: true };
    // a secret value the person typed is kept only as its placeholder, as a caller's is
    const vault = this.#deps.vault;
    if (vault !== undefined) {
      const masked = vault.guard.maskValue(args, 'run');
      if (masked.hits.length > 0) args = masked.value;
      const problem = executorKind(fn) === 'system' ? await vault.callProblem(args, turn.user.id, fn.name) : undefined;
      if (problem !== undefined) refused('EDIT_REFUSED', problem);
    }
    if (this.#argSecrets !== undefined) {
      const sealing = await this.#argSecrets.seal({ run: run.id, fn: fn.name, args, owner: run.actor });
      if (sealing.invalid !== undefined) refused('ARGS_INVALID', sealing.invalid.problems.map(problemLine).join('; '));
      args = sealing.args;
    }
    // the run acts as the account it was given; a change that would pick another is a different call
    const access = await this.#deps.access.scope(turn.user.id);
    const connection = access.connection(fn, args);
    if ((connection?.state === 'ready' ? connection.connection.id : undefined) !== run.connection) refused('EDIT_MOVES', 'The changed call would act as another account: ask for that call instead.');
    const edited: Run = { ...run, args };
    const early = await this.#executors.get(executorKind(fn))?.check?.({ id: run.id, fn: fn.name, args }, turn.user.id) ?? await this.#argsCheck(edited, fn, turn.user);
    if (early !== undefined) refused('ARGS_INVALID', early.problems.map(problemLine).join('; '));
    const refusal = await this.#executors.get(executorKind(fn))?.refusal?.({ fn: fn.name, args }, turn.user);
    if (refusal !== undefined) refused('EDIT_REFUSED', refusal.message);
    const flagged = fn.decl.flags === true ? await this.#flags(edited, fn, turn.user) : { flags: [] };
    if ('refused' in flagged) return refused('EDIT_REFUSED', outcomeWords(flagged.refused));
    const sensitive = flagsVerdict(flagged.flags);
    if (sensitive.effect === 'refuse') refused('EDIT_REFUSED', sensitive.reason);
    const parent = run.parent === undefined ? undefined : await store.table('runs').get(run.parent);
    const mode = await this.#mode(edited, fn, parent, flagged.flags);
    if (mode.effect === 'refuse') refused('EDIT_REFUSED', mode.reason);
    const asksSensitive = sensitive.effect === 'ask' && mode.effect !== 'allow';
    const flagParts: PreviewPart[] = asksSensitive ? [{ type: 'flags', flags: flagged.flags }] : [];
    const modeParts: PreviewPart[] = mode.effect === 'ask' ? [{ type: 'text', text: mode.reason }] : mode.effect === 'pass' && mode.note !== undefined ? [{ type: 'text', text: mode.note }] : [];
    let preview: ApprovalPreview | undefined;
    if (fn.decl.approval?.preview === true) {
      const answer = await this.#preview(edited, fn, turn.user, run.connection === undefined || connection?.state !== 'ready' ? undefined : connection.connection, chatOwn(run, parent));
      if (!('preview' in answer)) return refused('EDIT_REFUSED', outcomeWords(answer.refused));
      // a card that asks its own question takes no other change
      if (answer.ask !== undefined) throw refuseAnswer(409, 'EDIT_NOT_ALLOWED', 'The changed call asks its own question: decline it and ask for that call instead.');
      preview = { ...answer.preview, parts: [...flagParts, ...modeParts, ...answer.preview.parts] };
    } else if (flagParts.length > 0) {
      preview = { title: `${fn.name} touches sensitive files`, parts: [...flagParts, ...modeParts], irreversible: false };
    } else if (mode.effect === 'ask') {
      preview = { title: `Auto mode asks you about ${fn.name}`, parts: modeParts, irreversible: false };
    }
    const asks = this.#executors.get(executorKind(fn))?.asks?.({ fn: fn.name, args });
    const decision = await this.#deps.policies.decide({
      fn: fn.name, actor: run.actor, turnUser: turn.user.id, args, run: run.id, caller: run.caller, ...(await this.#approvalSession(run.session)),
      ...(asks === 'allow' ? { autoAllowed: true } : asks === undefined ? {} : { ask: asks }),
      ...(preview === undefined ? {} : { preview: () => Promise.resolve(preview) }),
      ...(asksSensitive ? { sensitive: true } : {}),
      ...(mode.effect === 'ask' ? { ask: { by: 'turn-user' } } : {}),
      ...(mode.effect === 'allow' ? { autoAllowed: true } : {}),
      ...(await this.#withinParent(fn, parent) ? { withinParent: true } : {}),
      ...(await this.#variantOf(run.session)),
      ...(parent === undefined ? {} : { via: await this.#via(parent) }),
      ...(connection?.state === 'ready' && connection.option.ask ? { ask: connection.connection.owner === turn.user.id ? { by: 'turn-user' } : { by: 'actor', actor: connection.connection.owner } } : {}),
      probe: true,
    });
    if (decision.effect === 'deny') refused('EDIT_REFUSED', `Not allowed as changed: ${decision.reason}`);
    // allowed outright: the approver who answered stays the one who decided it
    const after = decision.effect === 'ask' ? { approver: decision.approval.approver, preview: decision.approval.preview } : { approver: approval.approver, preview };
    const asked = askAgain(approval, after);
    this.#deps.log.info('run.edit-checked', { run: run.id, fn: fn.name, asked: asked ?? null });
    return { args, approver: after.approver, preview: after.preview, ...(asked === undefined ? {} : { asked }) };
  }

  /** The fns of a run and the runs above it, nearest first (what a policy's `via` is matched against). */
  async #via(parent: Run): Promise<QualifiedName[]> {
    const fns: QualifiedName[] = [];
    let run: Run | undefined = parent;
    // a tree is shallow; the bound only guards against a broken parent chain
    for (let depth = 0; run !== undefined && depth < MAX_VIA_DEPTH; depth++) {
      fns.push(run.fn);
      run = run.parent === undefined ? undefined : await this.#deps.store.table('runs').get(run.parent);
    }
    return fns;
  }

  /**
   * The chat a run's approvals belong to: its own session, or for a subagent's the chat it was started from, so the
   * person sees them there and a "this chat" answer given there counts for its subagents too.
   */
  async #approvalSession(session: SessionId | undefined): Promise<{ session?: SessionId; subagent?: { session: SessionId; title: string; run: RunId } }> {
    if (session === undefined) return {};
    const row = await this.#deps.store.table('sessions').get(session);
    if (row?.subagent === undefined) return { session };
    // the card names the subagent that asks, and its calls can be approved together (Phase 1 items 7, 11)
    return { session: row.subagent.chat ?? session, subagent: { session, title: row.title, run: row.subagent.run } };
  }

  /** The compare variant a session is the fork of, if it is one (`Session.fork`); a subagent's, through its chat. */
  async #variantOf(session: SessionId | undefined): Promise<{ variant?: CompareFork }> {
    const row = session === undefined ? undefined : await this.#deps.store.table('sessions').get(session);
    const chat = row?.subagent?.chat;
    const fork = chat === undefined ? row?.fork : (await this.#deps.store.table('sessions').get(chat))?.fork;
    return fork === undefined ? {} : { variant: fork };
  }

  /** Whether a run of the fn's own system calls it, and that run's fn declares at least the fn's mode (`withinParent`). */
  async #withinParent(fn: FnRecord, parent: Run | undefined): Promise<boolean> {
    if (parent === undefined || parent.system !== fn.system || fn.system === HUB_SYSTEM) return false;
    const mode = fn.decl.effects?.mode;
    const parentMode = (await this.#deps.catalog.fn(parent.fn))?.decl.effects?.mode;
    return mode !== undefined && parentMode !== undefined && FN_MODES.indexOf(parentMode) >= FN_MODES.indexOf(mode);
  }

  /**
   * What the run's chat's fn mode says about it: only calls an agent makes in a session are checked. A subagent's call
   * follows the mode of the chat it was started from as that chat is set now (changing it there reaches its running
   * subagents), and the classifier reads that chat's messages.
   */
  async #mode(run: Run, fn: FnRecord, parent: Run | undefined, flags: readonly SensitivityFlag[]): Promise<ModeVerdict> {
    if (this.#gate === undefined || parent?.kind !== AGENT_KIND || run.session === undefined) return { effect: 'pass' };
    const own = await this.#deps.store.table('sessions').get(run.session);
    if (own === undefined) return { effect: 'pass' };
    const from = own.subagent?.chat === undefined ? undefined : await this.#deps.store.table('sessions').get(own.subagent.chat);
    const { fnMode: _own, ...rest } = own;
    // the plan agent's chat keeps its own mode (it may only read): the chat it came from never widens it
    const session: Session = from === undefined || own.plan !== undefined ? own : { ...rest, ...(from.fnMode === undefined ? {} : { fnMode: from.fnMode }) };
    const verdict = await this.#gate.check({ session, ...(from === undefined ? {} : { chat: from }), fn, args: run.args, run: run.id, flags, instance: run.instance });
    if (verdict.effect !== 'pass') this.#deps.log.info('run.chat-mode', { run: run.id, fn: fn.name, mode: session.fnMode ?? null, effect: verdict.effect, ...(from === undefined ? {} : { chat: from.id }) });
    return verdict;
  }

  /**
   * Why the chat's mode let a run go ahead without asking (Full access, or auto mode's model), while it is unsettled:
   * a confirmation the run asks for while it runs (fs's "run this command?") is answered by the same say-so.
   */
  modeAllowed(run: RunId): string | undefined {
    return this.#modeAllowed.get(run);
  }

  /**
   * A native fn's own check of a call's args (`FnDecl.check`, `checkArgs` on the system link), after they parse and
   * before the policies: its problems as refused input (a few at most, each clipped), or undefined when it found none.
   * A check that can't run (its system not connected, an error, `FNLOOM_ARGS_CHECK_TIMEOUT` passed) is logged and
   * the call goes on as if the fn had none: it is checked again by the run itself.
   */
  async #argsCheck(run: Run, fn: FnRecord, user: UserInfo): Promise<InvalidInput | undefined> {
    if (fn.decl.check === undefined || fn.decl.kind !== 'native') return undefined;
    const { log, clock } = this.#deps;
    const connection = this.#deps.link.connection(run.system, run.instance);
    if (connection === undefined) {
      log.warn('run.args-check-skipped', { run: run.id, fn: fn.name, reason: `${run.system} is not connected` });
      return undefined;
    }
    const timeout = this.#deps.settings.execution.FNLOOM_ARGS_CHECK_TIMEOUT;
    this.#checking.set(run.id, 'check');
    try {
      const answer = await connection.peer.call('checkArgs', {
        run: run.id, fn: splitName(run.fn).local, args: run.args, user, deadline: clock() + timeout,
      }, { signal: AbortSignal.any([connection.signal, AbortSignal.timeout(timeout)]) });
      const [first, ...rest] = answer.problems.slice(0, CONCISE_LIMITS.max).map((problem): InputProblem => ({ path: problem.path, message: clip(problem.message, CONCISE_LIMITS.chars) }));
      if (first === undefined) return undefined;
      log.info('run.args-check-refused', { run: run.id, fn: fn.name, problems: answer.problems.length });
      return { source: 'validation', problems: [first, ...rest] };
    } catch (error) {
      log.warn('run.args-check-skipped', { run: run.id, fn: fn.name, reason: messageOf(error) });
      return undefined;
    } finally {
      this.#checking.delete(run.id);
    }
  }

  /**
   * Refuse a call an args check may not make: the checked run's calls must be the deps its check declares
   * (`FnArgsCheck.deps`), and every call under a check must be of a fn whose mode is `read`.
   */
  async #checkCall(parent: Run, fn: FnRecord, checking: 'check' | 'under'): Promise<void> {
    if (checking === 'check') {
      const declared = (await this.#deps.catalog.fn(parent.fn))?.decl.check?.deps ?? [];
      if (!declared.includes(fn.name)) {
        throw new RunRefused(fnError('caller', `${parent.fn}'s args check may call only the deps its check declares (${declared.join(', ') || 'none'}), not ${fn.name}.`, CHECK_CALL_CODE));
      }
    }
    const mode = fnMode(fn.decl);
    if (mode !== 'read') throw new RunRefused(fnError('caller', `A call made to check ${parent.fn}'s args may only read, and ${fn.name} is a ${mode} fn.`, CHECK_CALL_CODE));
  }

  /** Hold a call made under an args check to the check's rules until it settles. */
  #underCheck(run: RunId, settled: Promise<RunSettled>): void {
    this.#checking.set(run, 'under');
    void settled.finally(() => { this.#checking.delete(run); });
  }

  /**
   * What a run of a fn that always asks would do, from its system (`preview` on the system link), before anyone is
   * asked; or how the run settles instead: invalid input with the system's reason, or a retryable failure when the
   * system can't be reached. An install card is checked against the hub's instances and gets its summary (`installCard`).
   */
  async #preview(run: Run, fn: FnRecord, user: UserInfo, acting?: UserConnection, inChat = false): Promise<PreviewOutcome> {
    // a hub fn's card is the hub's own (`HubFns.registerPreview`)
    if (executorKind(fn) === 'hub') {
      const own = await this.#executors.get('hub')?.approvalPreview?.(run, user);
      if (own !== undefined) return own;
    }
    // a kind fn's preview comes from its kind's system, which works it out from the payload
    const system = executingSystem(fn);
    const connection = system === run.system ? this.#deps.link.connection(run.system, run.instance) : this.#deps.link.connection(SystemName.parse(system));
    const away = (why: string): { refused: OutcomeWire } => ({ refused: { status: 'failed', error: fnError('retry', `${run.fn} can't show what it would do: ${why}`, 'unavailable') } });
    if (connection === undefined) return away(`${system} is not connected`);
    try {
      // a per-person fn's preview reads the service as the account the run will act as (the guests a change would tell)
      const asAccount = acting === undefined ? undefined : await this.#deps.connections.forRun(acting, user.id);
      const answer = await connection.peer.call('preview', {
        run: run.id, fn: splitName(run.fn).local, args: run.args, user, ...(inChat ? { inChat } : {}),
        ...(asAccount === undefined ? {} : { connection: asAccount }),
        ...(fn.decl.kind === 'native' ? {} : { kind: fn.decl.kind }),
        ...(fn.decl.payload === undefined ? {} : { payload: fn.decl.payload }),
      }, { signal: connection.signal });
      // an install card is checked against the hub's own instances, which the system can't see
      const checked = await installCard(answer, run.args, { instance: (ref) => this.#deps.store.table('instances').get(ref), manifest: (name) => this.#deps.catalog.manifest(name), agents: () => agentNames(this.#deps.store) });
      // a choice the system offers on the card goes with its preview
      // so does a standing rule of the person's that covers the call, for a fn that declares it (`FnApproval.standing`)
      const standing = 'preview' in answer && answer.standing !== undefined && fn.decl.approval?.standing === true ? { standing: answer.standing } : {};
      if ('preview' in checked) return { ...checked, ...('preview' in answer && answer.ask !== undefined ? { ask: answer.ask } : {}), ...standing };
      return { refused: { status: 'invalid-input', invalid: { source: 'validation', problems: [{ path: '', message: checked.refused }] } } };
    } catch (error) {
      return away(messageOf(error));
    }
  }

  /**
   * The sensitive files a run of a fn that declares `flags` would touch, from its system (`flags` on the system link);
   * or, when the system can't be reached or answers wrongly, a retryable failure: an unchecked call never goes ahead.
   */
  async #flags(run: Run, fn: FnRecord, user: UserInfo): Promise<{ flags: SensitivityFlag[] } | { refused: OutcomeWire }> {
    const system = executingSystem(fn);
    const connection = system === run.system ? this.#deps.link.connection(run.system, run.instance) : this.#deps.link.connection(SystemName.parse(system));
    const away = (why: string): { refused: OutcomeWire } => ({ refused: { status: 'failed', error: fnError('retry', `${run.fn} can't check which sensitive files it would touch: ${why}`, 'unavailable') } });
    if (connection === undefined) return away(`${system} is not connected`);
    try {
      const answer = await connection.peer.call('flags', {
        run: run.id, fn: splitName(run.fn).local, args: run.args, user,
        ...(fn.decl.kind === 'native' ? {} : { kind: fn.decl.kind }),
        ...(fn.decl.payload === undefined ? {} : { payload: fn.decl.payload }),
      }, { signal: connection.signal });
      return { flags: answer.flags };
    } catch (error) {
      return away(messageOf(error));
    }
  }

  async propose(input: ProposeRun & { system: SystemName; instance: InstanceName }): Promise<ProposedRun> {
    const { catalog, store, clock } = this.#deps;
    const name = qualify(input.system, input.fn);
    const fn = await catalog.fn(name);
    if (fn?.system !== input.system) throw new RunRefused(fnError('caller', `There is no fn ${name}.`, 'not-found'));
    const parent = input.parent === undefined ? undefined : await store.table('runs').get(input.parent);
    if (input.parent !== undefined && parent?.system !== input.system) throw new RunRefused(fnError('caller', `Run ${input.parent} is not ${input.system}'s.`, 'not-found'));
    const key = `${PROPOSED_KEY}${input.key}`;
    const existing = parent === undefined ? await this.#proposedBefore(name, key) : await this.#child(parent.id, key);
    if (existing !== undefined) return this.#proposal(existing);
    const invalid = invalidArgs((await catalog.signature(name)).check(input.args));
    if (invalid !== undefined) throw new RunRefused(fnError('caller', `The args don't fit ${name}: ${invalid.problems.map(problemLine).join('; ')}`, INVALID_INPUT_CODE));
    // build 9: outside a run, a proposal may wait for a person (a Claude session's owner) instead of the admins
    const person = parent === undefined && input.for !== undefined ? await this.#waitsFor(input, input.for) : undefined;
    const chat = person !== undefined && input.chat !== undefined && await this.#inChat(input.chat, person) ? input.chat : undefined;
    const turn = parent === undefined ? await this.#systemTurn(input.system) : await this.#turn(parent);
    const id = mintId('run', this.#deps.random);
    const { operations } = fn.decl;
    const run: Run = {
      id, fn: name, fnVersion: fn.version, kind: fn.decl.kind, system: input.system, instance: input.instance, root: parent?.root ?? id, turn: turn.id,
      ...(parent?.session === undefined ? {} : { session: parent.session }),
      ...(chat === undefined ? {} : { session: chat }),
      ...(parent === undefined ? {} : { parent: parent.id }),
      key, actor: parent?.actor ?? person ?? turn.actor, caller: turn.actor, args: input.args, status: 'awaiting-approval',
      allowed: { cancel: operations.cancel, pause: operations.pause, background: operations.background },
      cost: 0, totalCost: 0, priority: parent?.priority ?? turn.limits.priority, background: false, attempt: 1, errors: [], stateChanges: [], createdAt: clock(),
    };
    const text = await this.#wording.text(run, { status: 'awaiting-approval' }, fn);
    await store.table('runs').insert(this.#hosted(text === undefined ? run : { ...run, text }));
    if (parent === undefined) await store.table('turns').update(turn.id, { root: id });
    this.#publish(run, statusUpdate('awaiting-approval', text));
    this.#deps.log.info('run.proposed', { run: id, fn: name, parent: parent?.id ?? null, approver: input.approver });
    const approver: Approver = person !== undefined ? { by: 'actor', actor: person } : input.approver === 'admins' ? { by: 'admins' } : { by: 'turn-user' };
    const approval = await this.#deps.policies.propose({
      run: id, fn: name, approver, preview: input.preview, turnUser: turn.user.id, ...(run.session === undefined ? {} : { session: run.session }),
      ...(input.ask === undefined ? {} : { ask: input.ask }), timeLeft: this.#timeLeft(turn),
    });
    // a proposal waits for a person like any approval: its turn's clock pauses meanwhile (Phase 1 item 7b)
    await this.personWaitStarted(id, `approval:${id}`);
    return { run: id, approval: approval.id };
  }

  /**
   * Build 9: the person a proposal outside a run waits for, when its key names (`proposalKeyFor`) a record of one of
   * the system's stored types they own, or a run of the system they started. Anything else is refused and logged: a
   * system can't put cards in the inbox of someone it does no work for.
   */
  async #waitsFor(input: ProposeRun & { system: SystemName }, person: ActorId): Promise<ActorId> {
    const { store } = this.#deps;
    const subject = proposalSubjectOf(input.key);
    const actor = await store.table('actors').get(person);
    const owns = actor?.kind !== 'user' || actor.disabled || subject === undefined ? false
      : 'record' in subject
        ? await store.table('records').get(subject.record).then((record) => record?.owner === person && splitName(record.type).system === input.system)
        : await store.table('runs').get(subject.run).then((run) => run?.system === input.system && run.actor === person);
    if (!owns) {
      this.#deps.log.warn('run.propose.for-refused', { system: input.system, fn: input.fn, for: person });
      throw new RunRefused(fnError('caller', `${input.system} can only ask ${person} about a session or run of theirs: the key must start with its id.`, 'not-yours'));
    }
    return person;
  }

  /** Whether a person is in a chat (a proposal's card shows there only then). */
  async #inChat(chat: SessionId, person: ActorId): Promise<boolean> {
    const session = await this.#deps.store.table('sessions').get(chat);
    const there = session?.participants.some((participant) => participant.actor === person) === true;
    if (!there) this.#deps.log.warn('run.propose.chat-skipped', { chat, for: person });
    return there;
  }

  /**
   * A run proposed outside any run under this key that is still open (waiting or running), if one is. A settled one
   * (done, declined, cancelled) doesn't count: nothing replays a system's own proposal, so the same key proposes afresh
   * (a rescan finding the same changes again after an admin declined them, or after they were applied).
   */
  async #proposedBefore(fn: Run['fn'], key: string): Promise<Run | undefined> {
    // the same key may also name a child proposed under some run, so look past those
    for await (const run of rows(this.#deps.store.table('runs'), { where: { fn, key } })) {
      if (run.parent === undefined && isUnsettled(run.status)) { return run; }
    }
    return undefined;
  }

  /** A proposed run and its approval. */
  async #proposal(run: Run): Promise<ProposedRun> {
    const page = await this.#deps.store.table('approvals').find({ where: { run: run.id }, order: [['createdAt', 'desc']], limit: 1 });
    const approval = page.items[0];
    if (approval === undefined) throw new Error(`proposed run ${run.id} has no approval`);
    return { run: run.id, approval: approval.id };
  }

  async systemWork(system: SystemName, instance: InstanceName): Promise<Run> {
    const { store, clock, catalog } = this.#deps;
    const turn = await this.#systemTurn(system);
    const fn = await catalog.fn(SYSTEM_CALLS_FN);
    const id = mintId('run', this.#deps.random);
    const run: Run = {
      id, fn: SYSTEM_CALLS_FN, fnVersion: fn?.version ?? '', kind: 'native', system, instance, root: id, turn: turn.id, key: `system-calls:${id}`,
      actor: turn.actor, caller: turn.actor, args: {}, status: 'running', allowed: { cancel: false, pause: false, background: false },
      cost: 0, totalCost: 0, priority: turn.limits.priority, background: false, attempt: 1, errors: [], stateChanges: [], createdAt: clock(),
    };
    await store.table('runs').insert(this.#hosted(run));
    await store.table('turns').update(turn.id, { root: id });
    return run;
  }

  /** A turn of a system's own, for a run it proposed outside any run; it ends when the run settles. */
  async #systemTurn(system: SystemName): Promise<Turn> {
    const { store, clock } = this.#deps;
    const actor = (await store.table('systems').get(system))?.actor;
    if (actor === undefined) throw new RunRefused(fnError('fatal', `${system} has no actor to propose as.`, 'not-found'));
    // no person behind it: the hub's default zone (FNLOOM_TIME_ZONE, else the machine's)
    const user: UserInfo = { id: actor, name: system, email: '', role: 'member', groups: [], ...defaultPlace() };
    const limits = await this.#deps.limits.resolve({ user, requested: 'background' });
    const now = clock();
    return store.table('turns').insert({
      id: mintId('turn', this.#deps.random), actor, user, time: timeInfo(now, user.timeZone), status: 'running', limits, cost: 0, errors: { max: 1 }, createdAt: now,
    });
  }

  get(run: RunId): Promise<Run | undefined> {
    return this.#deps.store.table('runs').get(run);
  }

  /** The handlers a run's caller answers. */
  handlersOf(run: RunId): readonly string[] {
    return this.#handlers.get(run) ?? [];
  }

  /** Wait for a run to settle (or go to the background). */
  async wait(run: RunId): Promise<RunSettled> {
    const row = await this.get(run);
    if (row === undefined) return { status: 'failed', error: fnError('caller', `There is no run ${run}.`, 'not-found') };
    return this.#waitFor(row);
  }

  /**
   * Wait for a run to end (done, failed or cancelled), however long it runs: unlike `wait`, a run that went to the
   * background (or goes there meanwhile) is still waited for, and nothing else about it (its progress, a result it
   * updates while it runs) ends the wait. `hub/run_wait` races it against its timeout.
   */
  async waitSettled(run: RunId): Promise<RunSettled> {
    const row = await this.get(run);
    if (row === undefined) return { status: 'failed', error: fnError('caller', `There is no run ${run}.`, 'not-found') };
    if (isSettled(row.status)) return settledOf(row.outcome, row.id);
    let entry = this.#settleWaiters.get(run);
    if (entry === undefined) {
      entry = waiter();
      this.#settleWaiters.set(run, entry);
    }
    return entry.promise;
  }

  onSettled(listener: (run: Run, settled: RunSettled) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /** Run a queued run (the run queue's handler). */
  async execute(job: { run: RunId }, signal: AbortSignal): Promise<void> {
    if (this.#executing.has(job.run)) return;
    this.#executing.add(job.run);
    try {
      await this.#execute(job.run, signal);
    } finally {
      this.#executing.delete(job.run);
    }
  }

  async #execute(id: RunId, signal: AbortSignal): Promise<void> {
    const { store } = this.#deps;
    const queued = await store.table('runs').get(id);
    if (queued?.status !== 'queued' || queued.awaitingSystem === true) return;
    // two hubs on one queue: a run queued twice (a resend after its hub went away) runs once
    const host = this.#deps.host;
    if (host !== undefined && !await host.take(id)) return;
    try {
      await this.#executeTaken(id, signal);
    } finally {
      await host?.taken(id);
    }
  }

  async #executeTaken(id: RunId, signal: AbortSignal): Promise<void> {
    const { store, catalog, queues } = this.#deps;
    const queued = await store.table('runs').get(id);
    if (queued?.status !== 'queued' || queued.awaitingSystem === true) return;
    this.#jobs.delete(queued.id);
    const fn = await catalog.fn(queued.fn);
    if (fn === undefined) {
      await this.settle(queued.id, { status: 'failed', error: fnError('fatal', `${queued.fn} no longer exists.`, 'not-found') });
      return;
    }
    if (fn.paused) {
      this.#enqueue(queued, this.#deps.settings.execution.FNLOOM_RUN_RETRY_BASE);
      return;
    }
    await queues.slot(queued.system, queued.priority, () => this.#run(queued, fn, signal));
  }

  async #run(queued: Run, fn: FnRecord, signal: AbortSignal): Promise<void> {
    const { clock } = this.#deps;
    const executor = this.#executor(fn);
    const run = await this.#moveTo(queued, { status: 'running', startedAt: queued.startedAt ?? clock() }, fn);
    // a system run that ran before (a hub stopped under it, its queued job picked up by the next hub) and left agent runs
    // going under it is a restart: it replays its calls, and picks those agents up by their keys
    if (queued.startedAt !== undefined && executorKind(fn) === 'system' && !this.#resumes.has(run.id) && !this.#reattach.has(run.id) && await this.#awaitReattach(run)) {
      this.#resumes.set(run.id, 'restart');
    }
    const controller = new AbortController();
    const stop = (): void => { controller.abort(signal.reason); };
    signal.addEventListener('abort', stop, { once: true });
    this.#running.set(run.id, controller);
    try {
      const turn = await this.#turn(run);
      const deadline = runDeadline(clock(), turn, fn);
      const subagent = await this.#subagentTitle(turn);
      if (deadline.at <= clock()) {
        await this.settle(run.id, { status: 'failed', error: deadlineError(deadline, run, turn, fn, subagent) });
        return;
      }
      this.#watch(run, turn, fn, deadline, subagent);
      const request = await this.#request(run, fn, turn, deadline);
      // a stop (cancel, pause, timeout, shutdown) ends the wait even when the executor ignores its signal
      const outcome = await untilAborted(executor.execute({ run, fn, request }, controller.signal), controller.signal);
      if (outcome !== 'detached') await this.settle(run.id, outcome);
    } catch (error) {
      await this.#failed(run, error, controller.signal);
    } finally {
      signal.removeEventListener('abort', stop);
      this.#running.delete(run.id);
    }
  }

  /** An executor threw: a stop request settles as asked, a lost system waits for it to come back, else the run fails. */
  async #failed(run: Run, error: unknown, signal: AbortSignal): Promise<void> {
    if (signal.aborted && signal.reason instanceof RunTimedOut) {
      await this.settle(run.id, { status: 'failed', error: signal.reason.error });
      return;
    }
    const stopped = signal.aborted && signal.reason instanceof RunStopped ? signal.reason : error instanceof RunStopped ? error : undefined;
    if (stopped?.how === 'cancel') {
      await this.settle(run.id, { status: 'cancelled' });
    } else if (stopped?.how === 'pause') {
      await this.settle(run.id, { status: 'paused', resume: run.resume ?? null });
    } else if (signal.aborted && signal.reason instanceof HubStopping) {
      // The system may have started it, so it is sent again as a restart, with the child calls that finished.
      this.#resumes.set(run.id, 'restart');
      this.#deadlines.disarm(run.id);
      await this.#moveTo(run, { status: 'queued' });
      this.#deps.log.warn('run.system-gone', { run: run.id, system: run.system });
    } else if (error instanceof SystemGone) {
      await this.#awaitSystem(run);
    } else {
      await this.settle(run.id, { status: 'failed', error: error instanceof RunRefused ? error.error : fnError('retry', messageOf(error), 'executor') });
    }
  }

  /**
   * A run's system isn't connected (it went away, or the run was made while it was coming back). The run waits queued
   * and goes ahead as soon as the system connects (`resend`); meanwhile it looks again every
   * `FNLOOM_RUN_SYSTEM_RECHECK`, and once the system has been away `FNLOOM_RUN_SYSTEM_WAIT` it fails with
   * "<system> isn't connected". It never waits silently. The system may have started it, so it is sent as a restart.
   */
  async #awaitSystem(run: Run): Promise<void> {
    const { clock, log, settings } = this.#deps;
    const { FNLOOM_RUN_SYSTEM_WAIT: wait, FNLOOM_RUN_SYSTEM_RECHECK: recheck } = settings.execution;
    const since = this.#gone.get(run.id) ?? clock();
    const waited = clock() - since;
    if (waited >= wait) {
      this.#gone.delete(run.id);
      log.warn('run.system-not-connected', { run: run.id, system: run.system, waited });
      await this.settle(run.id, { status: 'failed', error: fnError('caller', `${run.system} isn't connected, so ${run.fn} couldn't run. Try again once it is back.`, 'not-connected') });
      return;
    }
    this.#gone.set(run.id, since);
    this.#resumes.set(run.id, 'restart');
    this.#deadlines.disarm(run.id);
    const queued = await this.#moveTo(run, { status: 'queued' });
    log.warn('run.system-gone', { run: run.id, system: run.system, waited });
    this.#enqueue(queued, Math.max(1, Math.min(recheck, wait - waited)));
  }

  async settle(id: RunId, outcome: OutcomeWire): Promise<void> {
    if (this.#settling.has(id)) return;
    this.#settling.add(id);
    this.#modeAllowed.delete(id);
    try {
      const waiting = await this.#endWaitsOf(id);
      const limit = waiting === undefined ? undefined : await this.#turnTimeLimit(id);
      await this.#settle(id, await this.#unattached(id, waitedOutcome(outcome, waiting, limit)));
    } finally {
      this.#settling.delete(id);
    }
  }

  async #settle(id: RunId, given: OutcomeWire): Promise<void> {
    const { store, clock, catalog, log } = this.#deps;
    const run = await store.table('runs').get(id);
    if (run === undefined || isSettled(run.status)) return;
    // a secret value in the outcome (an API that echoes its key, a program that returns what it read) goes back as its
    // placeholder: to the caller, the model, the browser and the run row alike, with a warning on the run
    const masked = this.#deps.vault?.guard.maskValue(given, 'run');
    const outcome = masked?.value ?? given;
    const leaked = masked?.hits ?? [];
    if (leaked.length > 0) log.warn('vault.leak', { run: id, fn: run.fn, entries: leaked });
    const masks = this.#streams.get(id);
    this.#streams.delete(id);
    const rest = masks?.text.end() ?? '';
    const restReasoning = masks?.reasoning.end() ?? '';
    if (rest !== '' || restReasoning !== '') this.#publish(run, { type: 'stream', ...(rest === '' ? {} : { text: rest }), ...(restReasoning === '' ? {} : { reasoning: restReasoning }) });
    const warned = leaked.length === 0 ? {} : { vaultMasked: [...new Set([...(run.vaultMasked ?? []), ...leaked])] };
    // settled, paused or queued to retry: either way this attempt's deadline no longer applies
    this.#deadlines.disarm(id);
    this.#gone.delete(id);
    const now = clock();
    const cost = outcome.cost ?? 0;
    const error = outcome.status === 'failed' || outcome.status === 'cancelled' ? outcome.error : undefined;
    const errors = error === undefined ? run.errors : [...run.errors, { attempt: run.attempt, error, cost, at: now }];
    if (outcome.status === 'failed' && outcome.error.class === 'retry') {
      const fn = await catalog.fn(run.fn);
      if (run.attempt <= (fn?.decl.limits.retries ?? 0)) {
        // charged and queued again in one transaction; the status change reads the cost a child added meanwhile too
        const retried = await this.#chargeAndMove(run, cost, { status: 'queued', attempt: run.attempt + 1, errors, ...warned }, fn);
        this.#enqueue(retried, this.#deps.settings.execution.FNLOOM_RUN_RETRY_BASE * 2 ** (run.attempt - 1));
        log.info('run.retry', { run: id, fn: run.fn, attempt: retried.attempt });
        return;
      }
    }
    const paused = outcome.status === 'paused';
    const updated = await this.#chargeAndMove(run, cost, {
      status: outcome.status,
      outcome,
      errors,
      ...(paused ? { resume: outcome.resume } : { endedAt: now }),
      ...('undo' in outcome && outcome.undo !== undefined ? { undo: outcome.undo } : {}),
      ...warned,
    });
    log.info('run.settled', { run: id, fn: run.fn, status: updated.status, cost: updated.totalCost });
    if (paused) return;
    // settled while it waited for approval (cancelled, or its chat shared no longer): nobody is left asked about it
    if (run.status === 'awaiting-approval') await this.#deps.policies.expire(id).catch((error: unknown) => { log.error('run.approval-expire-failed', { run: id, error: messageOf(error) }); });
    const settled = settledOf(outcome, id);
    this.#waiters.get(id)?.resolve(settled);
    this.#waiters.delete(id);
    this.#settleWaiters.get(id)?.resolve(settled);
    this.#settleWaiters.delete(id);
    this.#handlers.delete(id);
    for (const listener of [...this.#listeners]) {
      try { listener(updated, settled); } catch (error) { log.error('run.listener-failed', { run: id, error: messageOf(error) }); }
    }
    await this.#settleTurn(updated);
  }

  async cancel(id: RunId, by: ActorId, options: StopOptions = {}): Promise<{ accepted: boolean; reason?: string }> {
    return this.#marked(id, 'cancel', by, options, await this.#stop(id, 'cancel', by));
  }

  async pause(id: RunId, by: ActorId, options: StopOptions = {}): Promise<{ accepted: boolean; reason?: string }> {
    return this.#marked(id, 'pause', by, options, await this.#stop(id, 'pause', by));
  }

  async cancelTree(id: RunId, by: ActorId): Promise<{ accepted: boolean; reason?: string; children: number }> {
    // what is going under it now: the run's own stop may end some of it (an agent cancels its calls), the rest is stopped here
    const under = await this.activeUnder(id);
    const answer = await this.cancel(id, by, { person: true });
    if (!answer.accepted) return { ...answer, children: 0 };
    let children = 0;
    for (const child of under) {
      const now = await this.get(child.id);
      if (now === undefined) continue;
      // stopped by the run's own stop meanwhile (an agent's calls, a subagent's agent): it counts, nothing more to do
      if (isSettled(now.status)) { if (now.status === 'cancelled') children += 1; continue; }
      if (!now.allowed.cancel) continue;
      if ((await this.cancel(child.id, by)).accepted) children += 1;
    }
    this.#deps.log.info('run.cancel-tree', { run: id, by, under: under.length, children });
    return { ...answer, children };
  }

  async activeUnder(id: RunId): Promise<Run[]> {
    const found: Run[] = [];
    // settled calls are walked too: a settled call may have left work going under it (a subagent moved to the background)
    let level: RunId[] = [id];
    const seen = new Set<RunId>([id]);
    while (level.length > 0 && seen.size <= RUN_TREE_MAX) {
      const children = await allRows(this.#deps.store.table('runs'), { where: { parent: { in: level } }, order: [['createdAt', 'asc']] });
      level = [];
      for (const child of children) {
        if (seen.has(child.id) || seen.size > RUN_TREE_MAX) continue;
        seen.add(child.id);
        level.push(child.id);
        if (!isSettled(child.status)) found.push(child);
      }
    }
    return found;
  }

  /** A person's accepted stop or pause, marked on the run (`Run.stopped`). */
  async #marked(id: RunId, action: RunControlAction, by: ActorId, options: StopOptions, answer: ControlAnswer): Promise<ControlAnswer> {
    if (options.person !== true || !answer.accepted) return answer;
    const run = await this.get(id);
    // a pause asked of a run already paused leaves its first mark
    if (run === undefined || run.stopped?.action === action) return answer;
    await this.#deps.store.table('runs').update(id, { stopped: { by, at: this.#deps.clock(), action } });
    return answer;
  }

  async #stop(id: RunId, how: RunControlAction, by: ActorId): Promise<ControlAnswer> {
    const run = await this.get(id);
    if (run === undefined) return { accepted: false, reason: `There is no run ${id}.` };
    if (isSettled(run.status)) return { accepted: false, reason: 'The run has already finished.' };
    if (how === 'cancel' ? !run.allowed.cancel : !run.allowed.pause) return { accepted: false, reason: `This run can't be ${how === 'cancel' ? 'cancelled' : 'paused'} now.` };
    // Resuming re-queues a run, so pausing one that waits for approval would skip the approval.
    if (how === 'pause' && run.status === 'awaiting-approval') return { accepted: false, reason: 'The run is waiting for approval; cancel it instead.' };
    this.#deps.log.info(`run.${how}`, { run: id, by, status: run.status });
    if (run.status === 'running' || run.status === 'waiting') {
      const fn = await this.#deps.catalog.fn(run.fn);
      if (fn === undefined) return { accepted: false, reason: `${run.fn} no longer exists.` };
      const answer = await this.#executor(fn).control(run, how);
      if (answer.accepted && executorKind(fn) === 'hub') this.#running.get(id)?.abort(new RunStopped(how));
      return answer;
    }
    if (run.status === 'paused') {
      if (how === 'pause') return { accepted: true };
      await this.settle(id, { status: 'cancelled' });
      return { accepted: true };
    }
    // its job, whichever hub queued it (by its tag), and the one this hub queued by id (in case a worker just took it)
    await this.#deps.queues.cancelRun(id, how, this.#jobs.get(id));
    this.#jobs.delete(id);
    await this.settle(id, how === 'cancel' ? { status: 'cancelled' } : { status: 'paused', resume: run.resume ?? null });
    return { accepted: true };
  }

  /**
   * Take a chat's queued work off the queue on every hub (it is being deleted): the queued jobs and model calls of
   * its runs that may be cancelled, by their `session:` tag. The runs themselves are cancelled one by one after this
   * (`cancel`), which settles each and answers its waiters; this only makes sure no hub starts one meanwhile, and
   * clears work another hub queued. Resolves to how many items it cancelled.
   */
  cancelSessionWork(session: SessionId): Promise<number> {
    return this.#deps.queues.cancelQueued({ tags: [tag.session(session), tag.cancellable] }, 'chat deleted');
  }

  /** Stop every run in flight for a shutdown; each stays queued, to be sent again when its system is back. */
  drain(): void {
    this.#deadlines.clear();
    // a run waiting for its system stays queued; the next hub fails it when the system connects (`resend`)
    for (const waiting of this.#admitting.values()) waiting.stop();
    this.#admitting.clear();
    for (const controller of this.#running.values()) controller.abort(new HubStopping());
  }

  /**
   * Watch the deadline of every run that was started before the hub restarted and is still running or waiting (an
   * agent waiting for its tools), timed from when it started. A run the worker starts again gets a fresh deadline.
   */
  async watchDeadlines(): Promise<void> {
    const { store, catalog, clock } = this.#deps;
    for await (const run of rows(store.table('runs'), { where: { status: { in: ['running', 'waiting'] } } })) {
      if (this.#deadlines.armed(run.id)) continue;
      // another running hub watches its own runs' deadlines
      if (this.#deps.host !== undefined && !await this.#deps.host.mine(run)) continue;
      const [turn, fn] = await Promise.all([store.table('turns').get(run.turn), catalog.fn(run.fn)]);
      if (turn === undefined || fn === undefined) continue;
      this.#watch(run, turn, fn, runDeadline(this.#startOf(run, clock()), turn, fn), await this.#subagentTitle(turn));
    }
  }

  /**
   * A turn's limits changed while it runs (a person raised its time): arm its running runs' deadlines again from the
   * turn as it is now. Only runs this hub watches; how many it armed.
   */
  async rearmTurn(id: TurnId): Promise<number> {
    const { store, catalog, clock } = this.#deps;
    const turn = await store.table('turns').get(id);
    if (turn === undefined) return 0;
    const title = await this.#subagentTitle(turn);
    let armed = 0;
    for await (const run of rows(store.table('runs'), { where: { turn: id, status: { in: ['running', 'waiting'] } } })) {
      if (!this.#deadlines.armed(run.id)) continue;
      const fn = await catalog.fn(run.fn);
      if (fn === undefined) continue;
      const deadline = runDeadline(this.#startOf(run, clock()), turn, fn);
      this.#watch(run, turn, fn, deadline, title);
      // a system run's system keeps its own timer from the run request: tell it the new deadline
      void this.#tellDeadline(run.id, deadline.at);
      armed += 1;
    }
    this.#deps.log.info('run.turn-rearmed', { turn: id, runs: armed, time: turn.limits.turn.time });
    return armed;
  }

  /** The title of the subagent a turn is (its chat's), for the errors that name it; undefined for any other turn. */
  async #subagentTitle(turn: Turn): Promise<string | undefined> {
    if (turn.parentTurn === undefined || turn.session === undefined) return undefined;
    return (await this.#deps.store.table('sessions').get(turn.session))?.title;
  }

  /** Arm a run's deadline: when it passes, the hub stops the run. A turn deadline is held while its turn is paused. */
  #watch(run: Run, turn: Turn, fn: FnRecord, deadline: RunDeadline, subagent?: string): void {
    this.#armedTurn.set(run.id, turn.id);
    if ((deadline.by === 'turn' && this.#paused.has(turn.id)) || this.#waitingItself(run.id)) {
      this.#deadlines.disarm(run.id);
      this.#held.set(run.id, turn.id);
      return;
    }
    const error = deadlineError(deadline, run, turn, fn, subagent);
    this.#deadlines.arm(run.id, deadline.at, () => {
      void this.#timeOut(run.id, error).catch((thrown: unknown) => { this.#deps.log.error('run.timeout-failed', { run: run.id, error: messageOf(thrown) }); });
    });
  }

  /**
   * A run's deadline passed. The worker's wait on its executor is ended (the worker settles the run from there), the
   * executor is told to stop the work, and a run no worker waits on (an agent between iterations) is settled here.
   */
  async #timeOut(id: RunId, error: FnError): Promise<void> {
    const { catalog, log } = this.#deps;
    const run = await this.get(id);
    if (run === undefined || (run.status !== 'running' && run.status !== 'waiting')) return;
    log.warn('run.timed-out', { run: id, fn: run.fn, class: error.class, error: error.message });
    const worker = this.#running.get(id);
    worker?.abort(new RunTimedOut(error));
    const fn = await catalog.fn(run.fn);
    if (fn !== undefined) {
      try {
        await this.#executor(fn).stop(run, error);
      } catch (thrown) {
        log.warn('run.stop-failed', { run: id, fn: run.fn, error: messageOf(thrown) });
      }
    }
    if (worker === undefined) await this.settle(id, { status: 'failed', error });
  }

  async resume(id: RunId, by: ActorId): Promise<void> {
    const run = await this.get(id);
    if (run?.status !== 'paused') return;
    this.#resumes.set(id, 'resumed');
    // a person's pause mark goes with the pause: taken off the row as it is now, so a child's charge meanwhile stays
    const unmarked = run.stopped === undefined ? run : await this.#rewrite(id, ({ stopped: _stopped, ...rest }) => rest) ?? run;
    const queued = await this.#moveTo(unmarked, { status: 'queued' });
    this.#deps.log.info('run.resume', { run: id, by });
    this.#enqueue(queued);
  }

  /**
   * Run a stopped run again from the loop state given (`resume`): a failed or cancelled run goes back to the queue as
   * a resume, its outcome and end cleared. False when it hasn't stopped that way. The agent loop's Continue uses it.
   */
  async reopen(id: RunId, resume: Json, by: ActorId): Promise<boolean> {
    const run = await this.get(id);
    if (run === undefined || (run.status !== 'failed' && run.status !== 'cancelled')) return false;
    // cleared on the row as it is now (not the copy read above), so a child's charge meanwhile stays
    const reopened = await this.#rewrite(id, ({ outcome: _outcome, endedAt: _endedAt, stopped: _stopped, ...kept }) => ({ ...kept, resume }));
    if (reopened === undefined) return false;
    this.#resumes.set(id, 'resumed');
    const queued = await this.#moveTo(reopened, { status: 'queued' });
    this.#deps.log.info('run.reopen', { run: id, by, was: run.status });
    this.#enqueue(queued);
    return true;
  }

  async background(id: RunId): Promise<boolean> {
    const run = await this.get(id);
    if (run === undefined || isSettled(run.status) || !run.allowed.background) return false;
    if (!run.background) this.#publish(await this.#deps.store.table('runs').update(id, { background: true }), { type: 'background' });
    this.#waiters.get(id)?.resolve({ status: 'background', run: id });
    this.#waiters.delete(id);
    this.#deps.log.info('run.background', { run: id, fn: run.fn });
    return true;
  }

  async progress(id: RunId, given: ProgressReport): Promise<void> {
    const run = await this.get(id);
    if (run === undefined || isSettled(run.status)) return;
    const report = this.#deps.vault?.guard.maskValue(given, 'run').value ?? given;
    const progress = mergeProgress(run.progress, report);
    this.#publish(await this.#deps.store.table('runs').update(id, { progress }), { type: 'progress', progress });
  }

  /** What an agent run outside a session is writing now (`RunUpdate` `stream`): published, never stored. */
  stream(run: Run, given: { readonly text?: string; readonly reasoning?: string }): void {
    // a value split across two deltas is still masked: each run's stream holds back a tail that could start one
    // (reasoning through a mask of its own, as it is a stream of its own)
    const guard = this.#deps.vault?.guard;
    let delta = given;
    if (guard !== undefined && (given.text !== undefined || given.reasoning !== undefined)) {
      let masks = this.#streams.get(run.id);
      if (masks === undefined) { masks = { text: guard.stream('run-stream'), reasoning: guard.stream('run-stream') }; this.#streams.set(run.id, masks); }
      const text = given.text === undefined ? undefined : masks.text.push(given.text);
      const reasoning = given.reasoning === undefined ? undefined : masks.reasoning.push(given.reasoning);
      delta = { ...(text === undefined || text === '' ? {} : { text }), ...(reasoning === undefined || reasoning === '' ? {} : { reasoning }) };
    }
    if ((delta.text ?? '') === '' && (delta.reasoning ?? '') === '') return;
    this.#publish(run, { type: 'stream', ...(delta.text === undefined ? {} : { text: delta.text }), ...(delta.reasoning === undefined ? {} : { reasoning: delta.reasoning }) });
  }

  async updateResult(id: RunId, update: (current: Json, run: Run) => Promise<Json> | Json, by: ActorId): Promise<{ readonly run: Run; readonly result: Json }> {
    // one update of a run at a time: each reads the result the one before wrote
    const before = this.#resultUpdates.get(id) ?? Promise.resolve();
    const next = before.catch(() => undefined).then(() => this.#updateResult(id, update, by));
    const tail = next.then(() => undefined, () => undefined);
    this.#resultUpdates.set(id, tail);
    try {
      return await next;
    } finally {
      if (this.#resultUpdates.get(id) === tail) this.#resultUpdates.delete(id);
    }
  }

  async #updateResult(id: RunId, update: (current: Json, run: Run) => Promise<Json> | Json, by: ActorId): Promise<{ readonly run: Run; readonly result: Json }> {
    const { store, catalog, clock, log } = this.#deps;
    const run = await this.get(id);
    if (run === undefined) throw new ResultUpdateRefused('not-found', `There is no run ${id}.`);
    if (run.status !== 'done' || run.outcome?.status !== 'done') throw new ResultUpdateRefused('not-done', `Run ${id} is ${run.status}; only a finished run's result can be updated.`);
    const result = await update(run.outcome.result, run);
    const fn = await catalog.fn(run.fn);
    if (fn !== undefined) {
      const problems = await catalog.check(fn.system, fn.decl.returns, result);
      if (problems.length > 0) throw new ResultUpdateRefused('invalid', `The new result of ${run.fn} doesn't fit its type: ${problems.join('; ')}`);
    }
    const revision = (run.resultRevision ?? 0) + 1;
    const updated = await store.table('runs').update(id, { outcome: { ...run.outcome, result }, resultRevision: revision, resultUpdatedAt: clock(), resultUpdatedBy: by });
    log.info('run.result.updated', { run: id, fn: run.fn, revision, by });
    this.#publish(updated, { type: 'result', revision });
    return { run: updated, result };
  }

  async allow(id: RunId, operations: Partial<AllowedOperations>): Promise<void> {
    const run = await this.get(id);
    if (run === undefined || isSettled(run.status)) return;
    const allowed: AllowedOperations = {
      cancel: operations.cancel ?? run.allowed.cancel,
      pause: operations.pause ?? run.allowed.pause,
      background: operations.background ?? run.allowed.background,
    };
    this.#publish(await this.#deps.store.table('runs').update(id, { allowed }), { type: 'allowed', operations: allowed });
  }

  async undoWith(id: RunId, undo: Json): Promise<void> {
    if ((await this.get(id)) === undefined) return;
    await this.#deps.store.table('runs').update(id, { undo });
  }

  async undo(id: RunId, by: ActorId): Promise<UndoOutcome> {
    const { catalog, log } = this.#deps;
    const run = await this.get(id);
    if (run === undefined) return { status: 'failed', error: fnError('caller', `There is no run ${id}.`, 'not-found') };
    if (run.status === 'undone' || run.undo === undefined) return { status: 'gone' };
    if (!isSettled(run.status)) return { status: 'failed', error: fnError('caller', 'The run has not finished yet.', 'running') };
    const fn = await catalog.fn(run.fn);
    if (fn?.decl.operations.undo !== true) return { status: 'failed', error: fnError('caller', `${run.fn} can't be undone.`, 'not-undoable') };
    const info = await this.#info(run);
    const outcome = await this.#executor(fn).undo({ run, fn, info, payload: run.undo });
    if (outcome.status === 'undone') await this.#moveTo(run, { status: 'undone' }, fn);
    log.info('run.undo', { run: id, fn: run.fn, by, status: outcome.status });
    return outcome;
  }

  /**
   * Agent runs are skipped: they come back through their LLM jobs (which the work queue delivers again) and
   * `HubAgentLoop.recover`, and queuing one again would run an iteration twice.
   */
  async resend(system: string, only?: (run: Run) => boolean): Promise<void> {
    const { store, log } = this.#deps;
    // only this system's live runs are read (a name that can't be a system has none)
    const named = SystemName.safeParse(system);
    if (!named.success) return;
    for await (const found of rows(store.table('runs'), { where: { status: { in: ['running', 'queued'] }, system: named.data } })) {
      if (only !== undefined && !only(found)) continue;
      // runs another running hub has are its own to send; a gone hub's are taken over by one hub
      const run = await this.#claim(found);
      if (run === undefined) continue;
      // a run made while its system was away hasn't been put through the policies: it looks now, and is never queued
      // as it is; one whose wait a restart cut short fails, saying so (its caller is gone with the old hub)
      if (run.awaitingSystem === true && run.status === 'queued') {
        if (run.system !== system) continue;
        const look = this.#admitting.get(run.id);
        if (look !== undefined) { look.look(); continue; }
        log.warn('run.system-not-connected', { run: run.id, system: run.system, waited: null });
        await this.settle(run.id, { status: 'failed', error: fnError('caller', `${run.system} wasn't connected when ${run.fn} was asked for, and the hub restarted before it came back. Try again.`, 'not-connected') });
        continue;
      }
      // a run waiting for its system has a later look queued: it goes now instead (a second job for it stands aside)
      const waiting = run.system === system && this.#gone.delete(run.id);
      if (run.system !== system || run.kind === AGENT_KIND || this.#running.has(run.id) || (this.#jobs.has(run.id) && !waiting) || this.#executing.has(run.id)) continue;
      if (run.status === 'running') {
        this.#resumes.set(run.id, 'restart');
        await this.#awaitReattach(run);
      }
      this.#enqueue(run.status === 'running' ? await store.table('runs').update(run.id, { status: 'queued' }) : run);
      log.info('run.resent', { run: run.id, system });
    }
  }

  async addCost(id: RunId, cost: Usd): Promise<void> {
    const run = await this.get(id);
    if (run === undefined || cost === 0) return;
    await this.#charge(run, cost);
  }

  async addTokens(id: RunId, tokens: number): Promise<void> {
    const run = await this.get(id);
    if (run === undefined || tokens <= 0) return;
    // in the database: two calls of one run reporting at once both count
    await this.#deps.store.table('runs').incrementWhere({ id }, { tokens });
  }

  /**
   * The run request an executor gets: who and when, the args, the budget left (money, and the turn's time), the
   * deadline the hub enforces, and what to resume from.
   */
  async #request(run: Run, fn: FnRecord, turn: Turn, deadline: RunDeadline): Promise<RunRequest> {
    const { ledger, config, clock } = this.#deps;
    const info = await this.#info(run, turn);
    const left = await ledger.remaining(turn.limits, { turn: turn.id, actor: run.actor });
    const now = clock();
    const turnDeadline = (turn.continuedAt ?? turn.createdAt) + turn.limits.turn.time + (turn.waited ?? 0);
    const reason = this.#resumes.get(run.id);
    this.#resumes.delete(run.id);
    const resume = reason === undefined ? undefined : { state: run.resume ?? null, calls: await this.#finishedCalls(run.id), reason };
    const configured = run.system === HUB_SYSTEM ? undefined : await config.current(run.system, run.instance);
    return {
      run: info,
      fn: splitName(fn.name).local,
      kind: fn.decl.kind,
      ...(fn.decl.payload === undefined ? {} : { payload: fn.decl.payload }),
      args: this.#argSecrets === undefined ? run.args : await this.#argSecrets.unseal(run),
      budget: { cost: left.cost, time: Math.max(0, turnDeadline - now), limitedBy: left.limitedBy },
      handlers: [...(this.#handlers.get(run.id) ?? [])],
      ...(resume === undefined ? {} : { resume }),
      deadline: deadline.at,
      configVersion: configured?.version ?? 0,
      ...(await this.#connection(run, fn, turn)),
      ...(await this.#approvedOn(run, fn)),
    };
  }

  /**
   * The approval a run of a fn with `approval` or `flags` went ahead on (`ctx.approved`): who approved it and the
   * preview they saw, so the system can check it runs what was approved (fs shows sensitive files only to a run the
   * person approved after a flags ask). Nothing for other fns or runs that weren't asked about.
   */
  async #approvedOn(run: Run, fn: FnRecord): Promise<Pick<RunRequest, 'approved'>> {
    if ((fn.decl.approval === undefined && fn.decl.flags !== true) || run.approvedAt === undefined) return {};
    const page = await this.#deps.store.table('approvals').find({ where: { run: run.id, status: 'approved' }, order: [['createdAt', 'desc']], limit: 1 });
    const approval = page.items[0];
    const by = approval?.decisions.findLast((d) => d.approve)?.by;
    return approval?.preview === undefined || by === undefined ? {} : { approved: { by, preview: approval.preview } };
  }

  /**
   * The connection a per-person fn's run acts as, credentials revealed; nothing for any other fn. It is the one pinned
   * when the run started, so the account approved is the account used: if that one is gone, off or no longer shared,
   * the run fails rather than act as another.
   */
  async #connection(run: Run, fn: FnRecord, turn: Turn): Promise<Pick<RunRequest, 'connection'>> {
    const gate = (await this.#deps.access.scope(turn.user.id)).connection(fn, run.args);
    if (gate === undefined) return {};
    if (gate.state !== 'ready' || gate.connection.id !== run.connection) {
      throw new RunRefused(fnError('retry', `${fn.name} was started to act as an account that is no longer connected or shared with you; ask again.`, 'unavailable'));
    }
    return { connection: await this.#deps.connections.forRun(gate.connection, turn.user.id) };
  }

  /** Who and when a run is for, as its system reads it (`RunInfo`). */
  info(run: Run): Promise<RunInfo> {
    return this.#info(run);
  }

  async #info(run: Run, known?: Turn): Promise<RunInfo> {
    const turn = known ?? (await this.#turn(run));
    const parent = run.parent === undefined ? undefined : await this.get(run.parent);
    const connection = this.#deps.link.connection(run.system, run.instance);
    const inChat = chatOwn(run, parent);
    const watched = inChat && run.session !== undefined && await this.#deps.presence.active(run.session);
    return {
      id: run.id,
      fn: run.fn,
      turn: run.turn,
      ...(run.parent === undefined ? {} : { parent: run.parent }),
      ...(run.session === undefined ? {} : { session: run.session }),
      user: turn.user,
      time: timeInfo(this.#deps.clock(), turn.user.timeZone),
      system: {
        name: run.system,
        instance: run.instance ?? connection?.instance ?? MAIN_INSTANCE,
        boot: connection?.boot ?? HUB_SYSTEM,
        ...(parent === undefined ? {} : { from: { system: parent.system, fn: parent.fn, run: parent.id } }),
      },
      caller: run.caller,
      attempt: run.attempt,
      priority: run.priority,
      ...(watched ? { watched } : {}),
      ...(inChat ? { inChat } : {}),
    };
  }

  async #turn(run: Run): Promise<Turn> {
    const turn = await this.#deps.store.table('turns').get(run.turn);
    if (turn === undefined) throw new Error(`run ${run.id} names no turn ${run.turn}`);
    return turn;
  }

  /** The child calls of a run that already finished, by key (what a resumed fn gets back instead of calling again). */
  async #finishedCalls(parent: RunId): Promise<Record<string, RunSettled>> {
    const calls: Record<string, RunSettled> = {};
    for await (const child of rows(this.#deps.store.table('runs'), { where: { parent } })) {
      if (isSettled(child.status) && child.outcome !== undefined) calls[child.key] = settledOf(child.outcome, child.id);
    }
    return calls;
  }

  /** A parent's existing child under a key. */
  async #child(parent: RunId, key: string): Promise<Run | undefined> {
    const page = await this.#deps.store.table('runs').find({ where: { parent, key }, limit: 1 });
    return page.items[0];
  }

  /**
   * Whether a test call (or a child of one) may run a fn that is unavailable: only when the one thing keeping it off is
   * that its executing system is installed and not live yet. A fn switched off, a system paused or away, and anything on
   * a live system (held for review, a kind switched off) stays unavailable to tests too.
   */
  async #testable(fn: FnRecord): Promise<boolean> {
    if (fn.disabled) return false;
    const system = SystemName.parse(executingSystem(fn));
    const record = await this.#deps.store.table('systems').get(system);
    return record?.stage === 'installed' && systemAvailability(system, record, { staged: false }) === true;
  }

  /**
   * A child call must be to one of its parent's declared deps. Agents call what their tools allow (checked by the agent
   * loop), and the hub's own fns call what the hub's code does (`hub/resource_import` fetching a URL through
   * `web/fetch_raw`): no system declares those.
   */
  async #checkDep(parent: Run, fn: FnRecord): Promise<void> {
    if (parent.kind === AGENT_KIND || parent.system === HUB_SYSTEM) return;
    const parentFn = await this.#deps.catalog.fn(parent.fn);
    if (parentFn?.decl.deps.includes(fn.name) !== true) {
      throw new RunRefused(fnError('fatal', `${parent.fn} doesn't declare ${fn.name} as a dep, so it can't call it.`, 'not-a-dep'));
    }
  }

  /**
   * A system run sent again after a restart (a code fn) replays its calls by key. The agent runs it was waiting on
   * (a saved llm fn, still going) are kept here until it calls them again (`start` finds the child by its key).
   */
  async #awaitReattach(run: Run): Promise<boolean> {
    const children = await allRows(this.#deps.store.table('runs'), { where: { parent: run.id } });
    const waiting = children.filter((child) => child.kind === AGENT_KIND && !isSettled(child.status)).map((child) => child.id);
    if (waiting.length > 0) this.#reattach.set(run.id, new Set(waiting));
    return waiting.length > 0;
  }

  /**
   * A restarted run settling with agent runs it never picked up again: they are cancelled (nothing waits for them now),
   * and a failure says the hub restart stopped it, so its caller runs it again (`interrupted`).
   */
  async #unattached(id: RunId, outcome: OutcomeWire): Promise<OutcomeWire> {
    const left = this.#reattach.get(id);
    this.#reattach.delete(id);
    if (left === undefined || left.size === 0) return outcome;
    const run = await this.get(id);
    const names: string[] = [];
    for (const child of left) {
      const row = await this.get(child);
      if (row === undefined || isSettled(row.status)) continue;
      names.push(row.fn);
      await this.cancel(child, run?.actor ?? row.actor);
    }
    if (names.length === 0 || outcome.status !== 'failed') return outcome;
    return { status: 'failed', error: fnError('caller', `${run?.fn ?? 'The run'} was stopped by a hub restart while it waited on ${[...new Set(names)].join(', ')}. Run it again.`, INTERRUPTED_CODE) };
  }

  /**
   * Refuse an agent's run that would nest too deep: more agent runs in its chain than `FNLOOM_AGENT_MAX_DEPTH` (the chat
   * agent counts, and a code run between them doesn't reset the count), or more copies of the same fn above it than its
   * payload's `selfCalls` allows (0 when absent). Refused before anything is written: no run, no approval. The caller is
   * told which limit stopped it and to finish with what it has (product's `agentChainRefusal`).
   */
  /**
   * A call a subagent's own agent makes must be to a fn its session's fn lists allow (`subagentAllows`), and
   * `hub/subagent` only while it may still hand work on. Its prompt never offers it anything else; this holds even
   * when the model names one anyway. Calls further down (a fn it called calling its deps) are their fns' own.
   */
  async #checkSubagentFn(parent: Run, fn: FnRecord): Promise<void> {
    if (!isSubagentAgent(parent) || parent.session === undefined) return;
    const scope = (await this.#deps.store.table('sessions').get(parent.session))?.subagent;
    if (scope === undefined || subagentAllows(scope, fn.name)) return;
    throw new RunRefused(fnError('caller', `${fn.name} can't be used here: ${subagentRefusal(scope, fn.name)}.`, 'outside-subagent'));
  }

  async #checkAgentDepth(parent: Run, fn: FnRecord): Promise<void> {
    const max = this.#deps.settings.execution.FNLOOM_AGENT_MAX_DEPTH;
    let agents = 1;
    let copies = 0;
    let run: Run | undefined = parent;
    for (let depth = 0; run !== undefined && depth < MAX_VIA_DEPTH; depth++) {
      if (run.kind === AGENT_KIND) agents += 1;
      if (run.fn === fn.name) copies += 1;
      run = run.parent === undefined ? undefined : await this.#deps.store.table('runs').get(run.parent);
    }
    const allowed = selfCallsOf(fn);
    // a subagent's own agent (`hub/subagent` starts the chat's agent again) is handed work, not calling itself: only
    // the hub's nesting limit holds it
    if (copies > allowed && parent.fn !== SUBAGENT_FN) {
      throw new RunRefused(fnError('caller', allowed === 0
        ? `${fn.name} can't call itself: it is already running above this call. Finish with what you have instead.`
        : `${fn.name} may call itself only ${String(allowed)} time${allowed === 1 ? '' : 's'} deep, and that is used up here. Finish with what you have instead.`, AGENT_DEPTH));
    }
    if (agents > max) {
      throw new RunRefused(fnError('caller', `${fn.name} was not called: ${String(max)} agents are already working one inside another here, which is the hub's limit. Finish with what you have instead of handing the work on.`, AGENT_DEPTH));
    }
  }

  /**
   * Another hub may have settled a run this hub waits for (its child ran there): read it again, and answer its waiters
   * when it has settled. Called when another hub's run event arrives, and every few seconds while there are waiters.
   */
  async checkWaiter(id: RunId): Promise<void> {
    const settling = this.#settleWaiters.get(id);
    if (settling !== undefined) {
      const run = await this.#deps.store.table('runs').get(id);
      if (run !== undefined && isSettled(run.status) && this.#settleWaiters.get(id) === settling) {
        this.#settleWaiters.delete(id);
        settling.resolve(settledOf(run.outcome, run.id));
      }
    }
    const entry = this.#waiters.get(id);
    if (entry === undefined) return;
    const run = await this.#deps.store.table('runs').get(id);
    if (run === undefined || this.#waiters.get(id) !== entry) return;
    if (isSettled(run.status)) {
      this.#waiters.delete(id);
      entry.resolve(settledOf(run.outcome, run.id));
    } else if (run.background) {
      this.#waiters.delete(id);
      entry.resolve({ status: 'background', run: run.id });
    }
  }

  /** Check every waiter against the store (`checkWaiter`). */
  async checkWaiters(): Promise<void> {
    for (const id of new Set([...this.#waiters.keys(), ...this.#settleWaiters.keys()])) await this.checkWaiter(id);
  }

  #waitFor(run: Run): Promise<RunSettled> {
    if (isSettled(run.status)) return Promise.resolve(settledOf(run.outcome, run.id));
    if (run.background) return Promise.resolve({ status: 'background', run: run.id });
    let entry = this.#waiters.get(run.id);
    if (entry === undefined) {
      entry = waiter();
      this.#waiters.set(run.id, entry);
    }
    return entry.promise;
  }

  #enqueue(run: Run, delay?: number): void {
    this.#jobs.set(run.id, this.#deps.queues.enqueueRun({ run: run.id, priority: run.priority }, { tags: runTags(run), ...(delay === undefined ? {} : { delay }) }));
  }

  #executor(fn: FnRecord): RunExecutor {
    const kind = executorKind(fn);
    const executor = this.#executors.get(kind);
    if (executor === undefined) throw new Error(`no executor for ${kind} runs`);
    return executor;
  }

  /**
   * A call starts waiting for a person (`key`: its approval, or a question it asked while it ran): its turn and the
   * turns above it pause, so the wait doesn't use up their time (Phase 1 item 7b, decided: the clock pauses). The
   * deadlines of their runs are held until the last wait in each ends.
   */
  async personWaitStarted(run: RunId, key: string): Promise<void> {
    if (this.#waits.has(key)) return;
    const row = await this.get(run);
    if (row === undefined) return;
    const since = this.#deps.clock();
    const turns = await this.#turnChain(row.turn);
    this.#waits.set(key, { run, fn: row.fn, turns, since });
    for (const turn of turns) {
      const paused = this.#paused.get(turn) ?? { since, waits: new Set<string>() };
      paused.waits.add(key);
      this.#paused.set(turn, paused);
    }
    // the deadlines of the runs of the paused turns are held, and the waiting run's own (its fn's timeout too): the
    // hub's timers here, and the system's own timer of a system run (`deadline` on the link)
    for (const [held, turn] of this.#armedTurn) {
      if ((!turns.includes(turn) && held !== run) || !this.#deadlines.armed(held)) continue;
      this.#deadlines.disarm(held);
      this.#held.set(held, turn);
      void this.#tellDeadline(held, null);
    }
    this.#deps.log.info('run.person-wait', { run, key, turns: turns.length });
  }

  /**
   * A wait for a person ended (answered, expired, or its run stopped): the run's `waited` grows by it, each turn no
   * other wait holds adds its paused time to `waited` (its deadline moves on by as much) and its runs' deadlines are
   * armed again. The ms waited, or undefined when no such wait was open.
   */
  async personWaitEnded(key: string): Promise<number | undefined> {
    const wait = this.#waits.get(key);
    if (wait === undefined) return undefined;
    this.#waits.delete(key);
    const { store, clock, catalog } = this.#deps;
    const now = clock();
    const waited = Math.max(0, now - wait.since);
    const run = await store.table('runs').get(wait.run);
    if (run !== undefined) await store.table('runs').update(run.id, { waited: (run.waited ?? 0) + waited });
    for (const id of wait.turns) {
      const paused = this.#paused.get(id);
      if (paused === undefined) continue;
      paused.waits.delete(key);
      if (paused.waits.size > 0) continue;
      this.#paused.delete(id);
      const turn = await store.table('turns').get(id);
      if (turn === undefined) continue;
      const resumed = await store.table('turns').update(id, { waited: (turn.waited ?? 0) + Math.max(0, now - paused.since) });
      const title = await this.#subagentTitle(resumed);
      for (const [held, of] of [...this.#held]) {
        if (of !== id || this.#waitingItself(held)) continue;
        this.#held.delete(held);
        const going = await this.get(held);
        const fn = going === undefined ? undefined : await catalog.fn(going.fn);
        if (going === undefined || fn === undefined || (going.status !== 'running' && going.status !== 'waiting')) continue;
        const deadline = runDeadline(this.#startOf(going, now), resumed, fn);
        this.#watch(going, resumed, fn, deadline, title);
        void this.#tellDeadline(held, deadline.at);
      }
    }
    this.#lastWait.set(wait.run, { fn: wait.fn, waited, at: now });
    this.#deps.log.info('run.person-wait-ended', { run: wait.run, key, waited });
    return waited;
  }

  /** Whether a run has a wait for a person of its own open (a question it asked). */
  #waitingItself(run: RunId): boolean {
    for (const wait of this.#waits.values()) { if (wait.run === run) return true; }
    return false;
  }

  /**
   * When a run's own time started, for its fn's timeout: its start, moved on by what it waited for a person while it
   * ran (its approval's wait came before it started).
   */
  #startOf(run: Run, now: number): number {
    const beforeStart = run.approvedAt === undefined ? 0 : Math.max(0, run.approvedAt - run.createdAt);
    return (run.startedAt ?? now) + Math.max(0, (run.waited ?? 0) - beforeStart);
  }

  /**
   * Tell a system run's system that its deadline is held (`null`) or set again: the system keeps its own timer from
   * the run request, and a system too old to know `deadline` keeps that one (the hub's own timer still says why).
   */
  async #tellDeadline(id: RunId, at: number | null): Promise<void> {
    const run = await this.get(id);
    if (run === undefined || run.system === HUB_SYSTEM) return;
    const connection = this.#deps.link.connection(run.system, run.instance);
    if (connection === undefined) return;
    try {
      await connection.peer.call('deadline', { run: id, at });
    } catch (error) {
      this.#deps.log.debug('run.deadline-not-told', { run: id, system: run.system, error: messageOf(error) });
    }
  }

  /** The waits for a person still open for a run, ended (it is settling); the longest one, with its fn. */
  async #endWaitsOf(run: RunId): Promise<{ fn: QualifiedName; waited: number } | undefined> {
    let longest: { fn: QualifiedName; waited: number } | undefined;
    for (const [key, wait] of [...this.#waits]) {
      if (wait.run !== run) continue;
      const waited = await this.personWaitEnded(key);
      if (waited !== undefined && (longest === undefined || waited > longest.waited)) longest = { fn: wait.fn, waited };
    }
    this.#armedTurn.delete(run);
    this.#held.delete(run);
    // a wait that ended as the run was stopped (its question gave way when the run timed out) still counts
    const last = this.#lastWait.get(run);
    this.#lastWait.delete(run);
    if (longest === undefined && last !== undefined && this.#deps.clock() - last.at <= RECENT_WAIT) return { fn: last.fn, waited: last.waited };
    return longest;
  }

  /**
   * The turn's time limit as the structured limit a timeout carries (`FnError.limit`): a subagent's time for a
   * subagent's turn, else the turn's. For a run stopped while it waited for a person whose stop didn't say which limit.
   */
  async #turnTimeLimit(id: RunId): Promise<LimitHit | undefined> {
    const run = await this.get(id);
    const turn = run === undefined ? undefined : await this.#deps.store.table('turns').get(run.turn);
    if (run === undefined || turn === undefined) return undefined;
    const where = { run: run.id, turn: turn.id, ...(turn.session === undefined ? {} : { session: turn.session }) };
    const from = turn.limits.turnFrom === undefined ? {} : { from: turn.limits.turnFrom.time };
    return turn.parentTurn === undefined
      ? limitHit('turn-time', turn.limits.turn.time, { fn: run.fn, where: { place: 'turn', ...where }, ...from })
      : limitHit('subagent-time', turn.limits.turn.time, { fn: run.fn, where: { place: 'subagent', ...where }, ...from });
  }

  /** The time a turn has left now, in ms (never below 0): its budget, less what it has used, waits for a person not counted. */
  #timeLeft(turn: Turn): number {
    return Math.max(0, Math.round((turn.continuedAt ?? turn.createdAt) + turn.limits.turn.time + (turn.waited ?? 0) - this.#deps.clock()));
  }

  /** A turn and the turns above it (a subagent's turn, then the turn that started it, ...). */
  async #turnChain(first: TurnId): Promise<TurnId[]> {
    const chain: TurnId[] = [];
    let id: TurnId | undefined = first;
    for (let depth = 0; id !== undefined && depth < MAX_VIA_DEPTH && !chain.includes(id); depth++) {
      chain.push(id);
      id = (await this.#deps.store.table('turns').get(id))?.parentTurn;
    }
    return chain;
  }

  /** An approval was answered: queue the run, or fail it. */
  async #approved(id: RunId, approved: boolean, decided: { by: ActorId; reason?: string | undefined } | undefined): Promise<void> {
    await this.personWaitEnded(`approval:${id}`);
    const run = await this.get(id);
    if (run?.status !== 'awaiting-approval') return;
    if (approved) {
      this.#enqueue(await this.#moveTo(run, { status: 'queued', approvedAt: this.#deps.clock() }));
      return;
    }
    // the caller (a model, most often) hears who declined and why, so it can say so or ask differently
    const who = decided === undefined ? undefined : (await this.#deps.store.table('actors').get(decided.by))?.name;
    const reason = decided?.reason?.trim() ?? '';
    const message = `Declined by ${who ?? 'the approver'}${reason === '' ? ' (no reason given).' : `: ${reason}`}`;
    // a declined run did not fail: it is cancelled, with who declined and why in its errors and the caller's reply
    await this.settle(id, { status: 'cancelled', error: fnError('caller', message, DECLINED_CODE) });
  }

  /**
   * Charge a run: its own cost and total, and every ancestor's total, go up by `cost` in one transaction, each as an
   * increment in the database (`totalCost = totalCost + cost`), never a read and a write of the sum. Sibling runs (a
   * model's parallel tool calls, subagents) charging the same parent at once all count: the parent's `totalCost` feeds
   * the subagent wrap-up, an llm fn's `maxSpend` and the cost a chat shows. Each changed run's cost goes out after.
   */
  async #charge(run: Run, cost: Usd): Promise<void> {
    if (cost === 0) return;
    const charged = await this.#deps.store.tx(async (tx) => this.#chargeIn(tx.table('runs'), run, cost));
    for (const updated of charged) this.#publish(updated, { type: 'cost', cost: updated.cost, total: updated.totalCost });
  }

  /**
   * A settling run's charge and its new status, in one transaction: both land or neither does, so a settle that fails
   * part way (or a hub that stops between them) never leaves the cost charged without the status that goes with it,
   * and a later settle of the same run can't charge it twice. The status write reads the row after the charge (and
   * after any child's charge made meanwhile), so it keeps every total.
   */
  async #chargeAndMove(run: Run, cost: Usd, patch: Partial<Run> & Pick<Run, 'status'>, fn?: FnRecord): Promise<Run> {
    const move = await this.#moveFields(run, patch, fn);
    const { charged, updated } = await this.#deps.store.tx(async (tx) => {
      const runs = tx.table('runs');
      const charged = cost === 0 ? [] : await this.#chargeIn(runs, run, cost);
      return { charged, updated: await runs.update(run.id, move.fields) };
    });
    for (const changed of charged) {
      const latest = changed.id === updated.id ? updated : changed;
      this.#publish(latest, { type: 'cost', cost: latest.cost, total: latest.totalCost });
    }
    this.#moved(updated, move.text);
    return updated;
  }

  /** `#charge`'s writes, inside a transaction the caller opened: the changed runs, as they are after. */
  async #chargeIn(runs: RunsTable, run: Run, cost: Usd): Promise<Run[]> {
    // the chain up (a run's parent never changes, so walking it is safe), each run once
    const chain: RunId[] = [];
    for (let parent = run.parent; parent !== undefined && !chain.includes(parent);) {
      const above = await runs.get(parent);
      if (above === undefined) break;
      chain.push(above.id);
      parent = above.parent;
    }
    await runs.incrementWhere({ id: run.id }, { cost, totalCost: cost });
    for (let at = 0; at < chain.length; at += CHARGE_CHUNK) await runs.incrementWhere({ id: { in: chain.slice(at, at + CHARGE_CHUNK) } }, { totalCost: cost });
    const after: Run[] = [];
    for (const id of [run.id, ...chain]) {
      const row = await runs.get(id);
      if (row !== undefined) after.push(row);
    }
    return after;
  }

  /**
   * Rewrite a run whole, from the row as it is inside one transaction (for a change that takes fields off, which a
   * patch can't): never a copy read earlier, whose cost and total a child's charge may have moved since. Undefined
   * when the run is gone.
   */
  async #rewrite(id: RunId, change: (run: Run) => Run): Promise<Run | undefined> {
    return this.#deps.store.tx(async (tx) => {
      const runs = tx.table('runs');
      const fresh = await runs.get(id);
      return fresh === undefined ? undefined : runs.put(change(fresh));
    });
  }

  /** A turn's root agent run settled: the turn has ended (chat settles the turns of fns people run themselves). */
  async #settleTurn(run: Run): Promise<void> {
    // a subagent's agent ends its own turn, in its own chat, though it runs under the `hub/subagent` run
    if (isSubagentAgent(run)) {
      const status = run.status === 'done' || run.status === 'undone' ? 'done' : run.status === 'cancelled' ? 'cancelled' : 'failed';
      await this.#deps.turns.settle(run.turn, status);
      return;
    }
    if (run.parent !== undefined) return;
    // a system's own turn, made for a run it proposed, ends with that run
    const proposed = run.key.startsWith(PROPOSED_KEY);
    if (!proposed && (run.session === undefined || run.kind !== AGENT_KIND)) return;
    const status = run.status === 'done' || run.status === 'undone' ? 'done' : run.status === 'cancelled' ? 'cancelled' : 'failed';
    await this.#deps.turns.settle(run.turn, status);
  }

  /** A new run stamped with this hub (`Run.host`), when hubs are told apart. */
  #hosted(run: Run): Run {
    const host = this.#deps.host;
    return host === undefined ? run : { ...run, host: host.boot };
  }

  /**
   * The run, if this hub may recover it (its own, from before hosts, or its hub is gone), stamped as this hub's; else
   * undefined (another running hub has it, or another hub just took it over).
   */
  async #claim(run: Run): Promise<Run | undefined> {
    const host = this.#deps.host;
    if (host === undefined) return run;
    if (!await host.claim(run)) return undefined;
    return run.host === host.boot ? run : this.#deps.store.table('runs').update(run.id, { host: host.boot });
  }

  /** Recover the runs of a hub that has gone (another hub's lease lapsed): resend its system runs that wait, as at a start. */
  async takeOver(systems: readonly string[]): Promise<void> {
    for (const system of systems) await this.resend(system);
  }

  /** Move a run to a new status (with what changes alongside), worded for its phase, stored and published. */
  async #moveTo(run: Run, patch: Partial<Run> & Pick<Run, 'status'>, fn?: FnRecord): Promise<Run> {
    const move = await this.#moveFields(run, patch, fn);
    const updated = await this.#deps.store.table('runs').update(run.id, move.fields);
    this.#moved(updated, move.text);
    return updated;
  }

  /** What a move to a new status writes: the patch, the hub that has it now, and its wording. */
  async #moveFields(run: Run, patch: Partial<Run> & Pick<Run, 'status'>, fn?: FnRecord): Promise<{ fields: Partial<Run>; text: Run['text'] }> {
    // a declined run carries who declined it and why, so a system that proposed it hears the reason
    const declined = patch.outcome?.status === 'cancelled' && patch.outcome.error?.code === DECLINED_CODE ? patch.outcome.error.message : undefined;
    const text = declined === undefined ? await this.#wording.text(run, patch, fn) : { phase: 'failed' as const, one: declined, many: declined };
    // a run going on (queued, running, waiting) is this hub's from now on; a settled one keeps who ran it
    const host = this.#deps.host === undefined || isSettled(patch.status) ? {} : { host: this.#deps.host.boot };
    return { fields: text === undefined ? { ...patch, ...host } : { ...patch, ...host, text }, text };
  }

  /** A move stored: it goes out to listeners, and the wording learns of it. */
  #moved(updated: Run, text: Run['text']): void {
    this.#publish(updated, statusUpdate(updated.status, text));
    this.#wording.after(updated, text);
  }

  #publish(run: Run, update: RunUpdate): void {
    this.#deps.bus.publish('run.update', { run: run.id, fn: run.fn, update, ...(run.session === undefined ? {} : { session: run.session }) });
  }
}

/** A refused outcome's words, for an answer refused with them. */
function outcomeWords(outcome: OutcomeWire): string {
  if (outcome.status === 'invalid-input') return outcome.invalid.problems.map(problemLine).join('; ');
  return 'error' in outcome && outcome.error !== undefined ? outcome.error.message : `It was ${outcome.status}.`;
}

/** JSON with object keys in order, so two args that differ only in key order read the same. */
function stableJson(value: Json): string {
  const sorted = (v: Json): Json => {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(sorted);
    return Object.fromEntries(Object.keys(v).sort().map((key) => [key, sorted(v[key] ?? null)]));
  };
  return JSON.stringify(sorted(value));
}

/** Whether two lists of sensitivity flags name the same files with the same access and action. */
function sameFlags(a: readonly SensitivityFlag[], b: readonly SensitivityFlag[]): boolean {
  const keys = (flags: readonly SensitivityFlag[]): string => [...new Set(flags.map((f) => `${f.access}:${f.action}:${f.path}`))].sort().join('\n');
  return keys(a) === keys(b);
}

/**
 * A run stopped by a time limit while it waited for a person says so: "stopped by the time limit while fs/bash waited
 * for approval for 24m", not only that it was stopped (Phase 1 item 7b). A stop that didn't say which limit it hit (a
 * system's own timer) carries the turn's time limit (`limit`), so the chat offers to change it like any other.
 */
function waitedOutcome(outcome: OutcomeWire, waiting: { fn: QualifiedName; waited: number } | undefined, limit?: LimitHit): OutcomeWire {
  if (waiting === undefined || outcome.status !== 'failed' || outcome.error.code !== 'timeout') return outcome;
  const minutes = Math.round(waiting.waited / 60_000);
  const how = minutes >= 1 ? `${String(minutes)}m` : `${String(Math.round(waiting.waited / 1_000))}s`;
  return {
    ...outcome,
    error: { ...outcome.error, ...(outcome.error.limit === undefined && limit !== undefined ? { limit } : {}), message: `${outcome.error.message} It was stopped by the time limit while ${waiting.fn} waited for approval for ${how}.` },
  };
}
