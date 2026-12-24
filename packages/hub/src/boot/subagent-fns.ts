/**
 * `hub/subagent`: hand a piece of work to a fresh chat agent (`core/subagent.ts`, `chat/subagents.ts`).
 *
 * The run works out what the subagent may do before anything starts:
 * - **How deep.** Its level is one more than the chat it is called from (a subagent's chat is level 1, and so on); past
 *   `FNLOOM_SUBAGENT_MAX_DEPTH`, or from a subagent its caller gave no `limits.depth`, it is refused (`subagent-depth`)
 *   with its caller told to do the work itself. `FNLOOM_AGENT_MAX_DEPTH` holds as for any agent.
 * - **Which fns.** Every list its caller's chat was held to, the fns of an agent outside a chat that called it (a saved
 *   llm fn's own list), the deps of a system's fn that called it (with the fns its caller handed it in the arg it
 *   declares, `FnDecl.passesFns`, and then what that caller was held to as well), what a hub MCP that called it exposes,
 *   and its own `fns`: a fn it uses must match each.
 *   An exact name that names no fn the person may use is refused as invalid input, so the model fixes it.
 * - **Its limits.** Its own time and spend, not what the calling turn has left: what was asked, else the hub's
 *   defaults for subagents (the admin's, else `FNLOOM_SUBAGENT_TIME` and `FNLOOM_SUBAGENT_COST`). Out of the box there is no
 *   ceiling; one an admin set (`LimitSettings.subagent`, `limit-settings.ts`) holds, and a limit asked over it is lowered
 *   to it and the result says so (`notes`). Each limit records where it came from (`limits.from`). No step limit unless one is asked for
 *   (or the admin sets a default): steps count rounds of fn calls, never model calls or their retries. Its spend still
 *   adds to the calling turn's and the chat's totals, and the person's budgets hold each of its model calls.
 * - **Its model**, a category the hub has or a model it offers (one ZDR rules out is refused).
 *
 * Then it starts the subagent (its chat, its turn, its agent run as this run's child) and waits for it. While it works,
 * the subagent's steps show as this run's progress, and the text it writes as this run's stream, so the caller's card
 * shows it working. Cancelling this run cancels the subagent (its calls and queued model calls go with it). When the
 * hub restarts meanwhile, this run is sent again and picks up the same subagent (`existing`).
 *
 * Its result: the subagent's answer (what it wrote so far when it stopped), how it ended and why, the fns it called,
 * its steps, model calls, tokens, cost and time, its run and chat, and the limits it ran under.
 */
import type { NotificationInput } from '../chat/index.ts';
import {
  formatCost, isSettled, LIMIT_ENV_DEFAULTS, LIMIT_FIELDS, limitValueText, limitWords, namesModel, withinCeiling, type LimitField, type LoweredLimit, QualifiedName, SUBAGENT_DEPTH, SubagentResult, fnPattern, subagentModelChoice,
  type InputProblem, type Json, type ModelChoice, type ResolvedLimits, type Run, type RunId, type RunSettled, type Session, type SessionId, type SubagentArgs, type SubagentCall, type SubagentResolvedLimits,
  type SubagentScope, type SubagentStatus, type Turn,
} from '@fnloom/core';
import { hub, LlmPayloadType, parseValue } from '@fnloom/sdk';
import type { AccessScope } from '../access/index.ts';
import type { Catalog } from '../catalog/index.ts';
import type { EventBus } from '../bus.ts';
import { SubagentNotResumable, type StoreSubagentService } from '../chat/subagents.ts';
import { AGENT_KIND } from '../execution/index.ts';
import { fnError, RunRefused } from '../execution/errors.ts';
import { InvalidArgs, type HubFnCtx, type HubFns } from '../execution/executors.ts';
import type { EngineModel } from '../execution/ports.ts';
import type { Ledger } from '../execution/index.ts';
import { isSubagentAgent, type HubRunService } from '../execution/runs.ts';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';
import { HUB_SYSTEM } from '../catalog/availability.ts';
import { readLimitSettings } from '../execution/limit-settings.ts';

