/**
 * Context plans (`hub/plan`): a decision tree of the questions a request
 * needs answered before a plan can be made. Each question is a context item (a `pending_plan` item until it is
 * answered, so it appears once however many branches or plans raise it), each with its options, and each option with
 * the questions it raises if it is chosen. A question can sit under several options, so the tree is a DAG.
 *
 * There is no separate plan record: the plan
 * is the saved result of the `hub/plan` run that made it, and answering, planning deeper and re-planning update
 * that result (`RunService.updateResult`), so its chat card always shows the plan as it is now.
 *
 * This module holds the shapes and the rules every reader applies: which questions are still in play once some are
 * answered (`settlePlan`), the counts a card shows (`planCounts`), the text an answered question keeps as its content
 * (`answerContent`), the reason a ruled-out question gets (`ruledOutReason`), and the markdown export (`planMarkdown`).
 */
import { z } from 'zod';
import { formatCost } from './money.ts';
import { ContextAskedBy, ContextStatus } from './context-questions.ts';
import { ContextGroupId } from './context-owners.ts';
import { PlanResearchOptions, StagedClass, StagedMatch, STAGED_CLASSES } from './plan-research.ts';
import { Provenance } from './provenance.ts';
import { ActorId, QualifiedName, RunId, Timestamp, Usd } from './primitives.ts';

// ─── Limits ───────────────────────────────────────────────────────────────────

/** The limits a plan runs to when the call gives none: 60 open questions, depth 6, 10 minutes, $2. */
export const PLAN_LIMIT_DEFAULTS = { openQuestions: 60, depth: 6, minutes: 10, cost: 2 } as const;

/** The limits a call may set; each one left out takes its default (`PLAN_LIMIT_DEFAULTS`). */
export const PlanLimitsArgs = z.object({
  openQuestions: z.number().int().min(1).max(500).optional().describe('The most open (unanswered) questions the plan may hold; planning stops when it is reached. Default 60.'),
  depth: z.number().int().min(1).max(12).optional().describe('How many levels of questions deep the plan may go (1: only the first questions and their options). Default 6.'),
  minutes: z.number().min(0.1).max(120).optional().describe('The most minutes planning may take. Default 10.'),
  cost: z.number().min(0).max(100).optional().describe('The most US dollars the model calls may cost. Default 2.'),
});
export type PlanLimitsArgs = z.infer<typeof PlanLimitsArgs>;

/** Limits with every one set. */
export const PlanLimits = z.object({ openQuestions: z.number().int().min(1), depth: z.number().int().min(1), minutes: z.number().min(0), cost: z.number().min(0) });
export type PlanLimits = z.infer<typeof PlanLimits>;

/** The limits a call asked for, with the defaults filled in. */
export function planLimits(given?: PlanLimitsArgs): PlanLimits {
  return {
    openQuestions: given?.openQuestions ?? PLAN_LIMIT_DEFAULTS.openQuestions, depth: given?.depth ?? PLAN_LIMIT_DEFAULTS.depth,
    minutes: given?.minutes ?? PLAN_LIMIT_DEFAULTS.minutes, cost: given?.cost ?? PLAN_LIMIT_DEFAULTS.cost,
  };
}

/**
 * Why planning stopped: `complete` (no question was left to write options for), one of the limits (`open_questions`,
 * `depth`, `time`, `cost`), or `stopped` (the run was cancelled or its model calls failed).
 */
export const PLAN_STOPS = ['complete', 'open_questions', 'depth', 'time', 'cost', 'stopped'] as const;
export const PlanStop = z.enum(PLAN_STOPS);
export type PlanStop = z.infer<typeof PlanStop>;

/** Each stop in plain words, for cards and the export. */
export const PLAN_STOP_WORDS: Readonly<Record<PlanStop, string>> = {
  complete: 'Every question has its options',
  open_questions: 'Stopped at the open-question limit',
  depth: 'Stopped at the depth limit',
  time: 'Stopped at the time limit',
  cost: 'Stopped at the cost limit',
  stopped: 'Stopped before it finished',
};

// ─── The plan ─────────────────────────────────────────────────────────────────

