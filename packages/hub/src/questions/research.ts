/**
 * A plan's research (`hub/plan_research`): the plan agent (`hub/plan_agent`) reads with the read fns of the systems
 * chosen and stages, into the target group, the cited context the plan needs that context does not hold yet.
 *
 * 1. **Check** (the fn's own check, run again on args the person edited on the approval card): the plan exists and is
 *    done; `focus` is one of its questions; every group in `sources` is one the person sees; the person may add to
 *    `target` (a group where a model's items wait for a manager is allowed, and the card says so); every system chosen
 *    is one the person sees with at least one read fn they may use, and every instance chosen is one of its instances
 *    that is on and connected.
 * 2. **Preview** (the approval card): what it reads with, the context it searches, where it stages, and its limits, each
 *    lowered to the admin's ceilings (`researchLimits`, with notes).
 * 3. **Run**: the plan agent starts in a chat of its own under this run (`StoreSubagentService.startPlanAgent`), held to
 *    reads and its own tools, the chosen systems' fns and instances, its plan (`Session.plan`), and the minutes and
 *    dollars of its limits; the run records its research on the plan (`plan.research`), reports what it has staged as
 *    its progress, and answers with the counts by class, the questions it added, its cost, time and summary.
 */
import type { Logger } from '@ayepi/log';
import {
  formatCost, PlanResearchResult, PlanScope, researchLimits,
  type ActorId, type ApprovalPreview, type ContextPlan, type InputProblem, type InstanceName, type ModelChoice, type PlanAgentDef, type PlanResearchArgs, type PlanResearchChoices, type PlanResearchOptions,
  type PlanResearchSystem, type PlanResearchStop, type ProgressReport, type QualifiedName, type ResolvedLimits, type ResolvedResearchLimits, type Run, type RunSettled, type Session, type SessionInstances,
  type StagedClass, type SubagentResolvedLimits, type SystemName, type Turn,
} from '@fnloom/core';
import { hub } from '@fnloom/sdk';
import type { StartedSubagent, StoreSubagentService } from '../chat/subagents.ts';
import type { ContextOwnership } from '../context-owners/service.ts';
import type { HubStore } from '../store/index.ts';
import type { ContextPlans } from './plans.ts';

/** The plan agent's own tools: always in its scope, beside the chosen systems' fns. */
export const PLAN_AGENT_TOOLS: readonly QualifiedName[] = [hub.fns.plan_read.name, hub.fns.plan_questions.name, hub.fns.plan_annotate.name, hub.fns.plan_stage.name, hub.fns.plan_unstage.name];

/** How often a running research reports what it has staged. */
const PROGRESS_EVERY = 3_000;

/** A system research may read with, for one person: what the form offers, with the read fns themselves. */
export interface ResearchSystem extends PlanResearchSystem {
  readonly readFns: readonly QualifiedName[];
}

/** What research needs. */
export interface PlanResearchDeps {
  readonly store: HubStore;
  readonly clock: () => number;
  readonly log: Logger;
  readonly plans: () => Pick<ContextPlans, 'read' | 'updatePlan'>;
  readonly def: () => Promise<PlanAgentDef>;
  readonly owners: () => Pick<ContextOwnership, 'placeNew' | 'tree'> | undefined;
  /** The systems the person may read with: those they see, each with its read fns they may use and its instances. */
  readonly systems: (actor: ActorId) => Promise<readonly ResearchSystem[]>;
  readonly agents: () => Pick<StoreSubagentService, 'startPlanAgent'>;
  readonly runs: () => { get(run: Run['id']): Promise<Run | undefined>; cancel(run: Run['id'], by: ActorId): Promise<unknown> };
  /** The Plan agent role's own model, when an admin set one (else the agent's settings' model, else the chat's). */
  readonly roleModel: () => Promise<ModelChoice | undefined>;
  /** A model a research asks for by name (`args.model`): a category the hub has, or a model it offers that may be used. */
  readonly model: (name: string) => Promise<{ readonly choice: ModelChoice } | { readonly problem: string }>;
}

/** A research call checked: everything it was asked, worked out against what the person may use. */
export interface ResolvedResearch {
  readonly args: PlanResearchArgs;
  readonly plan: ContextPlan;
  readonly focus?: { readonly name: QualifiedName; readonly question: string } | undefined;
  readonly systems: ReadonlyArray<{ readonly system: SystemName; readonly title: string; readonly reads: number; readonly instances?: readonly InstanceName[] | undefined }>;
  /** The groups searched, by their path (`Shared › Product`); undefined for all, empty for none. */
  readonly searches: readonly string[] | undefined;
  readonly target: { readonly id: string; readonly path: string; readonly pending: boolean };
  readonly limits: ResolvedResearchLimits;
  /** The model the person asked for this research, when they did. */
  readonly model?: ModelChoice | undefined;
}