/** What `hub/subagent` reads, each looked up when it runs. */
export interface SubagentFnDeps {
  readonly store: () => HubStore;
  readonly catalog: () => Pick<Catalog, 'fn'>;
  readonly access: (actor: Run['actor']) => Promise<AccessScope>;
  readonly runs: () => Pick<HubRunService, 'get' | 'wait' | 'cancel' | 'progress' | 'stream'>;
  readonly subagents: () => Pick<StoreSubagentService, 'start' | 'existing' | 'resume' | 'stopped'>;
  /** The chat models the hub offers now, with their ZDR marks. */
  readonly models: () => Promise<readonly EngineModel[]>;
  readonly bus: () => EventBus;
  /** `FNLOOM_SUBAGENT_MAX_DEPTH`. */
  readonly maxDepth: () => number;
  /** What the calling turn's token and call caps have left. */
  readonly ledger: () => Pick<Ledger, 'remaining'>;
  /** The hub's clock (the progress bar's time); `Date.now` when absent. */
  readonly clock?: () => number;
  /** Tell a person something in their Inbox (a subagent working on its own that stopped at a limit). */
  readonly notify?: (input: NotificationInput) => Promise<unknown>;
  /** What the hub MCP a run's caller acts as exposes (undefined for any other caller): a subagent it starts keeps to it. */
  readonly mcpScope?: (caller: Run['caller']) => Promise<{ readonly fns: ReadonlySet<string> } | undefined>;
}

/** A refusal the calling model reads, with what to do instead. */
function refuse(message: string, code: string): never {
  throw new RunRefused(fnError('caller', message, code));
}

/** The answer a run settled with, as text. */
function answerOf(result: unknown): string {
  return typeof result === 'string' ? result : JSON.stringify(result);
}

/** The words a stopped agent's message ends with (`agent.ts`), left out of what it had written. */
function closingLine(text: string): boolean {
  return text === 'Cancelled.' || text.startsWith('I couldn\'t finish: ');
}

/** Register `hub/subagent`. */
export function registerSubagentFns(fns: HubFns, deps: SubagentFnDeps): void {
  fns.register(hub.fns.subagent, async (args, ctx) => subagent(deps, args, ctx));
}

/** `hub/subagent`: start the subagent (or pick up the one this run started before a restart), wait, report. */
async function subagent(deps: SubagentFnDeps, args: SubagentArgs, ctx: HubFnCtx): Promise<SubagentResult> {
  const store = deps.store();
  const runs = deps.runs();
  const info = ctx.request.run;
  const self = await runs.get(info.id);
  const turn = await store.table('turns').get(info.turn);
  if (self === undefined || turn === undefined) throw new Error(`run ${info.id} has no turn ${info.turn}`);
  const session = info.session === undefined ? undefined : await store.table('sessions').get(info.session);
  const again = await deps.subagents().existing(info.id);
  let agent: RunId;
  let chat: SessionId;
  let settled: Promise<RunSettled>;
  let scope: SubagentScope;
  if (again?.session?.subagent !== undefined) {
    agent = again.run.id;
    chat = again.session.id;
    scope = again.session.subagent;
    settled = runs.wait(agent);
  } else if (args.resume !== undefined) {
    // carry on a stopped subagent: its chat and what it found stay; it keeps the fns it was held to unless new ones are given
    const previous = await deps.subagents().stopped(args.resume, turn.user.id).catch((error: unknown) => {
      if (error instanceof SubagentNotResumable) throw new InvalidArgs([{ path: 'resume', message: error.message }]);
      throw error;
    });
    scope = await scopeOf(deps, { ...args, ...(args.fns === undefined && previous.subagent?.limits.fns !== undefined ? { fns: previous.subagent.limits.fns } : {}) }, { self, turn, session });
    const started = await deps.subagents().resume({
      run: self, turn, session, scope, limits: turnLimits(turn.limits, scope.limits), resume: args.resume,
      ...(scope.limits.model === undefined ? {} : { model: await modelChoice(store, scope.limits.model) }), command: args.command,
    });
    agent = started.run;
    chat = started.session;
    settled = started.settled;
  } else {
    scope = await scopeOf(deps, args, { self, turn, session });
    const started = await deps.subagents().start({
      run: self, turn, session, scope, limits: turnLimits(turn.limits, scope.limits),
      ...(scope.limits.model === undefined ? {} : { model: await modelChoice(store, scope.limits.model) }), command: args.command,
    });
    agent = started.run;
    chat = started.session;
    settled = started.settled;
  }
  // cancelling this run cancels the subagent (its calls and its queued model calls go with it)
  const cancel = (): void => { void runs.cancel(agent, info.user.id).catch(() => undefined); };
  if (ctx.signal.aborted) cancel();
  else ctx.signal.addEventListener('abort', cancel, { once: true });
  const stopFollowing = follow(deps, self, { agent, chat, steps: scope.limits.maxSteps });
  try {
    const outcome = await settled;
    const result = await resultOf(deps, { agent, chat, scope, outcome });
    await tellStopped(deps, { self: info.id, agent, chat, parent: scope.chat, user: info.user.id, outcome });
    return result;
  } finally {
    stopFollowing();
    ctx.signal.removeEventListener('abort', cancel);
  }
}