/** An option's id within its question: `o1`, `o2`, … */
export const PlanOptionId = z.string().regex(/^o\d+$/);

/** One option of a question, and the questions it raises if it is chosen. */
export const PlanOption = z.object({
  id: PlanOptionId,
  label: z.string().min(1).max(200),
  /** What choosing it means, in a sentence or two. */
  detail: z.string().max(1000).optional(),
  /** The questions choosing it raises, by context name (each a question of the plan). */
  raises: z.array(QualifiedName),
  /** Questions it raises that a limit kept out of the plan; planning deeper here adds them. */
  later: z.array(z.string().min(1).max(500)).optional(),
});
export type PlanOption = z.infer<typeof PlanOption>;

/** Where a question sits: under an option of another question (none for the plan's first questions). */
export const PlanEdge = z.object({ question: QualifiedName, option: PlanOptionId });
export type PlanEdge = z.infer<typeof PlanEdge>;

/** One question of a plan: the context item it is, its options, and its answer when it has one. */
export const PlanQuestion = z.object({
  name: QualifiedName,
  question: z.string().min(1),
  askedBy: ContextAskedBy.optional(),
  /** Its level: 1 for the first questions, one more than the shallowest question it sits under. */
  depth: z.number().int().min(1),
  /** The options it sits under; empty for a first question. */
  parents: z.array(PlanEdge),
  options: z.array(PlanOption),
  /** Whether its options have been written (false: planning deeper would write them). */
  planned: z.boolean(),
  /** It already had an answer in context when the plan found it, so the plan wrote no options for it. */
  known: z.boolean().optional(),
  /** The options picked (one or more), by id. */
  picked: z.array(PlanOptionId),
  /** The person's own words with their answer. */
  text: z.string().max(4000).optional(),
  answeredBy: ActorId.optional(),
  answeredAt: Timestamp.optional(),
  /** Its item's status as the plan last set or read it. */
  status: ContextStatus,
  /** Why it was ruled out, for a `not_applicable` question. */
  statusReason: z.string().optional(),
  /** A person wrote the reason it was ruled out, so the automatic one doesn't replace it. */
  reasonEdited: z.boolean().optional(),
  /**
   * The person put it aside (the Not now / I don't know knob): it stays open but out of the decisions to make now. Who
   * parked it and their note are in its people-only notes.
   */
  parked: z.enum(['not_now', 'dont_know']).optional(),
  /** It was broken up (the Break it up knob) into these questions, which took its place: it is ruled out while they stand. */
  brokenInto: z.array(QualifiedName).min(1).optional(),
});
export type PlanQuestion = z.infer<typeof PlanQuestion>;

/** What a card shows: how many questions are answered, open and ruled out, and the decisions to make now. */
export const PlanCounts = z.object({
  questions: z.number().int().min(0),
  answered: z.number().int().min(0),
  open: z.number().int().min(0),
  ruledOut: z.number().int().min(0),
  /** Open questions nothing undecided sits above (a first question, or one under an option that was picked), parked ones left out. */
  decide: z.number().int().min(0),
  /** Open questions the person parked (Not now / I don't know): still open, not among the decisions to make now; absent when none. */
  parked: z.number().int().min(0).optional(),
  /** Staged context still waiting, by class (absent on plans that never researched). */
  staged: z.record(StagedClass, z.number().int().min(0)).optional(),
});
export type PlanCounts = z.infer<typeof PlanCounts>;

/**
 * Where a staged item stands in its plan: `staged` (waiting), `added` (approved and in use), `pending_group` (approved,
 * waiting for a manager of its group), `kept_old` (an existing item was kept instead), `discarded`, `replaced_old` (it
 * replaced the existing item) or `kept_both`.
 */
export const PLAN_STAGED_STATES = ['staged', 'added', 'pending_group', 'kept_old', 'discarded', 'replaced_old', 'kept_both'] as const;
export const PlanStagedState = z.enum(PLAN_STAGED_STATES);
export type PlanStagedState = z.infer<typeof PlanStagedState>;

