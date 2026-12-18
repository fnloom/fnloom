/**
 * Plans (`hub/plan`, `hub/plan_get`, `hub/ctx_answer`, `hub/plan_expand` and the Context page's plan
 * endpoints). A plan is the saved result of the `hub/plan` run that made it, an ordinary fn result; answering, planning deeper and re-planning change that result through
 * `RunService.updateResult`, which keeps one change of a run at a time and tells every chat showing the run.
 *
 * **Answering**: a question gets its picks (one or more options) and the person's words; it becomes `active`, with
 * the options (picks marked) and the words as its content. Questions that sit only under options not picked become
 * `not_applicable`, with the reason written for them ("You chose Postgres for 'Which database?'") unless the person
 * wrote their own. Changing an answer brings back what sits under the new picks (answered ones `active`, the rest
 * open again) and names the questions where planning deeper would help (`deeper`).
 *
 * **Who may**: everyone who can see context. Only items plans made (`hub/plan.q-…`) are written; an item that
 * already had an answer in context is only read.
 */
import { reject } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import {
  answerContent, ContextPlan, isSettled as isSettledStatus, optionsContent, planAnswered, planCounts, planLimits, plannedStatus, planMarkdown, settlePlan, withStatus,
  type ActorId, type ContextAnswerArgs, type ContextAnswerResult, type ContextPlanArgs, type ContextPlanExpandArgs, type ContextPlanGetArgs, type ContextPlansPage, type ContextPlansQuery,
  type ContextPlanRef, type ContextPlanSummary, type ContextPlanView, type ContextRecord, type ContextStatus, type InputProblem, Json, type PlanEdge, type PlanQuestion, type PlanQuestionsArgs, type PlanQuestionsResult, type ProgressReport, type QualifiedName,
  type ResolvedRole, type Run, type RunId,
} from '@fnloom/core';
import { hub } from '@fnloom/sdk';
import type { RunService } from '../execution/index.ts';
import { estimateTokens } from '../resources/rules.ts';
import type { HubStore } from '../store/index.ts';
import { metadataHash } from './metadata.ts';
import { PLAN_PURPOSE, type WrittenQuestion } from './plan-prompts.ts';
import { PlanFailed, planMade, type ContextPlanner } from './planner.ts';

/** The fn whose runs are plans. */
export const PLAN_FN: QualifiedName = hub.fns.plan.name;

/** How long a plan's draft outlives its planner (its run's result is saved meanwhile). */
const DRAFT_KEPT = 60_000;

/** How many plans the list shows when the query doesn't say. */
const LIST_PAGE = 30;

/** Who is asking. */
export interface PlanAsker {
  readonly actor: ActorId;
}

/** What a planning call gets from its run. */
export interface PlanRunCtx {
  readonly run: RunId;
  readonly signal: AbortSignal;
  readonly progress?: (report: ProgressReport) => void;
}

/** What plans need. */
export interface ContextPlansDeps {
  readonly store: HubStore;
  readonly clock: () => number;
  readonly log: Logger;
  readonly planner: ContextPlanner;
  /** The plan role's model now, or undefined while it has none. */
  readonly planModel: () => Promise<ResolvedRole | undefined>;
  /** A model a planning call asks for by name (`model`): a category or an offered model zero data retention allows, resolved; else why not. */
  readonly pickModel?: (name: string) => Promise<ResolvedRole | { readonly problem: string }>;
  /** Whether a decision model can be used now (the matching needs one). */
  readonly decideReady: () => Promise<boolean>;
  /** Whether an embedder is up (the matching searches by meaning). */
  readonly embedderReady: () => boolean;
  readonly runs: () => Pick<RunService, 'get' | 'updateResult'>;
  /** Store an item with its edges and index rows, and say it changed. */
  readonly write: (record: ContextRecord) => Promise<void>;
}

/**
 * What planning says when there is no embedder. An embedder never comes from a provider configured under Models
 * (OpenRouter, OpenAI): only from a system that offers an embedding model (`index/embedders.ts`).
 */
export const EMBEDDER_MISSING = 'an embedder (embedders come only from systems, not from the providers under Models: the ollama system with EmbeddingGemma, which Admin > Models > Roles > Search meaning > Set up local search installs, or another embedding model offered by a system and chosen there)';

/** Why planning can't run now, said to whoever asked. */
export class PlanNotReady extends Error {}