/** What the subagent may do: its level and how deep it may go on, its fn lists and its limits. Refused when it can't start. */
async function scopeOf(
  deps: SubagentFnDeps, args: SubagentArgs,
  at: { self: Run; turn: Turn; session: Session | undefined },
): Promise<SubagentScope> {
  const { self, turn, session } = at;
  const above = session?.subagent;
  const max = deps.maxDepth();
  const level = (above?.level ?? 0) + 1;
  if (above !== undefined && above.depthLeft < 1) {
    refuse('hub/subagent was not started: you are a subagent, and your caller did not let you start subagents of your own. Do the work yourself, or finish with what you have.', SUBAGENT_DEPTH);
  }
  if (level > max) {
    refuse(`hub/subagent was not started: ${String(max)} subagents are already working one inside another here, which is the hub's limit. Do the work yourself, or finish with what you have.`, SUBAGENT_DEPTH);
  }
  const depthLeft = Math.max(0, Math.min(args.limits?.depth ?? 0, max - level, above === undefined ? Number.POSITIVE_INFINITY : above.depthLeft - 1));
  const lists = [...(above?.fns ?? [])];
  const called = await callerLists(deps, self);
  lists.push(...called.lists);
  // started through a hub MCP: never more than it exposes
  for (const caller of above === undefined ? called.callers : []) {
    const mcp = await deps.mcpScope?.(caller);
    if (mcp !== undefined) lists.push([...mcp.fns]);
  }
  if (args.fns !== undefined) {
    const own = args.fns.map(fnPattern);
    await checkNames(deps, own, turn.user.id);
    lists.push(own);
  }
  const asked = args.limits;
  const model = asked?.model;
  if (model !== undefined) await checkModel(deps, model);
  // its own time and spend (never what the calling turn has left); out of the box there is no ceiling, so what is
  // asked for is what it gets; asked over a ceiling an admin set, it is lowered to it and the caller is told
  const { defaults, ceilings } = (await readLimitSettings(deps.store())).effective.subagent;
  const asks: Record<LimitField, number | undefined> = { time: asked?.timeout, cost: asked?.maxSpend, steps: asked?.maxSteps, tokens: asked?.maxTokens, calls: asked?.maxCalls };
  const lowered: LoweredLimit[] = [];
  const from: NonNullable<SubagentResolvedLimits['from']> = {};
  const got: Partial<Record<LimitField, number | undefined>> = {};
  for (const field of LIMIT_FIELDS) {
    const ceiling = ceilings[field].value;
    const held = withinCeiling(asks[field], defaults[field].value, ceiling);
    got[field] = held.value;
    if (held.lowered !== undefined && ceiling !== undefined) lowered.push({ limit: field, asked: held.lowered, ceiling });
    if (held.value === undefined) continue;
    const wanted = asks[field] ?? defaults[field].value;
    from[field] = wanted !== held.value ? 'ceiling' : asks[field] !== undefined ? 'asked' : defaults[field].from;
  }
  const limits: SubagentResolvedLimits = {
    // time and spend always have a default (an env var's at the least)
    maxSpend: got.cost ?? LIMIT_ENV_DEFAULTS.subagent.cost,
    timeout: got.time ?? LIMIT_ENV_DEFAULTS.subagent.time,
    ...optional('maxTokens', got.tokens),
    ...optional('maxCalls', got.calls),
    ...optional('maxSteps', got.steps),
    ...(lowered.length === 0 ? {} : { lowered }),
    from,
    depth: depthLeft,
    ...(model === undefined ? {} : { model }),
    ...(args.fns === undefined ? {} : { fns: args.fns.map(fnPattern) }),
  };
  const chat = above === undefined ? session?.id : above.chat;
  // the calling chat's session state, shared (a subagent of a subagent shares the same one)
  const state = session === undefined ? undefined : above?.state ?? session.id;
  return {
    run: self.id, turn: turn.id, ...(chat === undefined ? {} : { chat }), ...(state === undefined ? {} : { state }), level, depthLeft, ...(lists.length === 0 ? {} : { fns: lists }),
    ...optional('maxSteps', limits.maxSteps), limits,
  };
}