/** One item a plan's research staged: its name and title, its class and matches, the questions it informs, and its state. */
export const PlanStaged = z.object({
  name: QualifiedName,
  title: z.string(),
  class: StagedClass,
  matches: z.array(StagedMatch),
  /** The plan questions it helps answer. */
  informs: z.array(QualifiedName),
  state: PlanStagedState,
  stagedAt: Timestamp,
  /** The research run that staged it. */
  research: RunId,
  /** The sources it cites (as on its `plan` origin), for the plan's export. */
  sources: z.array(Provenance).default([]),
  /**
   * Its last re-check before approval (`hub/plan_approve`, items older than the plan agent's `recheckDays`): when,
   * and whether its source or class changed (then it waits for the person to confirm it; the diff is in its notes).
   */
  recheck: z.object({ at: Timestamp, changed: z.boolean() }).optional(),
});
export type PlanStaged = z.infer<typeof PlanStaged>;

/**
 * The research runs' statuses: `waiting` for the person's approval on its card (a research `hub/plan` started), then
 * `running`, and how it ended (`stopped`: a limit, or it never started: denied, its args refused, cancelled).
 */
export const PLAN_RESEARCH_STATUSES = ['waiting', 'running', 'done', 'failed', 'stopped'] as const;

/** One research run of a plan: the question it focused on, how it went, and its summary. */
export const PlanResearchRun = z.object({
  run: RunId,
  focus: QualifiedName.optional(),
  status: z.enum(PLAN_RESEARCH_STATUSES),
  cost: Usd,
  time: z.number().min(0),
  stop: z.string().max(200).optional(),
  summary: z.string().max(4000).optional(),
  /** The questions it added to the plan (its research limits count them). */
  questions: z.array(QualifiedName).default([]),
});
export type PlanResearchRun = z.infer<typeof PlanResearchRun>;

/** A plan: what it is for, how it ran, and its questions (a DAG: question → options → questions). */
export const ContextPlan = z.object({
  description: z.string().min(1),
  limits: PlanLimits,
  stop: PlanStop,
  /** What its model calls cost in all, planning deeper included (US dollars). */
  cost: Usd,
  /** How long planning took in all (ms). */
  time: z.number().min(0),
  startedAt: Timestamp,
  updatedAt: Timestamp,
  /** The first questions, by name. */
  roots: z.array(QualifiedName),
  questions: z.array(PlanQuestion),
  counts: PlanCounts,
  /** Bumped by every change after the plan was made (an answer, planning deeper). */
  revision: z.number().int().min(0),
  /** Context its research staged (and what became of each); empty on plans made before research (they still read). */
  staged: z.array(PlanStaged).default([]),
  /** Its research runs, oldest first. */
  research: z.array(PlanResearchRun).default([]),
  /** The context group research stages into, once one was chosen. */
  target: ContextGroupId.optional(),
  /** When it was approved, by whom, and its summary item. */
  approved: z.object({ at: Timestamp, by: ActorId, item: QualifiedName }).optional(),
});
export type ContextPlan = z.infer<typeof ContextPlan>;
/** A plan as it may be written (the research fields may be left out). */
export type ContextPlanInput = z.input<typeof ContextPlan>;

// ─── Fns and endpoints ────────────────────────────────────────────────────────

/** The model a planning call may ask for instead of the Plan role's (`hub/plan`, `hub/plan_expand`): the planner's. */
export const PlanModelArg = z.string().trim().min(1).max(200).describe('The model that writes the questions and options this time (the planner\'s, not the research\'s): a model the person may use (its id as the hub lists it) or a model category. Leave it out for the Plan role\'s model.');

/**
 * `hub/plan`: a plan for a request, within limits; with `research`, the plan's research starts once the plan is
 * written (`hub/plan_research` under the plan's run, waiting on its approval card).
 */
export const ContextPlanArgs = z.object({
  description: z.string().trim().min(1).max(4000).describe('What is to be planned, in the person\'s words with whatever they said about it: the more it says, the better the questions.'),
  limits: PlanLimitsArgs.optional(),
  model: PlanModelArg.optional(),
  research: PlanResearchOptions.optional(),
});
export type ContextPlanArgs = z.infer<typeof ContextPlanArgs>;

/** A plan by the run that made it. */
export const ContextPlanRef = z.object({ run: RunId.describe('The run of hub/plan that made the plan (its id, such as run_01HZX3).') });
export type ContextPlanRef = z.infer<typeof ContextPlanRef>;