/** Plans: made, read, listed, answered and grown. */
export class ContextPlans {
  readonly #deps: ContextPlansDeps;
  /** The plans being written now, by run: the tree so far, as `hub/plan_get` gives it while the run goes on (`live`). */
  readonly #drafts = new Map<RunId, ContextPlan>();

  constructor(deps: ContextPlansDeps) {
    this.#deps = deps;
  }

  /**
   * The plan model, or why planning can't run: it needs an embedder, a decision model and a plan model. `name` is a
   * model the call asked for (`model`), used instead of the Plan role's.
   */
  async model(name?: string): Promise<ResolvedRole> {
    const missing: string[] = [];
    if (!this.#deps.embedderReady()) missing.push(EMBEDDER_MISSING);
    if (!(await this.#deps.decideReady())) missing.push('a decision model (the Decisions role)');
    if (name !== undefined) {
      const picked = await this.#pick(name);
      if ('problem' in picked) throw new PlanFailed(`The model asked for can't plan: ${picked.problem}.`);
      if (missing.length > 0) throw new PlanNotReady(`Planning needs ${missing.join(', ')}; ask an admin to set ${missing.length === 1 ? 'it' : 'them'} up.`);
      return picked;
    }
    const model = await this.#deps.planModel();
    if (model === undefined) missing.push('a plan model (the Context plans role)');
    if (missing.length > 0 || model === undefined) throw new PlanNotReady(`Planning needs ${missing.join(', ')}; ask an admin to set ${missing.length === 1 ? 'it' : 'them'} up.`);
    return model;
  }

  /** A planning call's problems with the model it asked for (none when it asked none, or one that can plan). */
  async checkModel(name: string | undefined): Promise<InputProblem[]> {
    if (name === undefined) return [];
    const picked = await this.#pick(name);
    return 'problem' in picked ? [{ path: 'model', message: picked.problem }] : [];
  }

  /** A model asked for by name, resolved, or why it can't be used. */
  async #pick(name: string): Promise<ResolvedRole | { readonly problem: string }> {
    if (this.#deps.pickModel === undefined) return { problem: 'this hub can\'t pick a model for planning; leave it out for the Plan role\'s' };
    return this.#deps.pickModel(name);
  }

  /** `hub/plan`: a new plan within its limits (the run's result). */
  async plan(args: ContextPlanArgs, who: PlanAsker, ctx: PlanRunCtx): Promise<ContextPlan> {
    const model = await this.model(args.model);
    const limits = planLimits(args.limits);
    const started = this.#deps.clock();
    // the tree so far, readable while it grows (`get` gives it `live` while the run goes on)
    const draft = (so: { readonly roots: readonly QualifiedName[]; readonly questions: readonly PlanQuestion[]; readonly cost: number }): void => {
      const now = this.#deps.clock();
      const tree = { roots: [...so.roots], questions: [...so.questions] };
      this.#drafts.set(ctx.run, {
        description: args.description, limits, stop: 'complete', cost: so.cost, time: now - started, startedAt: started, updatedAt: now,
        ...tree, counts: planCounts(tree), revision: 0, staged: [], research: [],
      });
    };
    let grown: Awaited<ReturnType<ContextPlanner['create']>>;
    try {
      grown = await this.#deps.planner.create(args.description, { model, limits, maxDepth: limits.depth, run: ctx.run, signal: ctx.signal, draft, ...(ctx.progress === undefined ? {} : { progress: ctx.progress }) });
    } finally {
      // kept a little past the planner (until its run's result is saved, `get` still gives it while the run goes on)
      setTimeout(() => { this.#drafts.delete(ctx.run); }, DRAFT_KEPT).unref();
    }
    const plan: ContextPlan = {
      description: args.description, limits, stop: grown.stop, cost: grown.cost, time: this.#deps.clock() - started, startedAt: started, updatedAt: this.#deps.clock(),
      roots: grown.roots, questions: grown.questions, counts: planCounts(grown), revision: 0, staged: [], research: [],
    };
    const settled = await this.#settle(plan, who.actor);
    this.#deps.log.info('context.plan.made', { run: ctx.run, questions: plan.questions.length, stop: plan.stop, cost: plan.cost, by: who.actor });
    return settled.plan;
  }

  /** `hub/plan_get`: a plan as it is now, its questions' statuses read from their items; markdown when asked. */
  async get(args: ContextPlanGetArgs, _who: PlanAsker): Promise<ContextPlanView> {
    const draft = this.#drafts.get(args.run);
    if (draft !== undefined && args.format !== 'markdown') {
      // still being written: the plan so far, as it grows (the same people may read it as once it is done)
      const run = await this.#deps.runs().get(args.run);
      if (run?.fn === PLAN_FN && !isSettledStatus(run.status)) return { run: run.id, plan: draft, live: true };
    }
    const { run, plan } = await this.#read(args.run);
    const fresh = await this.#withItems(plan);
    return { run: run.id, plan: fresh, ...(args.format === 'markdown' ? { markdown: planMarkdown(fresh) } : {}) };
  }

  /** The Context page's list: plans newest first (every plan is listed to everyone who can see context). */
  async list(query: ContextPlansQuery, _who: PlanAsker): Promise<ContextPlansPage> {
    const page = await this.#deps.store.table('runs').find({ where: { fn: PLAN_FN }, order: [['createdAt', 'desc']], limit: query.limit ?? LIST_PAGE });
    const items = page.items.flatMap((run): ContextPlanSummary[] => {
      const running = run.status !== 'done' && run.status !== 'failed' && run.status !== 'cancelled' && run.status !== 'undone' && run.status !== 'invalid-input';
      const parsed = run.outcome?.status === 'done' ? ContextPlan.safeParse(run.outcome.result) : undefined;
      if (parsed !== undefined && !parsed.success) return [];
      if (parsed === undefined && !running) return [];
      const description = parsed?.data.description ?? descriptionOf(run.args);
      return [{
        run: run.id, description, counts: parsed?.data.counts ?? this.#drafts.get(run.id)?.counts ?? { questions: 0, answered: 0, open: 0, ruledOut: 0, decide: 0 },
        ...(parsed === undefined ? {} : { stop: parsed.data.stop }), running, actor: run.actor, ...(run.session === undefined ? {} : { session: run.session }),
        createdAt: run.createdAt, updatedAt: parsed?.data.updatedAt ?? run.createdAt,
      }];
    });
    return { items };
  }

  /** `hub/ctx_answer`: answer questions (and say why ruled-out ones don't apply); the plan run's result changes. */
  async answer(args: ContextAnswerArgs, who: PlanAsker): Promise<ContextAnswerResult> {
    await this.#read(args.run);
    const skipped: ContextAnswerResult['skipped'] = [];
    const deeper = new Set<QualifiedName>();
    let changed: Array<{ name: QualifiedName; status: ContextStatus }> = [];
    const updated = await this.#update(args.run, who.actor, async (plan) => {
      const byName = new Map(plan.questions.map((question) => [question.name, question]));
      const before = settlePlan(plan);
      const newlyPicked: PlanEdge[] = [];
      for (const answer of args.answers ?? []) {
        const question = byName.get(answer.question);
        if (question === undefined) { skipped.push({ question: answer.question, reason: 'that question is not in this plan' }); continue; }
        if (question.known === true) { skipped.push({ question: answer.question, reason: 'it is answered in context already; change it on its context page' }); continue; }
        const ids: string[] = [];
        for (const pick of answer.picked) {
          const option = question.options.find((one) => one.id === pick || one.label.toLowerCase() === pick.trim().toLowerCase());
          if (option === undefined) { skipped.push({ question: answer.question, reason: `it has no option ${pick}` }); continue; }
          if (!ids.includes(option.id)) ids.push(option.id);
        }
        for (const id of ids) if (!question.picked.includes(id)) newlyPicked.push({ question: question.name, option: id });
        const text = (answer.text ?? '').trim();
        question.picked = question.options.filter((option) => ids.includes(option.id)).map((option) => option.id);
        if (text === '') delete question.text; else question.text = text;
        if (planAnswered(question)) { question.answeredBy = who.actor; question.answeredAt = this.#deps.clock(); } else { delete question.answeredBy; delete question.answeredAt; }
      }
      for (const given of args.reasons ?? []) {
        const question = byName.get(given.question);
        if (question === undefined) { skipped.push({ question: given.question, reason: 'that question is not in this plan' }); continue; }
        question.statusReason = given.reason;
        question.reasonEdited = true;
      }
      const after = settlePlan(plan);
      // where a new pick brought questions back or leads to questions with no options yet: offer to plan deeper there
      for (const edge of newlyPicked) {
        const option = byName.get(edge.question)?.options.find((one) => one.id === edge.option);
        if (option === undefined) continue;
        const unplanned = option.raises.some((name) => byName.get(name)?.planned === false) || (option.later?.length ?? 0) > 0;
        const restored = option.raises.some((name) => before.get(name)?.live === false && after.get(name)?.live === true);
        if (unplanned || restored) deeper.add(edge.question);
      }
      const settled = await this.#settle(plan, who.actor);
      changed = settled.changed;
      return settled.plan;
    });
    return { run: args.run, plan: updated, changed, deeper: [...deeper], skipped };
  }

  /**
   * `hub/plan_expand`: plan deeper under a question (or the whole plan), within limits of its own; with `replan`,
   * the open questions under it get their options written again first. The work is done on a copy, then merged into
   * the plan as it is by then, so answers given meanwhile are kept.
   */
  async expand(args: ContextPlanExpandArgs, who: PlanAsker, ctx: PlanRunCtx): Promise<ContextPlanView> {
    const model = await this.model(args.model);
    const { plan: start } = await this.#read(args.run);
    const plan = structuredClone(start);
    const byName = new Map(plan.questions.map((question) => [question.name, question]));
    if (args.under !== undefined && !byName.has(args.under)) throw reject(404, 'NO_QUESTION', `${args.under} is not a question of this plan`);
    const settled = settlePlan(plan);
    const scope = this.#under(plan, args.under, settled);
    if (args.replan === true) this.#reset(plan, scope, args.under);
    const limits = planLimits(args.limits);
    const base = args.under === undefined ? Math.max(1, ...plan.questions.filter((question) => question.planned).map((question) => question.depth)) : (byName.get(args.under)?.depth ?? 1);
    const live = settlePlan(plan);
    const inScope = this.#under(plan, args.under, live);
    const todo = plan.questions.filter((question) => inScope.has(question.name) && !question.planned && !planAnswered(question)).sort((a, b) => a.depth - b.depth).map((question) => question.name);
    const laterOf = plan.questions.filter((question) => inScope.has(question.name)).flatMap((question) => question.options
      .filter((option) => (option.later?.length ?? 0) > 0 && (question.picked.length === 0 || question.picked.includes(option.id)))
      .map((option): PlanEdge => ({ question: question.name, option: option.id })));
    const started = this.#deps.clock();
    const grown = await this.#deps.planner.grow(plan, todo, laterOf, {
      model, limits, maxDepth: base + limits.depth, run: ctx.run, signal: ctx.signal, ...(ctx.progress === undefined ? {} : { progress: ctx.progress }),
    });
    const spent = { cost: grown.cost, time: this.#deps.clock() - started };
    const merged = await this.#update(args.run, who.actor, async (current) => {
      const next = mergeGrown(current, grown.questions, grown.roots, spent, grown.stop);
      return (await this.#settle(next, who.actor)).plan;
    });
    this.#deps.log.info('context.plan.expanded', { run: args.run, under: args.under, replan: args.replan === true, questions: merged.questions.length, stop: grown.stop, by: who.actor });
    return { run: args.run, plan: merged };
  }