/** A field only when it has a value. */
function optional<K extends string>(key: K, value: number | undefined): { [P in K]?: number } {
  const out: { [P in K]?: number } = {};
  if (value !== undefined) out[key] = value;
  return out;
}

/** The subagent's turn limits: the calling turn's (its priority and budgets), with its own cap, time, tokens and calls. */
function turnLimits(limits: ResolvedLimits, own: SubagentResolvedLimits): ResolvedLimits {
  return {
    ...limits,
    turn: { cost: own.maxSpend, time: own.timeout, ...(own.maxTokens === undefined ? {} : { tokens: own.maxTokens }), ...(own.maxCalls === undefined ? {} : { calls: own.maxCalls }) },
    ...(own.from === undefined ? {} : { turnFrom: { time: own.from.time ?? 'env', cost: own.from.cost ?? 'env', ...(own.from.steps === undefined ? {} : { steps: own.from.steps }) } }),
  };
}

/**
 * The fns the run that called `hub/subagent` was held to, which its subagent may not go past: a saved llm fn's (an
 * agent outside a chat calls only its own list), a system fn's deps. A chat's agent and the hub's own fns hold it to
 * nothing more than the chat (its lists are the session's). A system fn handed fns by its caller (`FnDecl.passesFns`)
 * may pass those on too, but no more than that caller could use itself, so what the caller was held to counts as well.
 * `callers`: who made each of these calls.
 */
async function callerLists(deps: SubagentFnDeps, self: Run): Promise<{ lists: string[][]; callers: Run['caller'][] }> {
  const lists: string[][] = [];
  const callers = [self.caller];
  for (let run = self; run.parent !== undefined;) {
    const parent = await deps.runs().get(run.parent);
    if (parent === undefined) break;
    if (parent.kind === AGENT_KIND) {
      // a chat's own agent: a turn's root, or a subagent's
      if (parent.parent === undefined || isSubagentAgent(parent)) break;
      const fn = await deps.catalog().fn(parent.fn);
      lists.push(fn === undefined ? [] : [...parseValue(LlmPayloadType, fn.decl.payload).tools]);
      break;
    }
    if (parent.system === HUB_SYSTEM) break;
    const fn = await deps.catalog().fn(parent.fn);
    const handed = fn === undefined ? [] : handedFns(fn.decl.passesFns, parent.args);
    lists.push(fn === undefined ? [] : [...fn.decl.deps, ...handed]);
    if (handed.length === 0) break;
    callers.push(parent.caller);
    run = parent;
  }
  return { lists, callers };
}

/** The fns a call's args name in the arg its fn takes them in. */
function handedFns(arg: string | undefined, args: Json): string[] {
  const given = arg === undefined || typeof args !== 'object' || args === null || Array.isArray(args) ? undefined : args[arg];
  return Array.isArray(given) ? given.flatMap((name) => (typeof name === 'string' ? [fnPattern(name)] : [])) : [];
}