/** The research run's own context. */
export interface ResearchRunCtx {
  readonly run: Run;
  readonly turn: Turn;
  readonly session: Session | undefined;
  readonly signal: AbortSignal;
  readonly progress: (report: ProgressReport) => void;
}

/** A plan's research: its check, its card, the run, and what its form offers. */
export class PlanResearch {
  readonly #deps: PlanResearchDeps;

  constructor(deps: PlanResearchDeps) {
    this.#deps = deps;
  }

  /** What the research form and its approval card offer the person: the systems with read fns, and the limits. */
  async choices(actor: ActorId): Promise<PlanResearchChoices> {
    const def = await this.#deps.def();
    const systems = await this.#deps.systems(actor);
    return { systems: systems.filter((one) => one.reads > 0).map(({ readFns: _fns, ...view }) => view), defaults: def.defaults, ceilings: def.ceilings };
  }

  /** The call's problems, each with the arg it is about; none when research can go ahead as asked. */
  async check(args: PlanResearchArgs, actor: ActorId): Promise<InputProblem[]> {
    const resolved = await this.resolve(args, actor);
    return 'problems' in resolved ? resolved.problems : [];
  }

  /**
   * The problems of research options given before there is a plan (`research` of `hub/plan`), each with its path under
   * `research`: what the research's own check finds that doesn't need the plan (groups, target, systems, model).
   */
  async checkOptions(options: PlanResearchOptions, actor: ActorId): Promise<InputProblem[]> {
    const worked = await this.#options(options, actor);
    return worked.problems.map((problem) => ({ ...problem, path: problem.path === '' ? 'research' : `research.${problem.path}` }));
  }