  /**
   * The plan agent's `hub/plan_questions`: add its questions to the plan (matched with context like the planner's own,
   * each with its options written), then plan deeper where it asks (`deepen`, as `hub/plan_expand`). The new
   * questions are merged into the plan as it is by then, so answers given meanwhile are kept.
   */
  async addQuestions(args: PlanQuestionsArgs & ContextPlanRef, who: PlanAsker, ctx: PlanRunCtx): Promise<PlanQuestionsResult> {
    const model = await this.model();
    const { plan: start } = await this.#read(args.run);
    const byName = new Map(start.questions.map((question) => [question.name, question]));
    const added: QualifiedName[] = [];
    const kept: string[] = [];
    const skipped: PlanQuestionsResult['skipped'] = [];
    // by the option each sits under (none: first questions), in the order given
    const groups = new Map<string, { readonly edge: PlanEdge | undefined; readonly written: WrittenQuestion[] }>();
    for (const one of args.add ?? []) {
      if (one.under !== undefined && byName.get(one.under.question)?.options.some((option) => option.id === one.under?.option) !== true) {
        skipped.push({ question: one.question, reason: `${one.under.question} has no option ${one.under.option} in this plan` });
        continue;
      }
      const key = one.under === undefined ? '' : `${one.under.question}#${one.under.option}`;
      const group = groups.get(key) ?? { edge: one.under, written: [] };
      group.written.push({ question: one.question, askedBy: one.askedBy });
      groups.set(key, group);
    }
    let grownPlan = structuredClone(start);
    let cost = 0;
    const started = this.#deps.clock();
    for (const { edge, written } of groups.values()) {
      const open = grownPlan.questions.filter((question) => !planAnswered(question) && question.status !== 'not_applicable').length;
      // the agent's questions are not held back by the plan's own open-question limit; its research limits count them
      const limits = { ...grownPlan.limits, openQuestions: Math.max(grownPlan.limits.openQuestions, open + written.length) };
      const depth = edge === undefined ? 1 : (grownPlan.questions.find((question) => question.name === edge.question)?.depth ?? 0) + 1;
      const grown = await this.#deps.planner.addQuestions(grownPlan, written, edge, { model, limits, maxDepth: depth, run: ctx.run, signal: ctx.signal, ...(ctx.progress === undefined ? {} : { progress: ctx.progress }) });
      cost += grown.cost;
      added.push(...grown.added.filter((name) => !added.includes(name)));
      kept.push(...grown.kept);
      grownPlan = { ...grownPlan, roots: grown.roots, questions: grown.questions };
    }
    let plan = start;
    if (groups.size > 0) {
      const spent = { cost, time: this.#deps.clock() - started };
      plan = await this.#update(args.run, who.actor, async (current) => (await this.#settle(mergeGrown(current, grownPlan.questions, grownPlan.roots, spent, current.stop), who.actor)).plan);
    }
    if (args.deepen !== undefined) {
      plan = (await this.expand({ run: args.run, ...(args.deepen.under === undefined ? {} : { under: args.deepen.under }), limits: { depth: args.deepen.depth ?? 1 } }, who, ctx)).plan;
    }
    this.#deps.log.info('context.plan.agent-questions', { run: args.run, added: added.length, kept: kept.length, skipped: skipped.length, by: who.actor });
    return { added, kept, skipped, plan };
  }

  /** A finished plan and its run (for the plan's research: staging, notes, the agent's reads). */
  async read(id: RunId): Promise<{ readonly run: Run; readonly plan: ContextPlan }> {
    const read = await this.#read(id);
    return { run: read.run, plan: await this.#withItems(read.plan) };
  }

  /**
   * Change a plan (its research: staged items, research runs, the target group): `change` gets the plan as it is now and
   * gives the new one; its counts are worked out again and its revision bumped, one change of the run at a time.
   */
  async updatePlan(id: RunId, by: ActorId, change: (plan: ContextPlan) => ContextPlan | Promise<ContextPlan>): Promise<ContextPlan> {
    return this.#update(id, by, async (plan) => {
      const next = await change(plan);
      return { ...next, counts: planCounts(next) };
    });
  }