/** Every exact name in `fns` must name a fn the person may use; a pattern may match none yet. */
async function checkNames(deps: SubagentFnDeps, names: readonly string[], actor: Run['actor']): Promise<void> {
  const access = await deps.access(actor);
  const problems: InputProblem[] = [];
  for (const [index, name] of names.entries()) {
    if (name.includes('*')) continue;
    const parsed = QualifiedName.safeParse(name);
    const fn = parsed.success ? await deps.catalog().fn(parsed.data) : undefined;
    if (fn === undefined || !access.seesFn(fn)) problems.push({ path: `fns.${String(index)}`, message: `no fn ${name}: name fns as your tools spell them (fs__read), or use a pattern (fs__*)` });
  }
  const [first, ...rest] = problems;
  if (first !== undefined) throw new InvalidArgs([first, ...rest]);
}

/** A model limit must be a category the hub has or a model it offers (and, under ZDR, one that keeps nothing). */
async function checkModel(deps: SubagentFnDeps, model: string): Promise<void> {
  if ((await categories(deps.store())).has(model)) return;
  const offered = (await deps.models()).filter((one) => namesModel(model, one));
  if (offered.length === 0) throw new InvalidArgs([{ path: 'limits.model', message: `the hub has no model or model category ${model}: leave it out to use the chat's model` }]);
  if (offered.every((one) => one.blocked !== undefined)) throw new InvalidArgs([{ path: 'limits.model', message: `${model} can't keep zero data retention, which this hub requires: pick another model or leave it out` }]);
}

/** The names of the hub's model categories. */
async function categories(store: HubStore): Promise<Set<string>> {
  return new Set((await allRows(store.table('modelCategories'))).map((category) => category.name));
}

/** A model limit as the subagent's chat's model choice. */
async function modelChoice(store: HubStore, model: string): Promise<ModelChoice> {
  return subagentModelChoice(model, await categories(store));
}

/**
 * An agent run's model calls and its steps (the distinct iterations they were made in), counted by the database: one
 * total per iteration, never the calls with their whole prompts.
 */
export async function callsOf(store: HubStore, run: RunId): Promise<{ steps: number; calls: number }> {
  const perStep = await store.table('llmInteractions').totals({ where: { run }, sum: [], by: 'iteration' });
  return { steps: perStep.length, calls: perStep.reduce((sum, step) => sum + step.count, 0) };
}

/**
 * Show the subagent working on the `hub/subagent` run: each fn it calls (or waits on approval for) as the run's
 * progress, with how far it is (its steps, model calls and spend so far, against its limits), and the text it writes
 * as the run's stream. The bar measures its time against its time limit (it has no step limit unless one was set).
 * Returns the stop.
 */
function follow(deps: SubagentFnDeps, self: Run, at: { agent: RunId; chat: SessionId; steps: number | undefined }): () => void {
  const runs = deps.runs();
  const bus = deps.bus();
  const report = async (doing: string): Promise<void> => {
    const agent = await runs.get(at.agent);
    if (agent === undefined || isSettled(agent.status)) return;
    const store = deps.store();
    const [made, session, turn] = await Promise.all([callsOf(store, at.agent), store.table('sessions').get(at.chat), store.table('turns').get(agent.turn)]);
    await runs.progress(self.id, subagentProgress({ made, limits: session?.subagent?.limits, steps: at.steps, spent: agent.totalCost, turn, now: deps.clock?.() ?? Date.now(), doing }));
  };
  const offRuns = bus.subscribe('run.update', ({ run, fn, session, update }) => {
    if (session !== at.chat || run === at.agent || update.type !== 'status') return;
    if (update.status === 'running') void report(`${fn}…`).catch(() => undefined);
    else if (update.status === 'awaiting-approval') void report(`waiting for your approval of ${fn}`).catch(() => undefined);
  });
  const offText = bus.subscribe('message.token', ({ session, text }) => {
    if (session === at.chat) runs.stream(self, { text });
  });
  return () => { offRuns(); offText(); };
}

