/**
 * The planner behind `hub/plan` and `hub/plan_expand`: it grows a plan's decision
 * tree breadth first until a limit is reached.
 *
 * 1. **First questions** (a new plan): the plan model lists the questions the request needs answered at its own level.
 * 2. **Matching**: every question it writes is matched with what context already keeps, by search and the decision
 *    model (`matchPlanQuestions`, the one search that sees open plan questions). A question asked before, in this plan
 *    or another, is the same item: it joins the plan once, with an edge from each option that raises it. A question
 *    whose item already has an answer is `known` (answered in context) and needs no options. Anything else becomes a
 *    `pending_plan` item with no content (`hub/plan.q-<hash>`).
 * 3. **Options**: each open question gets the request, the questions above it with their picks (or the option this
 *    branch is for), and writes its options and the questions each raises, which join the plan one level deeper.
 *    The options become the item's content.
 *
 * It stops at the first limit: `minutes` and `cost` are checked before each round of model calls; `openQuestions`
 * keeps a new open question out of the plan (it waits in its option's `later`), and so does `depth`. Questions left
 * without options are `planned: false`, so planning deeper (`expand`) carries on where it stopped. Up to three option
 * calls of one level go at once; their answers are applied in order, so a plan is the same however they finish.
 */
import type { Logger } from '@ayepi/log';
import {
  formatCost,
  contextAnswered, optionsContent, qualify, splitName, type ActorId, type ContextAskedBy, type ContextDecl, type ContextPlan, type ContextRecord, type LlmMessage, type PlanEdge,
  type PlanLimits, type PlanOption, type PlanQuestion, type PlanStop, type ProgressReport, type QualifiedName, type ResolvedRole, type RunId,
} from '@fnloom/core';
import type { LlmGateway } from '../execution/index.ts';
import { HUB_SYSTEM } from '../catalog/availability.ts';
import { sha256Hex } from '../link/keys.ts';
import { estimateTokens } from '../resources/rules.ts';
import type { HubStore } from '../store/index.ts';
import type { PlanMatch } from './plan-match.ts';
import {
  OPTIONS_INSTRUCTIONS, optionsPrompt, Options, PLAN_MAX_OPTIONS, PLAN_MAX_RAISED, PLAN_MAX_ROOTS, PLAN_PURPOSE, Questions, QUESTIONS_INSTRUCTIONS, questionsPrompt,
  type AncestorLine, type WrittenQuestion,
} from './plan-prompts.ts';

/** How many options calls of one level go at once. */
const PARALLEL = 3;

/** The tag every item a plan makes carries. */
export const PLAN_TAG = 'plan';

/** The local-name prefix of the items plans make (`hub/plan.q-1a2b3c4d`). */
export const PLAN_ITEM_PREFIX = 'plan.q-';

/** Whether an item is one a plan made (its status and content are the plans'); any other item is only read. */
export function planMade(name: QualifiedName): boolean {
  const { system, local } = splitName(name);
  return system === 'hub' && local.startsWith(PLAN_ITEM_PREFIX);
}

/** The local-name prefix of the context a plan's research stages (`hub/plan.s-1a2b3c4d`). */
export const PLAN_STAGED_PREFIX = 'plan.s-';

/** Whether an item is context a plan's research staged (its name says so; its origin is `plan`). */
export function planStaged(name: QualifiedName): boolean {
  const { system, local } = splitName(name);
  return system === 'hub' && local.startsWith(PLAN_STAGED_PREFIX);
}

/** The item staged context becomes: named from its plan, question and text, so staging the same again is the same item. */
export function planStagedName(plan: RunId, question: string, text: string): QualifiedName {
  return qualify('hub', `${PLAN_STAGED_PREFIX}${sha256Hex(`${plan}\n${normalized(question)}\n${text.trim()}`).slice(0, 8)}`);
}

/** The item a new plan question becomes, named from its words so the same words are the same item. */
export function planItemName(question: string): QualifiedName {
  return qualify('hub', `${PLAN_ITEM_PREFIX}${sha256Hex(normalized(question)).slice(0, 8)}`);
}