/** `hub/plan_get`: a plan as it is now, or its markdown export. */
export const ContextPlanGetArgs = ContextPlanRef.extend({
  format: z.enum(['plan', 'markdown']).optional().describe('`plan` (the default): the plan itself; `markdown`: the questions, answers and what was ruled out, as markdown to read or share.'),
});
export type ContextPlanGetArgs = z.infer<typeof ContextPlanGetArgs>;

/**
 * A plan with the run it belongs to (what reading or changing one answers). `live`: its run is still writing it, so
 * this is the plan so far (questions keep appearing until the run is done; nothing can be answered yet).
 */
export const ContextPlanView = z.object({ run: RunId, plan: ContextPlan, markdown: z.string().optional(), live: z.boolean().optional() });
export type ContextPlanView = z.infer<typeof ContextPlanView>;

/** One question's answer: the options picked (by id or label; several allowed) and the person's own words. Both empty clears it. */
export const PlanAnswer = z.object({
  question: QualifiedName.describe('The question, by its context name as the plan gives it.'),
  picked: z.array(z.string().min(1)).max(20).describe('The options chosen, by id (o1) or label; several when more than one applies. Empty with no text clears the answer.'),
  text: z.string().max(4000).optional().describe('The person\'s own words with the answer: a detail, a condition, or an answer none of the options gives.'),
});
export type PlanAnswer = z.infer<typeof PlanAnswer>;

/** A person's own reason a ruled-out question doesn't apply (it replaces the automatic one). */
export const PlanReason = z.object({ question: QualifiedName, reason: z.string().trim().min(1).max(500) });
export type PlanReason = z.infer<typeof PlanReason>;

/** `hub/ctx_answer`: answer questions of a plan, and say why ruled-out ones don't apply. */
export const ContextAnswerArgs = ContextPlanRef.extend({
  answers: z.array(PlanAnswer).max(100).optional(),
  reasons: z.array(PlanReason).max(100).optional(),
});
export type ContextAnswerArgs = z.infer<typeof ContextAnswerArgs>;

/** What answering did: the plan now, each question whose status changed, and where planning deeper would help. */
export const ContextAnswerResult = z.object({
  run: RunId,
  plan: ContextPlan,
  changed: z.array(z.object({ name: QualifiedName, status: ContextStatus })),
  /** Questions under a newly picked option that have no options yet (or options a limit kept out): "Plan deeper here". */
  deeper: z.array(QualifiedName),
  /** Answers it could not take, with why (an option the question doesn't have, a question not in the plan). */
  skipped: z.array(z.object({ question: z.string(), reason: z.string() })),
});
export type ContextAnswerResult = z.infer<typeof ContextAnswerResult>;

/** `hub/plan_expand`: plan deeper under a question (or the whole plan), with its own limits; `replan` writes the options under it again. */
export const ContextPlanExpandArgs = ContextPlanRef.extend({
  under: QualifiedName.optional().describe('The question to plan deeper under, by its context name; leave out to go on with the whole plan.'),
  replan: z.boolean().optional().describe('Write the options of the open questions under it again, taking the answers given since into account (after an answer changed).'),
  limits: PlanLimitsArgs.optional().describe('Limits of its own. Its `depth` is counted from the question it plans under (1: only the questions right under it), or, without `under`, from the deepest level that already has options.'),
  model: PlanModelArg.optional(),
});
export type ContextPlanExpandArgs = z.infer<typeof ContextPlanExpandArgs>;