  /** The call worked out, or its problems. */
  async resolve(args: PlanResearchArgs, actor: ActorId): Promise<ResolvedResearch | { readonly problems: InputProblem[] }> {
    const problems: InputProblem[] = [];
    let plan: ContextPlan;
    try {
      plan = (await this.#deps.plans().read(args.run)).plan;
    } catch (error) {
      return { problems: [{ path: 'run', message: error instanceof Error ? error.message : `there is no plan ${args.run}` }] };
    }
    const question = args.focus === undefined ? undefined : plan.questions.find((one) => one.name === args.focus);
    if (args.focus !== undefined && question === undefined) problems.push({ path: 'focus', message: `${args.focus} is not a question of this plan` });
    const { searches, target, systems, model, problems: more } = await this.#options(args, actor);
    problems.push(...more);
    if (problems.length > 0) return { problems };
    const limits = researchLimits(args.limits, await this.#deps.def());
    return { args, plan, ...(question === undefined ? {} : { focus: { name: question.name, question: question.question } }), systems, searches, target, limits, ...(model === undefined ? {} : { model }) };
  }

  /** What a research reads, searches and stages into, and its model, worked out against what the person may use; or the problems. */
  async #options(args: PlanResearchOptions, actor: ActorId): Promise<Pick<ResolvedResearch, 'searches' | 'target' | 'systems' | 'model'> & { readonly problems: InputProblem[] }> {
    const problems: InputProblem[] = [];
    // groups: those searched must be ones the person sees; the target one they may add to
    const owners = this.#deps.owners();
    const who = { actor };
    const tree = owners === undefined ? undefined : await owners.tree(who);
    const pathOf = (id: string): string => tree?.groups.find((group) => group.id === id)?.path.join(' › ') ?? id;
    let searches: string[] | undefined;
    if ('groups' in args.sources) {
      searches = [];
      for (const [index, id] of args.sources.groups.entries()) {
        if (tree !== undefined && !tree.groups.some((group) => group.id === id)) problems.push({ path: `sources.groups.${String(index)}`, message: `there is no context group ${id} you can see` });
        else searches.push(pathOf(id));
      }
    } else if ('context' in args.sources && args.sources.context === 'none') {
      searches = [];
    }
    let target: ResolvedResearch['target'] = { id: args.target, path: pathOf(args.target), pending: false };
    if (owners !== undefined) {
      try {
        const place = await owners.placeNew({ group: args.target }, who);
        target = { id: place.group, path: pathOf(place.group), pending: place.pending };
      } catch (error) {
        problems.push({ path: 'target', message: error instanceof Error ? error.message : `you can't add context to ${args.target}` });
      }
    }
    // systems: ones the person sees with read fns they may use; instances: ones of the system that are on and connected
    const offered = await this.#deps.systems(actor);
    const systems: Array<ResolvedResearch['systems'][number]> = [];
    if (args.systems === 'all') {
      for (const one of offered) if (one.reads > 0) systems.push({ system: one.system, title: one.title, reads: one.reads });
      if (systems.length === 0) problems.push({ path: 'systems', message: 'no system you can use has read fns to research with' });
    } else {
      for (const [index, chosen] of args.systems.entries()) {
        const one = offered.find((system) => system.system === chosen.system);
        if (one === undefined) { problems.push({ path: `systems.${String(index)}.system`, message: `there is no system ${chosen.system} you can use` }); continue; }
        if (one.reads === 0) { problems.push({ path: `systems.${String(index)}.system`, message: `${chosen.system} has no read fns you can use, so research can't read with it` }); continue; }
        for (const [at, instance] of (chosen.instances ?? []).entries()) {
          const found = one.instances.find((choice) => choice.name === instance);
          if (found === undefined) problems.push({ path: `systems.${String(index)}.instances.${String(at)}`, message: `${chosen.system} has no instance ${instance} that is on` });
          else if (!found.connected) problems.push({ path: `systems.${String(index)}.instances.${String(at)}`, message: `${chosen.system} on ${instance} isn't connected` });
        }
        systems.push({ system: one.system, title: one.title, reads: one.reads, ...(chosen.instances === undefined ? {} : { instances: chosen.instances }) });
      }
    }
    // a model asked for: one the hub offers and the person may use (never one zero data retention rules out)
    let model: ModelChoice | undefined;
    if (args.model !== undefined) {
      const found = await this.#deps.model(args.model);
      if ('problem' in found) problems.push({ path: 'model', message: found.problem });
      else model = found.choice;
    }
    return { problems, searches, target, systems, ...(model === undefined ? {} : { model }) };
  }

  /** The approval card: what it reads with, what it searches, where it stages, and its limits. */
  preview(resolved: ResolvedResearch): ApprovalPreview {
    const { limits } = resolved.limits;
    const reads = resolved.systems.map((one) => `${one.title} (${String(one.reads)} read fn${one.reads === 1 ? '' : 's'}${one.instances === undefined ? '' : ` on ${one.instances.join(', ')}`})`);
    const caps = Object.entries(limits.perSource).map(([source, cap]) => [
      ...(cap.calls === undefined ? [] : [`${source} ≤ ${String(cap.calls)} calls`]), ...(cap.cost === undefined ? [] : [`${source} ≤ ${formatCost(cap.cost)}`]),
    ].join(', ')).filter((one) => one !== '');
    const searches = resolved.searches === undefined ? 'all the context you can see' : resolved.searches.length === 0 ? 'no context' : resolved.searches.join(', ');
    const lines = [
      `Research: ${resolved.focus === undefined ? `the whole plan "${clipText(resolved.plan.description, 120)}"` : `one question, "${clipText(resolved.focus.question, 160)}"`}.`,
      ...(resolved.args.guidance === undefined ? [] : [`Looking at: ${clipText(resolved.args.guidance, 400)}`]),
      `Reads with: ${reads.join('; ')}. It only reads: nothing outside the plan changes.`,
      `Searches: ${searches}.`,
      ...(resolved.args.model === undefined ? [] : [`Model: ${resolved.args.model}.`]),
      `Stages into: ${resolved.target.path}${resolved.target.pending ? ' (when the plan is approved, the items wait for a manager of this group)' : ''}.`,
      `Up to ${String(limits.minutes)} min, ${formatCost(limits.cost)}, ${String(limits.staged)} staged items, ${String(limits.questions)} new questions${caps.length === 0 ? '' : `; ${caps.join('; ')}`}.`,
      ...resolved.limits.notes,
    ];
    return { title: resolved.focus === undefined ? 'Research this plan?' : 'Research this question?', parts: lines.map((text) => ({ type: 'text' as const, text })), irreversible: false };
  }

  /** Run the research: the plan agent under this run, its result recorded on the plan. */
  async run(resolved: ResolvedResearch, ctx: ResearchRunCtx): Promise<PlanResearchResult> {
    const { clock, log } = this.#deps;
    const { args, limits } = resolved;
    const started = clock();
    const actor = ctx.turn.user.id;
    await this.#deps.plans().updatePlan(args.run, actor, (current) => ({
      ...current, target: current.target ?? resolved.target.id,
      research: [...current.research.filter((entry) => entry.run !== ctx.run.id), { run: ctx.run.id, ...(args.focus === undefined ? {} : { focus: args.focus }), status: 'running', cost: 0, time: 0, questions: [] }],
    }));
    const instances: SessionInstances = {};
    for (const one of resolved.systems) if (one.instances !== undefined) instances[one.system] = [...one.instances];
    const plan = PlanScope.parse({
      plan: args.run, research: ctx.run.id, target: resolved.target.id, sources: args.sources, perSource: limits.limits.perSource, instances,
      ...(args.focus === undefined ? {} : { focus: args.focus }), staged: limits.limits.staged, questions: limits.limits.questions,
    });
    const time = Math.round(limits.limits.minutes * 60_000);
    const scopeLimits: SubagentResolvedLimits = { maxSpend: limits.limits.cost, timeout: time, depth: 0, from: { time: 'asked', cost: 'asked' } };
    const turnLimits: ResolvedLimits = { ...ctx.turn.limits, turn: { cost: limits.limits.cost, time } };
    const def = await this.#deps.def();
    // the model: the agent's settings' own (on its payload), else the Plan agent role's when an admin set it, else the chat role's
    // the model: the one asked for this research, else the agent's settings' own (on its payload), else the Plan agent
    // role's when an admin set it, else the chat role's
    const model = resolved.model ?? (def.model === undefined ? await this.#deps.roleModel() : undefined);
    let agent: StartedSubagent;
    try {
      agent = await this.#deps.agents().startPlanAgent({
        run: ctx.run, turn: ctx.turn, session: ctx.session, plan, fns: [...resolved.systems.map((one) => `${one.system}/*`), ...PLAN_AGENT_TOOLS], instances,
        limits: turnLimits, scopeLimits, ...(model === undefined ? {} : { model }), command: commandOf(resolved), title: `Research: ${resolved.focus?.question ?? resolved.plan.description}`,
      });
    } catch (error) {
      await this.#finish(resolved, ctx, { status: 'failed', stop: 'failed', cost: 0, time: clock() - started, summary: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    // cancelling this run cancels the agent (its calls go with it)
    const cancel = (): void => { void this.#deps.runs().cancel(agent.run, actor).catch(() => undefined); };
    if (ctx.signal.aborted) cancel();
    else ctx.signal.addEventListener('abort', cancel, { once: true });
    const timer = setInterval(() => { void this.#report(resolved, ctx, started, time).catch(() => undefined); }, PROGRESS_EVERY);
    let outcome: RunSettled;
    try {
      outcome = await agent.settled;
    } finally {
      clearInterval(timer);
      ctx.signal.removeEventListener('abort', cancel);
    }
    const agentRun = await this.#deps.runs().get(agent.run);
    const stop = stopOf(outcome);
    const summary = outcome.status === 'done' && typeof outcome.result === 'string' ? outcome.result
      : outcome.status === 'failed' || outcome.status === 'cancelled' ? outcome.error?.message ?? 'It stopped before it finished.' : 'It stopped before it finished.';
    const result = await this.#finish(resolved, ctx, {
      status: stop === 'done' ? 'done' : stop === 'failed' ? 'failed' : 'stopped', stop, cost: agentRun?.totalCost ?? 0, time: clock() - started, summary, agent: agent.run,
    });
    log.info('context.plan.researched', { plan: args.run, research: ctx.run.id, agent: agent.run, stop, staged: result.staged, questions: result.questions });
    return result;
  }

  /** Its progress: what it has staged and added so far, against its time. */
  async #report(resolved: ResolvedResearch, ctx: ResearchRunCtx, started: number, time: number): Promise<void> {
    const { plan } = await this.#deps.plans().read(resolved.args.run);
    const counts = researchStaged(plan, ctx.run.id);
    const added = plan.research.find((entry) => entry.run === ctx.run.id)?.questions.length ?? 0;
    const staged = counts.new + counts.updates + counts.conflicts + counts.duplicate;
    ctx.progress({
      fraction: time > 0 ? Math.min(1, (this.#deps.clock() - started) / time) : 0,
      message: `Staged ${String(staged)} (${String(counts.new)} new, ${String(counts.updates)} updates, ${String(counts.conflicts)} conflicts, ${String(counts.duplicate)} known) · ${String(added)} question${added === 1 ? '' : 's'} added`,
    });
  }

  /** Record how the research ended on the plan, and its result. */
  async #finish(
    resolved: ResolvedResearch, ctx: ResearchRunCtx,
    end: { readonly status: 'done' | 'failed' | 'stopped'; readonly stop: PlanResearchStop; readonly cost: number; readonly time: number; readonly summary: string; readonly agent?: Run['id'] },
  ): Promise<PlanResearchResult> {
    const plan = await this.#deps.plans().updatePlan(resolved.args.run, ctx.turn.user.id, (current) => ({
      ...current,
      research: current.research.map((entry) => (entry.run === ctx.run.id
        ? { ...entry, status: end.status, cost: end.cost, time: end.time, ...(end.stop === 'done' ? {} : { stop: end.stop }), summary: clipText(end.summary, 4000) }
        : entry)),
    }));
    return PlanResearchResult.parse({
      research: ctx.run.id, ...(end.agent === undefined ? {} : { agent: end.agent }), staged: researchStaged(plan, ctx.run.id),
      questions: plan.research.find((entry) => entry.run === ctx.run.id)?.questions.length ?? 0,
      cost: end.cost, time: end.time, stop: end.stop, summary: clipText(end.summary, 4000), notes: [...resolved.limits.notes],
    });
  }
}