  /**
   * Change a plan's questions (a knob): `change` gets the plan as it is now and gives the new one; then, as after an
   * answer, every question's status, reason and options are written to its item, and the counts worked out again.
   */
  async change(id: RunId, by: ActorId, change: (plan: ContextPlan) => ContextPlan | Promise<ContextPlan>): Promise<ContextPlan> {
    return this.#update(id, by, async (plan) => (await this.#settle(await change(plan), by)).plan);
  }

  /**
   * New words for an open question's item (a knob condensed or reworded it): its question, title and when. The item
   * keeps its name (the name is its identity); its content (the options) is written when the plan settles.
   */
  async reword(name: QualifiedName, words: string): Promise<void> {
    if (!planMade(name)) return;
    const record = await this.#deps.store.table('context').get(name);
    if (record === undefined) return;
    const text = words.trim().slice(0, 500);
    if (record.decl.question === text) return;
    const decl = { ...record.decl, title: text, description: text, question: text, when: `When deciding: ${text}`.slice(0, 500) };
    await this.#deps.write({ ...record, decl, tokens: { full: record.tokens?.full ?? 0, summary: estimateTokens(text) }, lastModified: this.#deps.clock(), updatedAt: this.#deps.clock() });
  }

  /** The plan run, and its plan; refused for a run that isn't a finished plan. */
  async #read(id: RunId): Promise<{ readonly run: Run; readonly plan: ContextPlan }> {
    const run = await this.#deps.runs().get(id);
    if (run?.fn !== PLAN_FN) throw reject(404, 'NO_PLAN', `there is no plan ${id} (give the id of a hub/plan run)`);
    if (run.status !== 'done' || run.outcome?.status !== 'done') throw reject(409, 'PLAN_NOT_READY', `plan ${id} is ${run.status === 'running' || run.status === 'queued' ? 'still being made' : run.status}`);
    const parsed = ContextPlan.safeParse(run.outcome.result);
    if (!parsed.success) throw reject(409, 'PLAN_UNREADABLE', `plan ${id} could not be read`);
    return { run, plan: parsed.data };
  }

  /** Change the plan run's result: `change` gets the plan as it is now and gives the new one, with the revision bumped. */
  async #update(id: RunId, by: ActorId, change: (plan: ContextPlan) => Promise<ContextPlan>): Promise<ContextPlan> {
    let out: ContextPlan | undefined;
    await this.#deps.runs().updateResult(id, async (current: Json): Promise<Json> => {
      const parsed = ContextPlan.safeParse(current);
      if (!parsed.success) throw reject(409, 'PLAN_UNREADABLE', `plan ${id} could not be read`);
      const next = await change(structuredClone(parsed.data));
      out = { ...next, revision: parsed.data.revision + 1, updatedAt: this.#deps.clock() };
      // as JSON: a field a decoded call left undefined (a source without its optional hash) is dropped, not refused
      return Json.parse(JSON.parse(JSON.stringify(ContextPlan.parse(out))));
    }, by);
    if (out === undefined) throw reject(409, 'PLAN_UNREADABLE', `plan ${id} could not be updated`);
    return out;
  }

  /** The questions in play under one (itself included), or every question in play. */
  #under(plan: Pick<ContextPlan, 'questions'>, under: QualifiedName | undefined, settled: ReturnType<typeof settlePlan>): Set<QualifiedName> {
    const byName = new Map(plan.questions.map((question) => [question.name, question]));
    if (under === undefined) return new Set(plan.questions.filter((question) => settled.get(question.name)?.live === true).map((question) => question.name));
    const out = new Set<QualifiedName>([under]);
    const queue = [under];
    while (queue.length > 0) {
      const question = byName.get(queue.shift() ?? under);
      for (const option of question?.options ?? []) {
        if (question !== undefined && question.picked.length > 0 && !question.picked.includes(option.id)) continue;
        for (const child of option.raises) if (!out.has(child) && settled.get(child)?.live === true) { out.add(child); queue.push(child); }
      }
    }
    return out;
  }

  /** Re-planning: the open questions under one lose their options (and what they raised), to be written again. */
  #reset(plan: ContextPlan, scope: ReadonlySet<QualifiedName>, under: QualifiedName | undefined): void {
    for (const question of plan.questions) {
      if (!scope.has(question.name) || question.name === under || question.known === true || planAnswered(question) || !question.planned) continue;
      for (const option of question.options) for (const child of option.raises) {
        const kid = plan.questions.find((one) => one.name === child);
        if (kid !== undefined) kid.parents = kid.parents.filter((edge) => edge.question !== question.name);
      }
      question.options = [];
      question.planned = false;
    }
    dropOrphans(plan);
  }

  /** Each question's status and reason from the plan, written to the items plans made; what changed, and the plan with its counts. */
  async #settle(plan: ContextPlan, by: ActorId): Promise<{ readonly plan: ContextPlan; readonly changed: Array<{ name: QualifiedName; status: ContextStatus }> }> {
    const { store, clock } = this.#deps;
    const settled = settlePlan(plan);
    const changed: Array<{ name: QualifiedName; status: ContextStatus }> = [];
    for (const question of plan.questions) {
      const live = settled.get(question.name)?.live === true;
      const status = plannedStatus(question, live);
      if (live && question.reasonEdited !== true) delete question.statusReason;
      if (!live && question.reasonEdited !== true) question.statusReason = settled.get(question.name)?.reason;
      if (!planMade(question.name) || question.known === true) { question.status = status; continue; }
      const record = await store.table('context').get(question.name);
      if (record === undefined) { question.status = status; continue; }
      // a person hid it on the Context page: the plan leaves it hidden
      if (record.status === 'hidden') { question.status = 'hidden'; continue; }
      const content = planAnswered(question) ? answerContent(question) : optionsContent(question);
      const reason = status === 'not_applicable' ? question.statusReason : undefined;
      let next = record;
      if (record.status !== status || (status === 'not_applicable' && record.statusReason !== reason)) next = withStatus(next, status, { by, reason, at: clock() });
      if (next.decl.content !== content) next = { ...next, decl: { ...next.decl, content }, tokens: { full: estimateTokens(content), summary: next.tokens?.summary ?? 0 } };
      if (next !== record) {
        // the plan wrote its question, when and who asks: the metadata job leaves it (it would split the options apart)
        await this.#deps.write({ ...next, metadata: { model: PLAN_PURPOSE, at: clock(), contentHash: metadataHash(next), fields: ['question', 'when', 'askedBy'] }, lastModified: clock(), updatedAt: clock() });
        if (record.status !== status) changed.push({ name: question.name, status });
      }
      question.status = status;
    }
    return { plan: { ...plan, counts: planCounts(plan) }, changed };
  }

  /** The plan with each question's status and reason as its item has them now (a person may have changed one on the Context page). */
  async #withItems(plan: ContextPlan): Promise<ContextPlan> {
    const questions = await Promise.all(plan.questions.map(async (question): Promise<PlanQuestion> => {
      const record = await this.#deps.store.table('context').get(question.name);
      if (record === undefined) return question;
      const { statusReason: _reason, ...rest } = question;
      return { ...rest, status: record.status, ...(record.statusReason === undefined ? (question.reasonEdited === true && _reason !== undefined ? { statusReason: _reason } : {}) : { statusReason: record.statusReason }) };
    }));
    return { ...plan, questions };
  }
}