/**
 * A working subagent's progress on its `hub/subagent` call: its steps, model calls and spend against its limits, and
 * what it is doing; the fraction is its time used of its time limit.
 */
export function subagentProgress(at: {
  made: { steps: number; calls: number }; limits: SubagentResolvedLimits | undefined; steps: number | undefined; spent: number;
  turn: Pick<Turn, 'createdAt' | 'continuedAt' | 'limits' | 'waited'> | undefined; now: number; doing: string;
}): { fraction: number; message: string } {
  const steps = at.limits?.maxSteps ?? at.steps;
  const words = [
    `Step ${String(at.made.steps + 1)}${steps === undefined ? '' : ` of ${String(steps)}`}`,
    `${String(at.made.calls)} model call${at.made.calls === 1 ? '' : 's'}`,
    `${formatCost(at.spent)}${at.limits === undefined ? '' : ` of ${formatCost(at.limits.maxSpend)}`}`,
  ];
  const time = at.turn?.limits.turn.time ?? 0;
  const start = at.turn === undefined ? at.now : at.turn.continuedAt ?? at.turn.createdAt;
  // time waited for a person doesn't count (Turn.waited)
  const fraction = time > 0 ? Math.min(1, Math.max(0, (at.now - start - (at.turn?.waited ?? 0)) / time)) : 0;
  return { fraction, message: `${words.join(' · ')} — ${at.doing}` };
}

/** The `hub/subagent` result once its agent has settled. */
async function resultOf(
  deps: SubagentFnDeps, at: { agent: RunId; chat: SessionId; scope: SubagentScope; outcome: RunSettled },
): Promise<SubagentResult> {
  const store = deps.store();
  const agent = await deps.runs().get(at.agent);
  if (agent === undefined) throw new Error(`the subagent's run ${at.agent} is gone`);
  const [children, made] = await Promise.all([
    allRows(store.table('runs'), { where: { parent: agent.id }, order: [['createdAt', 'asc']] }),
    callsOf(store, agent.id),
  ]);
  const byFn = new Map<string, SubagentCall>();
  for (const child of children) {
    const failed = child.status === 'failed' || child.status === 'invalid-input' || child.status === 'cancelled' ? 1 : 0;
    const was = byFn.get(child.fn);
    const open = (was?.open ?? 0) + (isSettled(child.status) ? 0 : 1);
    byFn.set(child.fn, { fn: child.fn, count: (was?.count ?? 0) + 1, failed: (was?.failed ?? 0) + failed, ...(open === 0 ? {} : { open }) });
  }
  const { status, reason } = endOf(at.outcome);
  // the limits as they are now: a person may have raised them while it worked
  const limits = (await store.table('sessions').get(at.chat))?.subagent?.limits ?? at.scope.limits;
  const notes = (limits.lowered ?? []).map(loweredNote);
  const written = status === 'done' && at.outcome.status === 'done' ? answerOf(at.outcome.result) : await writtenSoFar(store, agent);
  // never an empty answer: a subagent that stopped before writing one gives back what its calls found
  const answer = written.trim() === '' && status !== 'done' ? partialAnswer(children, [...byFn.values()]) : written;
  return SubagentResult.parse({
    answer, status, ...(reason === undefined ? {} : { reason }), ...(notes.length === 0 ? {} : { notes }), calls: [...byFn.values()], steps: made.steps, modelCalls: made.calls, tokens: agent.tokens ?? 0,
    cost: agent.totalCost, time: Math.max(0, (agent.endedAt ?? agent.createdAt) - agent.createdAt), run: agent.id, session: at.chat, limits,
  });
}

/**
 * A subagent working on its own (its caller's turn ended, so its call went to the background) that stopped at a limit
 * tells its person in the Inbox, naming the limit, with its chat (where its card offers to carry it on) as the link.
 */