/** A text cut to a length, with an ellipsis when cut. */
function clipText(text: string, chars: number): string {
  return text.length <= chars ? text : `${text.slice(0, chars - 1)}…`;
}

/** The items a research staged that are still staged, by class. */
export function researchStaged(plan: Pick<ContextPlan, 'staged'>, research: Run['id']): Record<StagedClass, number> {
  const counts: Record<StagedClass, number> = { new: 0, updates: 0, conflicts: 0, duplicate: 0 };
  for (const entry of plan.staged) if (entry.research === research && entry.state === 'staged') counts[entry.class] += 1;
  return counts;
}

/** How the agent's run ended, in the result's words. */
function stopOf(outcome: RunSettled): PlanResearchStop {
  switch (outcome.status) {
    case 'done': return 'done';
    case 'cancelled': return 'cancelled';
    case 'failed': return outcome.error.limit === undefined ? 'failed' : 'limit';
    case 'background': return 'limit';
  }
}

/**
 * The plan agent's command: the plan's request, what is decided and what is open, the question it focuses on, the
 * person's guidance, what it reads with and where it stages, and its limits. The agent reads the plan itself with
 * `hub/plan_read`; this says what this research is for.
 */
export function commandOf(resolved: ResolvedResearch): string {
  const { plan, args, limits } = resolved;
  const decided = plan.questions.filter((question) => question.picked.length > 0 || (question.text ?? '') !== '');
  const open = plan.questions.filter((question) => question.status === 'pending_plan');
  const reads = resolved.systems.map((one) => `${one.system}${one.instances === undefined ? '' : ` (instances: ${one.instances.join(', ')})`}`).join(', ');
  return [
    `Research this plan: ${plan.description}`,
    ...(resolved.focus === undefined ? [] : [`Focus on one question only: "${resolved.focus.question}" (${resolved.focus.name}). Read it with hub/plan_read and \`focus\`; name it in \`informs\` of what you stage.`]),
    ...(args.guidance === undefined ? [] : [`The person asks you to look at: ${args.guidance}`]),
    `The plan has ${String(plan.questions.length)} questions: ${String(decided.length)} answered, ${String(open.length)} open.`,
    `Read with the read fns of: ${reads} (find them with hub/fns_search). ${'groups' in args.sources ? `Search only the context of these groups: ${(resolved.searches ?? []).join(', ')}.` : args.sources.context === 'none' ? 'Context search is off for this research: stage from what you read.' : 'Search any context you can see.'}`,
    `What you stage goes into ${resolved.target.path}, and waits there until the person approves the plan.`,
    `Your limits: about ${String(limits.limits.minutes)} minutes and ${formatCost(limits.limits.cost)}, at most ${String(limits.limits.staged)} staged items and ${String(limits.limits.questions)} new questions.`,
    'Cite every source; stage only what the plan needs and context lacks; ask new questions with hub/plan_questions. End with a short summary.',
  ].join('\n');
}