/** The request a plan run was asked for, from its args. */
function descriptionOf(args: Json): string {
  if (typeof args === 'object' && args !== null && !Array.isArray(args) && typeof args['description'] === 'string') return args['description'];
  return 'A plan';
}

/** Remove questions that no longer sit anywhere (not first questions, under no option), and what only they raised. */
export function dropOrphans(plan: ContextPlan): void {
  for (;;) {
    const named = new Set(plan.questions.map((question) => question.name));
    const orphan = plan.questions.find((question) => !plan.roots.includes(question.name) && !question.parents.some((edge) => named.has(edge.question)));
    if (orphan === undefined) return;
    plan.questions = plan.questions.filter((question) => question.name !== orphan.name);
    for (const question of plan.questions) {
      question.parents = question.parents.filter((edge) => edge.question !== orphan.name);
      for (const option of question.options) option.raises = option.raises.filter((name) => name !== orphan.name);
    }
  }
}

/**
 * The plan as it is now with what planning deeper grew merged in: each question's options, parents and level from the
 * grown copy, its answer from now; new questions added; questions the grown copy dropped (re-planning) removed.
 */
export function mergeGrown(current: ContextPlan, grown: readonly PlanQuestion[], roots: readonly QualifiedName[], spent: { readonly cost: number; readonly time: number }, stop: ContextPlan['stop']): ContextPlan {
  const now = new Map(current.questions.map((question) => [question.name, question]));
  const questions = grown.map((question): PlanQuestion => {
    const answered = now.get(question.name);
    if (answered === undefined) return question;
    // a knob used meanwhile (parked, broken up) stands, as the plan has it now
    const { parked: _parked, brokenInto: _broken, ...grownQuestion } = question;
    return {
      ...grownQuestion, ...(answered.parked === undefined ? {} : { parked: answered.parked }), ...(answered.brokenInto === undefined ? {} : { brokenInto: answered.brokenInto }), picked: answered.picked.filter((id) => question.options.some((option) => option.id === id)),
      ...(answered.text === undefined ? {} : { text: answered.text }), ...(answered.answeredBy === undefined ? {} : { answeredBy: answered.answeredBy }),
      ...(answered.answeredAt === undefined ? {} : { answeredAt: answered.answeredAt }), status: answered.status,
      ...(answered.statusReason === undefined ? {} : { statusReason: answered.statusReason }), ...(answered.reasonEdited === undefined ? {} : { reasonEdited: answered.reasonEdited }),
    };
  });
  const plan: ContextPlan = { ...current, roots: [...roots], questions, cost: current.cost + spent.cost, time: current.time + spent.time, stop };
  dropOrphans(plan);
  return plan;
}