async function tellStopped(
  deps: SubagentFnDeps, at: { self: RunId; agent: RunId; chat: SessionId; parent: SessionId | undefined; user: Run['actor']; outcome: RunSettled },
): Promise<void> {
  if (deps.notify === undefined || at.outcome.status !== 'failed' || at.outcome.error.limit === undefined) return;
  const call = await deps.runs().get(at.self);
  if (call?.background !== true) return;
  const title = (await deps.store().table('sessions').get(at.chat))?.title ?? 'A subagent';
  await deps.notify({
    user: at.user, reason: 'turn-failed', title: `Subagent stopped: ${limitWords(at.outcome.error.limit)}`,
    body: `"${title}" stopped at its ${limitWords(at.outcome.error.limit)}. Open it to continue it with more.`, link: { session: at.parent ?? at.chat },
  }).catch(() => undefined);
}

/** A limit lowered to its ceiling, as the caller reads it. */
export function loweredNote(lowered: LoweredLimit): string {
  const unit = lowered.limit === 'cost' ? 'usd' : lowered.limit === 'time' ? 'ms' : lowered.limit;
  const name = { cost: 'maxSpend', time: 'timeout', steps: 'maxSteps', tokens: 'maxTokens', calls: 'maxCalls' }[lowered.limit];
  return `You asked for ${name} ${limitValueText(lowered.asked, unit)}; an admin set the ceiling for subagents to ${limitValueText(lowered.ceiling, unit)}, so it ran with that. An admin changes it in Admin > Models > Budgets > Turns and subagents.`;
}

/** How the subagent ended, in the result's words. */
function endOf(outcome: RunSettled): { status: SubagentStatus; reason?: string } {
  switch (outcome.status) {
    case 'done': return { status: 'done' };
    case 'background': return { status: 'stopped', reason: 'it went on in the background' };
    case 'failed': return { status: 'stopped', reason: outcome.error.message };
    case 'cancelled': return { status: 'cancelled', reason: outcome.error?.message ?? 'it was cancelled before it finished' };
  }
}

/** How much of each of its last results a stopped subagent's answer holds when it wrote none. */
const PARTIAL_RESULT_CHARS = 1_500;

/** How many of its last results a stopped subagent's answer holds when it wrote none. */
const PARTIAL_RESULTS = 4;

/**
 * The answer of a subagent that stopped before it wrote one: what it called, and the last results it read (each
 * clipped), so its caller gets what it found rather than nothing.
 */
export function partialAnswer(children: readonly Run[], calls: readonly SubagentCall[]): string {
  if (calls.length === 0) return 'It stopped before it called any fn or wrote an answer, so it found nothing yet.';
  const summary = calls.map((one) => `${one.fn}${one.count > 1 ? ` ×${String(one.count)}` : ''}${one.failed > 0 ? ` (${String(one.failed)} failed)` : ''}`).join(', ');
  const results = children.filter((child) => child.outcome?.status === 'done').slice(-PARTIAL_RESULTS).map((child) => {
    const outcome = child.outcome?.status === 'done' ? child.outcome.result : null;
    const text = typeof outcome === 'string' ? outcome : JSON.stringify(outcome);
    const args = JSON.stringify(child.args);
    return `- ${child.fn} ${args.length > 200 ? `${args.slice(0, 200)}…` : args}:\n${text.length > PARTIAL_RESULT_CHARS ? `${text.slice(0, PARTIAL_RESULT_CHARS)}… (cut)` : text}`;
  });
  return [
    `It stopped before it wrote an answer. It had called ${summary}.`,
    ...(results.length === 0 ? [] : ['The last results it read:', ...results]),
  ].join('\n');
}

/** What a subagent that stopped had written in its chat so far (its closing "couldn't finish" line left out). */
async function writtenSoFar(store: HubStore, agent: Run): Promise<string> {
  const messages = await allRows(store.table('messages'), { where: { turn: agent.turn, role: 'assistant' }, order: [['createdAt', 'asc']] });
  return messages.flatMap((message) => message.parts.flatMap((part) => (part.type === 'text' && !closingLine(part.text.trim()) ? [part.text] : [])))
    .join('\n').trim();
}