/** One plan in the Context page's list. */
export const ContextPlanSummary = z.object({
  run: RunId,
  description: z.string(),
  counts: PlanCounts,
  stop: PlanStop.optional(),
  /** Still planning (its run hasn't finished). */
  running: z.boolean(),
  actor: ActorId,
  session: z.string().optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type ContextPlanSummary = z.infer<typeof ContextPlanSummary>;

/** The plans list: newest first. */
export const ContextPlansQuery = z.object({ limit: z.number().int().min(1).max(100).optional() });
export type ContextPlansQuery = z.infer<typeof ContextPlansQuery>;
export const ContextPlansPage = z.object({ items: z.array(ContextPlanSummary) });
export type ContextPlansPage = z.infer<typeof ContextPlansPage>;

// ─── Rules ────────────────────────────────────────────────────────────────────

/** Whether a question has an answer: options picked, words of its own, or an answer in context already. */
export function planAnswered(question: Pick<PlanQuestion, 'picked' | 'text' | 'known'>): boolean {
  return question.known === true || question.picked.length > 0 || (question.text ?? '').trim() !== '';
}

/** The labels of a question's picked options, in option order. */
export function pickedLabels(question: Pick<PlanQuestion, 'options' | 'picked'>): string[] {
  return question.options.filter((option) => question.picked.includes(option.id)).map((option) => option.label);
}

/** The first line of an answered question's content: what was picked (and the person's words when nothing was). */
export const ANSWER_PREFIX = 'Picked: ';

/**
 * The content an answered question keeps: the options with the picks marked, plus the person's text. A first
 * line with the picks (what a search hit shows inline), the person's words, then every option, picked ones marked.
 */
export function answerContent(question: Pick<PlanQuestion, 'options' | 'picked' | 'text'>): string {
  const labels = pickedLabels(question);
  const text = (question.text ?? '').trim();
  const lines: string[] = [];
  lines.push(labels.length > 0 ? `${ANSWER_PREFIX}${labels.join('; ')}` : `${ANSWER_PREFIX}none of the options`);
  if (text !== '') lines.push('', text);
  if (question.options.length > 0) {
    lines.push('', 'Options:');
    for (const option of question.options) lines.push(`- [${question.picked.includes(option.id) ? 'x' : ' '}] ${option.label}${option.detail === undefined ? '' : `: ${option.detail}`}`);
  }
  return lines.join('\n');
}

/** The content an open question keeps: its options, none picked yet (only a plan's own matching reads it). */
export function optionsContent(question: Pick<PlanQuestion, 'options'>): string {
  if (question.options.length === 0) return '';
  return ['Options:', ...question.options.map((option) => `- ${option.label}${option.detail === undefined ? '' : `: ${option.detail}`}`)].join('\n');
}

/**
 * What a person chose for a question, as a reason says it: `"Postgres" for 'Which database?'`. Each option's label is
 * quoted, so a long one ("Up to about 10 users, light use") doesn't run on into the question.
 */
function choseFor(parent: Pick<PlanQuestion, 'question' | 'options' | 'picked'>): string {
  const labels = pickedLabels(parent).map((label) => `"${label}"`);
  const chose = labels.length > 0 ? labels.join(' and ') : 'none of the options';
  return `${chose} for '${parent.question}'`;
}

/** The automatic reason a question is ruled out ("You chose Postgres for 'Which database?'", its label quoted). */
export function ruledOutReason(parent: Pick<PlanQuestion, 'question' | 'options' | 'picked'>): string {
  return `You chose ${choseFor(parent)}`;
}

/**
 * The reason a question is ruled out because the question that raised it was itself ruled out (it was never answered):
 * "'Which host?' no longer applies: you chose SQLite for 'Which database?'", naming the answer that ruled that one out
 * when there is one.
 */
export function noLongerAppliesReason(raiser: Pick<PlanQuestion, 'question'>, answered?: Pick<PlanQuestion, 'question' | 'options' | 'picked'>): string {
  return `'${raiser.question}' no longer applies${answered === undefined ? '' : `: you chose ${choseFor(answered)}`}`;
}

/** What `settlePlan` worked out for one question. */
export interface SettledQuestion {
  /** Still in play: a first question, or under an option of a question in play that is picked (or not decided yet). */
  readonly live: boolean;
  /** For one out of play: the reason (the answer that ruled it out, or the ruled-out question it sat under). */
  readonly reason?: string;
}

/** Whether an option's questions stay in play under its question: it is picked, or the question has no picks yet (words alone rule nothing out). */
function optionOpen(question: Pick<PlanQuestion, 'picked'>, option: string): boolean {
  return question.picked.length === 0 || question.picked.includes(option);
}

/** The questions in play from `seeds`: each seed, and every question under an option that is open (`optionOpen`) of a question in play. */
function reach(byName: ReadonlyMap<QualifiedName, PlanQuestion>, seeds: readonly QualifiedName[]): Set<QualifiedName> {
  const live = new Set<QualifiedName>(seeds);
  const queue = [...seeds];
  for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
    const question = byName.get(name);
    if (question === undefined) continue;
    for (const option of question.options) {
      if (!optionOpen(question, option.id)) continue;
      for (const child of option.raises) {
        if (live.has(child) || !byName.has(child)) continue;
        live.add(child);
        queue.push(child);
      }
    }
  }
  return live;
}

/** Whether an option was answered against: its question has picks, and this option isn't one of them. */
function answeredWithout(question: Pick<PlanQuestion, 'picked'>, option: string): boolean {
  return question.picked.length > 0 && !question.picked.includes(option);
}

/**
 * Which questions are still in play. A question is in play when one of the options it sits under belongs to a
 * question in play that is either undecided or has that option picked; every other is ruled out, with a reason.
 *
 * A first question is one the description itself raises, so it is in play on its own. Options may raise it too (the
 * first pass asked it, and then options showed it depends on them: "Which vegetables?" asked first, and raised again by
 * the food-growing options of "What is the garden for?"). Such a question is ruled out only once every option raising
 * it was answered without being picked. A raiser that was only ruled out (never answered) says nothing about it, so it
 * stays in play: "How many people?" answered "Not known yet" must not drop the budget question the description asked
 * just because a question that also raised the budget went with it. Questions below the first level keep the plain rule.
 *
 * The reason names the answer that ruled a question out ("You chose Postgres for 'Which database?'"), or, when the
 * question above it was itself ruled out rather than answered, says that one no longer applies and names the answer
 * that ruled it out.
 */
export function settlePlan(plan: Pick<ContextPlan, 'roots' | 'questions'>): ReadonlyMap<QualifiedName, SettledQuestion> {
  const all = new Map(plan.questions.map((question) => [question.name, question]));
  // a question broken up into others is out of play while they stand: nothing is reached through it
  const byName = new Map([...all].filter(([, question]) => !brokenUp(question, all)));
  const seeds = plan.roots.filter((name) => {
    const edges = (byName.get(name)?.parents ?? []).filter((edge) => edge.question !== name && byName.has(edge.question));
    if (edges.length === 0) return byName.has(name);
    return !edges.every((edge) => {
      const parent = byName.get(edge.question);
      return parent !== undefined && answeredWithout(parent, edge.option);
    });
  });
  const live = reach(byName, seeds);
  /** The questions raising one (its own question left out). */
  const raisers = (question: PlanQuestion): Array<{ readonly edge: PlanEdge; readonly parent: PlanQuestion }> => question.parents
    .flatMap((edge) => { const parent = all.get(edge.question); return parent === undefined || edge.question === question.name ? [] : [{ edge, parent }]; });
  /** A question answered without the option raising this one (one in play first), if any was. */
  const answeredBy = (question: PlanQuestion): PlanQuestion | undefined => {
    const answered = raisers(question).filter((one) => answeredWithout(one.parent, one.edge.option)).map((one) => one.parent);
    return answered.find((parent) => live.has(parent.name)) ?? answered[0];
  };
  /** The answer that ruled a question out, following ruled-out raisers up (`seen` stops a loop). */
  const cause = (question: PlanQuestion, seen: Set<QualifiedName>): PlanQuestion | undefined => {
    if (seen.has(question.name)) return undefined;
    seen.add(question.name);
    const direct = answeredBy(question);
    if (direct !== undefined) return direct;
    for (const { parent } of raisers(question)) {
      const found = cause(parent, seen);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  const out = new Map<QualifiedName, SettledQuestion>();
  for (const question of plan.questions) {
    if (live.has(question.name)) { out.set(question.name, { live: true }); continue; }
    if (brokenUp(question, all)) { out.set(question.name, { live: false, reason: brokenUpReason(question, all) }); continue; }
    const direct = answeredBy(question);
    if (direct !== undefined) { out.set(question.name, { live: false, reason: ruledOutReason(direct) }); continue; }
    const raiser = raisers(question)[0]?.parent;
    if (raiser === undefined) { out.set(question.name, { live: false, reason: 'It no longer sits under any question of the plan' }); continue; }
    out.set(question.name, { live: false, reason: noLongerAppliesReason(raiser, cause(raiser, new Set([question.name]))) });
  }
  return out;
}

/** Whether a question was broken up into others that are still in the plan (then they stand in its place). */
function brokenUp(question: Pick<PlanQuestion, 'brokenInto'>, byName: ReadonlyMap<QualifiedName, PlanQuestion>): boolean {
  return (question.brokenInto ?? []).some((name) => byName.has(name));
}

/** The reason a broken-up question is out: "Broken up into: 'Which host?', 'Which region?'". */
export function brokenUpReason(question: Pick<PlanQuestion, 'brokenInto'>, byName: ReadonlyMap<QualifiedName, Pick<PlanQuestion, 'question'>>): string {
  const parts = (question.brokenInto ?? []).flatMap((name) => { const part = byName.get(name); return part === undefined ? [] : [`'${part.question}'`]; });
  return `Broken up into: ${parts.join(', ')}`;
}

/** The counts a card shows (`PlanCounts`). */
export function planCounts(plan: Pick<ContextPlan, 'roots' | 'questions'> & { readonly staged?: readonly Pick<PlanStaged, 'class' | 'state'>[] | undefined }): PlanCounts {
  const settled = settlePlan(plan);
  const byName = new Map(plan.questions.map((question) => [question.name, question]));
  let answered = 0;
  let open = 0;
  let ruledOut = 0;
  let decide = 0;
  let parked = 0;
  for (const question of plan.questions) {
    if (settled.get(question.name)?.live !== true) { ruledOut += 1; continue; }
    if (planAnswered(question)) { answered += 1; continue; }
    open += 1;
    if (question.parked !== undefined) { parked += 1; continue; }
    const free = plan.roots.includes(question.name) || question.parents.some((edge) => {
      const parent = byName.get(edge.question);
      return parent !== undefined && settled.get(parent.name)?.live === true && parent.picked.includes(edge.option);
    });
    if (free) decide += 1;
  }
  const staged = stagedCounts(plan.staged ?? []);
  return { questions: plan.questions.length, answered, open, ruledOut, decide, ...(parked === 0 ? {} : { parked }), ...(staged === undefined ? {} : { staged }) };
}

/** How many staged items still wait, by class (`undefined` when the plan staged none). */
export function stagedCounts(staged: readonly Pick<PlanStaged, 'class' | 'state'>[]): Record<StagedClass, number> | undefined {
  if (staged.length === 0) return undefined;
  const out: Record<StagedClass, number> = { new: 0, updates: 0, conflicts: 0, duplicate: 0 };
  for (const item of staged) if (item.state === 'staged') out[item.class] += 1;
  return out;
}

/** The card's line: "3 answered · 5 open · 2 decisions to make now". */
export function countsLine(counts: PlanCounts): string {
  const parked = (counts.parked ?? 0) > 0 ? ` · ${String(counts.parked)} parked` : '';
  return `${counts.answered} answered · ${counts.open} open · ${counts.decide} ${counts.decide === 1 ? 'decision' : 'decisions'} to make now${parked}`;
}

/** The status a question's item should have now: ruled out, answered (active), or open (pending_plan); an item known before keeps its own. */
export function plannedStatus(question: Pick<PlanQuestion, 'picked' | 'text' | 'known' | 'status'>, live: boolean): ContextStatus {
  if (!live) return 'not_applicable';
  if (question.known === true) return question.status === 'not_applicable' ? 'active' : question.status;
  return planAnswered(question) ? 'active' : 'pending_plan';
}

// ─── Markdown ─────────────────────────────────────────────────────────────────

/** A plan as markdown: what it is for, every question in the tree's order with its options and answer, and what was ruled out and why. */
export function planMarkdown(plan: ContextPlan): string {
  const byName = new Map(plan.questions.map((question) => [question.name, question]));
  const settled = settlePlan(plan);
  const lines: string[] = [`# Plan: ${plan.description.split('\n')[0] ?? ''}`, ''];
  if (plan.description.includes('\n')) lines.push(...plan.description.split('\n').slice(1).map((line) => `> ${line}`), '');
  lines.push(`${countsLine(plan.counts)} · ${plan.counts.ruledOut} ruled out`, '', `${PLAN_STOP_WORDS[plan.stop]}. ${plan.questions.length} questions, ${formatCost(plan.cost)}, ${Math.round(plan.time / 1000)} s.`, '');
  const seen = new Set<QualifiedName>();
  const walk = (name: QualifiedName, indent: string): void => {
    const question = byName.get(name);
    if (question === undefined || settled.get(name)?.live !== true) return;
    if (seen.has(name)) { lines.push(`${indent}- ${question.question} _(see above)_`); return; }
    seen.add(name);
    const answer = planAnswered(question) ? (question.known === true ? ' — answered in context' : ` — **${pickedLabels(question).join('; ') || 'answered'}**`) : question.parked === undefined ? ' — _open_' : ` — _open, parked (${question.parked === 'not_now' ? 'not now' : 'not known yet'})_`;
    lines.push(`${indent}- **${question.question}**${answer}`);
    if ((question.text ?? '').trim() !== '') lines.push(`${indent}  > ${(question.text ?? '').trim().split('\n').join(`\n${indent}  > `)}`);
    for (const option of question.options) {
      const mark = question.picked.length === 0 ? '- [ ] ' : question.picked.includes(option.id) ? '- [x] ' : '- [ ] ~~';
      const end = question.picked.length > 0 && !question.picked.includes(option.id) ? '~~' : '';
      lines.push(`${indent}  ${mark}${option.label}${end}${option.detail === undefined ? '' : ` — ${option.detail}`}`);
      for (const child of option.raises) walk(child, `${indent}    `);
    }
  };
  lines.push('## Questions', '');
  for (const root of plan.roots) walk(root, '');
  const out = plan.questions.filter((question) => settled.get(question.name)?.live !== true);
  if (out.length > 0) {
    lines.push('', '## Ruled out', '');
    for (const question of out) lines.push(`- ${question.question} — ${question.statusReason ?? settled.get(question.name)?.reason ?? 'ruled out'}`);
  }
  lines.push(...stagedMarkdown(plan.staged));
  return `${lines.join('\n').trimEnd()}\n`;
}

/** The words for a staged item's class and state, in the export. */
const STAGED_CLASS_WORDS: Readonly<Record<StagedClass, string>> = { new: 'new', updates: 'updates what context has', conflicts: 'conflicts with context', duplicate: 'already known' };
const STAGED_STATE_WORDS: Readonly<Record<PlanStagedState, string>> = {
  staged: 'waiting for approval', added: 'added', pending_group: 'waiting for a manager of its group', kept_old: 'kept the existing item',
  discarded: 'discarded', replaced_old: 'replaced the existing item', kept_both: 'added beside the existing item',
};

/** A source as one line of the export. */
export function provenanceLine(source: Provenance): string {
  switch (source.type) {
    case 'url': return source.title === undefined ? source.url : `[${source.title}](${source.url})`;
    case 'file': return `${source.system}${source.instance === undefined ? '' : `/${source.instance}`}:${source.path}${source.lines === undefined ? '' : `#L${source.lines[0]}-${source.lines[1]}`}`;
    case 'fn': return `${source.fn} (run ${source.run})`;
    case 'context': return `context ${source.name}`;
    case 'person': return `said by ${source.by}`;
  }
}

/** The export's "Context found" and "Sources" sections (none for a plan that staged nothing). */
function stagedMarkdown(staged: readonly PlanStaged[]): string[] {
  if (staged.length === 0) return [];
  const lines: string[] = ['', '## Context found', ''];
  for (const kind of STAGED_CLASSES) {
    for (const item of staged.filter((one) => one.class === kind)) lines.push(`- **${item.title}** — ${STAGED_CLASS_WORDS[kind]}; ${STAGED_STATE_WORDS[item.state]}`);
  }
  const sources = [...new Set(staged.filter((item) => item.state !== 'discarded').flatMap((item) => item.sources.map(provenanceLine)))];
  if (sources.length > 0) lines.push('', '## Sources', '', ...sources.map((line) => `- ${line}`));
  return lines;
}