/** A question's words, compared: lower case, single spaces, no closing punctuation. */
export function normalized(question: string): string {
  return question.trim().toLowerCase().replace(/\s+/g, ' ').replace(/[?.!\s]+$/, '');
}

/** What the planner needs. */
export interface PlannerDeps {
  readonly store: HubStore;
  readonly llm: () => Pick<LlmGateway, 'chat'>;
  readonly clock: () => number;
  readonly log: Logger;
  readonly hubActor: ActorId;
  /** Match questions with existing items (`ContextQuestions.matchPlanQuestions`); undefined while no decision model is set. */
  readonly match: (questions: readonly string[], signal: AbortSignal, options: { readonly run?: RunId; readonly onCost?: (cost: number) => void }) => Promise<PlanMatch[] | undefined>;
  /** Store an item with its edges and index rows, and say it changed. */
  readonly write: (record: ContextRecord) => Promise<void>;
}

/** One planning session's work: what to plan, within which limits, for which run. */
export interface PlanJob {
  readonly model: ResolvedRole;
  readonly limits: PlanLimits;
  /** The deepest level questions may be added at (a new plan: `limits.depth`; planning deeper: from its question). */
  readonly maxDepth: number;
  readonly run?: RunId;
  readonly signal: AbortSignal;
  readonly progress?: (report: ProgressReport) => void;
  /** The tree as it is so far, each time it reports (so a plan being written can be watched while it grows). */
  readonly draft?: (grown: { readonly roots: readonly QualifiedName[]; readonly questions: readonly PlanQuestion[]; readonly cost: number }) => void;
}

/** Whether a run's signal says stop now (read afresh: a round of calls may have stopped it). */
function stoppedNow(signal: AbortSignal): boolean {
  return signal.aborted;
}

/** Why the planner could not start. */
export class PlanFailed extends Error {}

/** A question with what the model wrote for it, applied in order once a round's calls are back. */
interface Written {
  readonly name: QualifiedName;
  readonly options: readonly { readonly label: string; readonly detail: string; readonly raises: readonly WrittenQuestion[] }[] | undefined;
}

/** The plan being grown: its questions by name, and what is still to do. */
class Work {
  readonly questions = new Map<QualifiedName, PlanQuestion>();
  readonly byWords = new Map<string, QualifiedName>();
  roots: QualifiedName[];
  queue: QualifiedName[] = [];
  cost = 0;
  /** The first limit that kept a question out (open questions, depth), kept to report if nothing stops harder. */
  held: PlanStop | undefined;
  /** What stopped it outright (time, cost, a stop). */
  stopped: PlanStop | undefined;
  readonly started: number;

  constructor(plan: Pick<ContextPlan, 'roots' | 'questions'>, started: number) {
    this.roots = [...plan.roots];
    for (const question of plan.questions) {
      this.questions.set(question.name, { ...question, parents: [...question.parents], options: question.options.map((option) => ({ ...option, raises: [...option.raises] })) });
      this.byWords.set(normalized(question.question), question.name);
    }
    this.started = started;
  }

  /** Open questions now: in the plan, not answered in context, no answer of their own. */
  open(): number {
    let count = 0;
    for (const question of this.questions.values()) if (question.known !== true && question.picked.length === 0 && (question.text ?? '') === '' && question.status !== 'not_applicable') count += 1;
    return count;
  }

  list(): PlanQuestion[] {
    return [...this.questions.values()];
  }

  /** A question and every question above it, along all its parents: what its options may never raise. */
  above(name: QualifiedName): Set<QualifiedName> {
    const seen = new Set<QualifiedName>([name]);
    const queue = [name];
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      for (const edge of this.questions.get(next)?.parents ?? []) {
        if (seen.has(edge.question)) continue;
        seen.add(edge.question);
        queue.push(edge.question);
      }
    }
    return seen;
  }
}

/** Grows plans. */
export class ContextPlanner {
  readonly #deps: PlannerDeps;

  constructor(deps: PlannerDeps) {
    this.#deps = deps;
  }

  /** A new plan's tree: its first questions, then options breadth first within the limits. */
  async create(description: string, job: PlanJob): Promise<{ readonly roots: QualifiedName[]; readonly questions: PlanQuestion[]; readonly stop: PlanStop; readonly cost: number }> {
    const work = new Work({ roots: [], questions: [] }, this.#deps.clock());
    this.#report(work, job, 'Listing the questions');
    const answer = await this.#deps.llm().chat(
      { request: { messages: this.#messages(QUESTIONS_INSTRUCTIONS, questionsPrompt(description)), responseFormat: Questions.responseFormat }, model: { model: job.model.model }, provider: job.model.provider },
      { purpose: PLAN_PURPOSE, ...(job.run === undefined ? {} : { run: job.run }) }, job.signal,
    );
    work.cost += answer.cost;
    const first = (Questions.read(answer.value)?.questions ?? []).filter((one) => one.question.trim() !== '').slice(0, PLAN_MAX_ROOTS);
    if (first.length === 0) throw new PlanFailed('The plan model gave no questions for that request; say more about what is to be done and try again.');
    work.roots = (await this.#attach(work, first, undefined, 1, job)).added;
    await this.#grow(work, description, job);
    return { roots: work.roots, questions: work.list(), stop: work.stopped ?? work.held ?? 'complete', cost: work.cost };
  }

  /**
   * Plan deeper in an existing plan: write options for `todo` (questions without them, in order), add the questions
   * options kept for later (`later`, for the options in `laterOf`), and go on breadth first within the job's limits.
   */
  async grow(
    plan: Pick<ContextPlan, 'description' | 'roots' | 'questions'>, todo: readonly QualifiedName[], laterOf: readonly PlanEdge[], job: PlanJob,
  ): Promise<{ readonly roots: QualifiedName[]; readonly questions: PlanQuestion[]; readonly stop: PlanStop; readonly cost: number }> {
    const work = new Work(plan, this.#deps.clock());
    for (const edge of laterOf) {
      const parent = work.questions.get(edge.question);
      const option = parent?.options.find((one) => one.id === edge.option);
      if (parent === undefined || option?.later === undefined || option.later.length === 0) continue;
      const later = option.later.map((question): WrittenQuestion => ({ question, askedBy: 'person' }));
      delete option.later;
      await this.#raise(work, parent, option, later, job);
    }
    for (const name of todo) if (!work.queue.includes(name) && work.questions.get(name)?.planned === false) work.queue.push(name);
    await this.#grow(work, plan.description, job);
    return { roots: work.roots, questions: work.list(), stop: work.stopped ?? work.held ?? 'complete', cost: work.cost };
  }

  /**
   * Add questions someone else wrote (the plan agent's `hub/plan_questions`) to an existing plan, under `edge` (none:
   * first questions), matched with context like any question the planner writes (`#attach`), then write the options of
   * the new open ones. Their options' own questions wait in `later` unless `job.maxDepth` reaches them.
   */
  async addQuestions(
    plan: Pick<ContextPlan, 'description' | 'roots' | 'questions'>, written: readonly WrittenQuestion[], edge: PlanEdge | undefined, job: PlanJob,
  ): Promise<{ readonly roots: QualifiedName[]; readonly questions: PlanQuestion[]; readonly added: QualifiedName[]; readonly kept: string[]; readonly stop: PlanStop; readonly cost: number }> {
    const work = new Work(plan, this.#deps.clock());
    let added: QualifiedName[];
    let kept: string[];
    if (edge === undefined) {
      const attached = await this.#attach(work, written, undefined, 1, job);
      for (const name of attached.added) if (!work.roots.includes(name)) work.roots.push(name);
      ({ added, kept } = attached);
    } else {
      const parent = work.questions.get(edge.question);
      const option = parent?.options.find((one) => one.id === edge.option);
      if (parent === undefined || option === undefined) throw new PlanFailed(`${edge.question} has no option ${edge.option} in this plan`);
      const before = new Set(option.raises);
      const laterBefore = option.later?.length ?? 0;
      await this.#raise(work, parent, option, written, job);
      added = option.raises.filter((name) => !before.has(name));
      kept = (option.later ?? []).slice(laterBefore);
    }
    await this.#grow(work, plan.description, job);
    return { roots: work.roots, questions: work.list(), added, kept, stop: work.stopped ?? work.held ?? 'complete', cost: work.cost };
  }

  /** Write options level by level until the queue is empty or a limit stops it. */
  async #grow(work: Work, description: string, job: PlanJob): Promise<void> {
    const { clock, log } = this.#deps;
    while (work.queue.length > 0) {
      if (job.signal.aborted) { work.stopped = 'stopped'; break; }
      if (clock() - work.started >= job.limits.minutes * 60_000) { work.stopped = 'time'; break; }
      if (work.cost >= job.limits.cost) { work.stopped = 'cost'; break; }
      // the next round: up to three questions of the shallowest level waiting
      const depth = Math.min(...work.queue.map((name) => work.questions.get(name)?.depth ?? Number.POSITIVE_INFINITY));
      const round = work.queue.filter((name) => (work.questions.get(name)?.depth ?? 0) === depth).slice(0, PARALLEL);
      work.queue = work.queue.filter((name) => !round.includes(name));
      this.#report(work, job, `Writing options at level ${depth}`);
      const written = await Promise.all(round.map(async (name): Promise<Written> => {
        const question = work.questions.get(name);
        if (question === undefined || question.planned) return { name, options: undefined };
        try {
          return { name, options: await this.#options(work, description, question, job) };
        } catch (error) {
          if (!job.signal.aborted) log.warn('context.plan.options-failed', { question: name, error: error instanceof Error ? error.message : String(error) });
          return { name, options: undefined };
        }
      }));
      for (const one of written) {
        const question = work.questions.get(one.name);
        if (question === undefined || one.options === undefined) continue;
        await this.#apply(work, question, one.options, job);
      }
      if (stoppedNow(job.signal)) { work.stopped = 'stopped'; break; }
    }
    this.#report(work, job, 'Done');
  }

  /** One question's options from the plan model. */
  async #options(work: Work, description: string, question: PlanQuestion, job: PlanJob): Promise<Written['options']> {
    const answer = await this.#deps.llm().chat(
      { request: { messages: this.#messages(OPTIONS_INSTRUCTIONS, optionsPrompt(description, this.#ancestors(work, question), question.question)), responseFormat: Options.responseFormat }, model: { model: job.model.model }, provider: job.model.provider },
      { purpose: PLAN_PURPOSE, ...(job.run === undefined ? {} : { run: job.run }) }, job.signal,
    );
    work.cost += answer.cost;
    const options = (Options.read(answer.value)?.options ?? []).filter((option) => option.label.trim() !== '').slice(0, PLAN_MAX_OPTIONS);
    return options.map((option) => ({ label: option.label.trim().slice(0, 200), detail: option.detail.trim().slice(0, 1000), raises: option.raises.filter((one) => one.question.trim() !== '').slice(0, PLAN_MAX_RAISED) }));
  }

  /** Put a question's options on it (and its item), then add the questions each raises one level deeper. */
  async #apply(work: Work, question: PlanQuestion, written: NonNullable<Written['options']>, job: PlanJob): Promise<void> {
    question.options = written.map((option, index): PlanOption => ({ id: `o${index + 1}`, label: option.label, ...(option.detail === '' ? {} : { detail: option.detail }), raises: [] }));
    question.planned = true;
    await this.#writeContent(question);
    for (const [index, option] of question.options.entries()) {
      const raised = written[index]?.raises ?? [];
      if (raised.length > 0) await this.#raise(work, question, option, raised, job);
    }
  }

  /**
   * Add the questions an option raises under it, or keep them for later when a limit says so. An option never raises
   * its own question or one above it (the model sometimes writes them again): they are dropped, by their words here
   * and by the item the matching finds in `#attach`, so the tree stays a tree with shared questions, never a loop.
   */
  async #raise(work: Work, parent: PlanQuestion, option: PlanOption, written: readonly WrittenQuestion[], job: PlanJob): Promise<void> {
    const above = work.above(parent.name);
    const raised = written.filter((one) => {
      const same = work.byWords.get(normalized(one.question));
      return same === undefined || !above.has(same);
    });
    if (raised.length === 0) return;
    if (parent.depth + 1 > job.maxDepth) {
      option.later = [...(option.later ?? []), ...raised.map((one) => one.question.trim())];
      work.held ??= 'depth';
      return;
    }
    const { added, kept } = await this.#attach(work, raised, { question: parent.name, option: option.id }, parent.depth + 1, job, above);
    for (const name of added) if (!option.raises.includes(name)) option.raises.push(name);
    if (kept.length > 0) option.later = [...(option.later ?? []), ...kept];
  }

  /**
   * Add questions to the plan under `edge` (none: first questions): each the same item as a question with the same
   * words in the plan, else the item the matching found, else a new open item. A new open question past the
   * open-question limit is kept out (`kept`). A question the matching finds to be one of `above` (the raising option's
   * own question and those above it) is dropped.
   */
  async #attach(
    work: Work, raised: readonly WrittenQuestion[], edge: PlanEdge | undefined, depth: number, job: PlanJob, above: ReadonlySet<QualifiedName> = new Set(),
  ): Promise<{ readonly added: QualifiedName[]; readonly kept: string[] }> {
    const added: QualifiedName[] = [];
    const kept: string[] = [];
    const fresh: WrittenQuestion[] = [];
    for (const one of raised) {
      const words = normalized(one.question);
      const same = work.byWords.get(words);
      if (same !== undefined) { this.#link(work, same, edge, depth, added); continue; }
      if (!fresh.some((other) => normalized(other.question) === words)) fresh.push({ question: one.question.trim().slice(0, 500), askedBy: one.askedBy });
    }
    if (fresh.length === 0) return { added, kept };
    const matches = await this.#deps.match(fresh.map((one) => one.question), job.signal, { ...(job.run === undefined ? {} : { run: job.run }), onCost: (cost) => { work.cost += cost; } });
    if (matches === undefined) throw new PlanFailed('No decision model is set, so the plan can\'t check its questions against context (an admin sets the Decisions role).');
    for (const [index, one] of fresh.entries()) {
      const matched = matches[index]?.match?.record ?? (await this.#deps.store.table('context').get(planItemName(one.question)));
      const name = matched?.name ?? planItemName(one.question);
      if (above.has(name)) continue;
      if (work.questions.has(name)) { this.#link(work, name, edge, depth, added); work.byWords.set(normalized(one.question), name); continue; }
      const known = matched !== undefined && (contextAnswered(matched) || !planMade(matched.name));
      if (!known && work.open() >= job.limits.openQuestions) { kept.push(one.question); work.held ??= 'open_questions'; continue; }
      const record = matched ?? (await this.#create(one.question, one.askedBy));
      const question: PlanQuestion = {
        name, question: record.decl.question ?? one.question, askedBy: record.askedBy ?? one.askedBy, depth,
        parents: edge === undefined ? [] : [edge], options: [], planned: known, ...(known ? { known: true } : {}), picked: [],
        // an open question is open in this plan, whatever another plan ruled
        status: known ? record.status : 'pending_plan', ...(known && record.statusReason !== undefined ? { statusReason: record.statusReason } : {}),
      };
      work.questions.set(name, question);
      work.byWords.set(normalized(one.question), name);
      work.byWords.set(normalized(question.question), name);
      added.push(name);
      if (!known) work.queue.push(name);
    }
    return { added, kept };
  }

  /** Link a question already in the plan under one more option (a shared question), raising its level when this one is shallower. */
  #link(work: Work, name: QualifiedName, edge: PlanEdge | undefined, depth: number, added: QualifiedName[]): void {
    const question = work.questions.get(name);
    if (question === undefined) return;
    if (edge === undefined) { if (!work.roots.includes(name)) work.roots.push(name); } else if (edge.question !== name && !question.parents.some((one) => one.question === edge.question && one.option === edge.option)) question.parents.push(edge);
    if (depth < question.depth) question.depth = depth;
    if (!added.includes(name)) added.push(name);
  }

  /** A new open plan question: a hub item with no answer, seen only by plans. */
  async #create(question: string, askedBy: ContextAskedBy): Promise<ContextRecord> {
    const { clock } = this.#deps;
    const name = planItemName(question);
    const words = question.trim().slice(0, 500);
    const decl: ContextDecl = {
      name: splitName(name).local, title: words, description: words, content: '', question: words, when: `When deciding: ${words}`.slice(0, 500),
      imports: [], fns: [], suggestFns: [], suggest: 'none', visible: 'both', tags: [PLAN_TAG],
    };
    const record: ContextRecord = {
      name, system: HUB_SYSTEM, declaredBy: 'runtime', decl, status: 'pending_plan', askedBy, lastModified: clock(),
      tokens: { full: 0, summary: estimateTokens(words) }, mentions: { context: [], fns: [] }, stale: false, updatedAt: clock(),
    };
    await this.#deps.write(record);
    return record;
  }

  /** An open plan item's content: its options (no model sees it until it is answered). */
  async #writeContent(question: PlanQuestion): Promise<void> {
    if (!planMade(question.name)) return;
    const record = await this.#deps.store.table('context').get(question.name);
    if (record === undefined || record.status !== 'pending_plan') return;
    const content = optionsContent(question);
    if (record.decl.content === content) return;
    await this.#deps.write({ ...record, decl: { ...record.decl, content }, tokens: { full: estimateTokens(content), summary: record.tokens?.summary ?? 0 }, updatedAt: this.#deps.clock() });
  }

  /** The questions above one (along its first parents, from the top), with their picks or what they offer. */
  #ancestors(work: Work, question: PlanQuestion): AncestorLine[] {
    const lines: AncestorLine[] = [];
    const seen = new Set<QualifiedName>([question.name]);
    let at: PlanQuestion = question;
    while (lines.length < 12) {
      const edge: PlanEdge | undefined = at.parents[0];
      const parent: PlanQuestion | undefined = edge === undefined ? undefined : work.questions.get(edge.question);
      if (edge === undefined || parent === undefined || seen.has(parent.name)) break;
      seen.add(parent.name);
      const picked = parent.options.filter((option) => parent.picked.includes(option.id)).map((option) => option.label);
      const via = parent.options.find((option) => option.id === edge.option)?.label;
      lines.unshift({
        question: parent.question, offered: parent.options.map((option) => option.label),
        ...(picked.length > 0 ? { picked } : {}), ...(parent.text === undefined || parent.text === '' ? {} : { text: parent.text }), ...(via === undefined ? {} : { via }),
      });
      at = parent;
    }
    return lines;
  }

  #messages(system: string, user: string): LlmMessage[] {
    return [{ role: 'system', content: system }, { role: 'user', content: user }];
  }

  /** Say how far it is: the fraction of the nearest limit used, and the numbers. */
  #report(work: Work, job: PlanJob, doing: string): void {
    job.draft?.({ roots: [...work.roots], questions: work.list(), cost: work.cost });
    if (job.progress === undefined) return;
    const elapsed = this.#deps.clock() - work.started;
    const open = work.open();
    const fraction = Math.min(1, Math.max(elapsed / (job.limits.minutes * 60_000), job.limits.cost === 0 ? 1 : work.cost / job.limits.cost, open / job.limits.openQuestions));
    const deepest = Math.max(0, ...work.list().map((question) => question.depth));
    job.progress({ fraction, message: `${doing} · ${work.questions.size} questions (${open} open) · level ${deepest} · ${formatCost(work.cost)} · ${Math.round(elapsed / 1000)} s` });
  }
}
