/**
 * A plan's research: context a plan finds with read fns and stages into a target group for the person to approve.
 *
 * - **Staged items** are real context items with status `staged` and origin `plan` (`context-graph.ts`), each citing
 *   at least one source (`Provenance`). Nothing reads them but the plan, until the person approves.
 * - **The uniqueness check** is done by the hub's own code, not by the agent: each staged item's nearest items are
 *   rated in one batch (by the decision model, or an LLM when the admin picks one) and the item is classed `new`,
 *   `updates` (newer or more detail than an existing item), `conflicts` (disagrees with one) or `duplicate` (already
 *   known). `classifyStaged` is the rule.
 * - **The plan agent's settings** (`PlanAgentDef`): an admin's stored definition, with the limits research runs to.
 *
 * Where research reads (`PlanSources`, `PlanSystems`) and the limits it runs to (`PlanResearchLimits`) are the args of a
 * research run (`PlanResearchArgs`).
 */
import { z } from 'zod';
import { ContextGroupId } from './context-owners.ts';
import { ModelChoice } from './llm.ts';
import { formatCost } from './money.ts';
import { InstanceName, QualifiedName, RunId, SystemName, Timestamp, Usd } from './primitives.ts';
import { Provenance } from './provenance.ts';

// ─── Where research reads ─────────────────────────────────────────────────────

/** Which context research searches: all the person may see, these groups (and those under them), or none. */
export const PlanSources = z.union([
  z.object({ context: z.literal('all') }),
  z.object({ groups: z.array(ContextGroupId).min(1).max(50) }),
  z.object({ context: z.literal('none') }),
]).describe('Which context the research may search: `{ "context": "all" }` (everything the person can see), `{ "groups": [...] }` (only these groups and the groups under them), or `{ "context": "none" }`.');
export type PlanSources = z.infer<typeof PlanSources>;

/** Which systems research reads with: every system that has read fns, or these (each on all its instances, or some). */
export const PlanSystems = z.union([
  z.literal('all'),
  z.array(z.object({ system: SystemName, instances: z.array(InstanceName).min(1).max(50).optional() })).min(1).max(50),
]).describe('Which systems the research may read with: `"all"` (every system that has read fns), or a list of systems, each with the instances to use (all of its instances when left out).');
export type PlanSystems = z.infer<typeof PlanSystems>;

/** One source's own caps within a research run: calls and US dollars. */
export const PlanSourceCap = z.object({ calls: z.number().int().min(0).optional(), cost: Usd.min(0).optional() });
export type PlanSourceCap = z.infer<typeof PlanSourceCap>;

/** The limits a research run keeps to: minutes, US dollars, items staged, questions added, and per-source caps. */
export const PlanResearchLimits = z.object({
  minutes: z.number().min(0.1).max(240).optional().describe('The most minutes the research may take.'),
  cost: Usd.min(0).max(100).optional().describe('The most US dollars the research may spend, its reads and model calls together.'),
  staged: z.number().int().min(0).max(500).optional().describe('The most context items it may stage.'),
  questions: z.number().int().min(0).max(200).optional().describe('The most questions it may add to the plan.'),
  perSource: z.record(z.string().min(1), PlanSourceCap).optional().describe('Caps of each source, by system (`web`) or system and instance (`fs/laptop`): calls and US dollars.'),
});
export type PlanResearchLimits = z.infer<typeof PlanResearchLimits>;

// ─── Research runs ────────────────────────────────────────────────────────────

/** `hub/plan_research`: research a plan (or one question of it) and stage what is missing from context. */
export const PlanResearchArgs = z.object({
  run: RunId.describe('The plan: the id of the hub/plan run that made it.'),
  focus: QualifiedName.optional().describe('One question of the plan to research, by its context name; leave out to research the whole plan.'),
  guidance: z.string().trim().max(4000).optional().describe('What the person wants looked at, in their words.'),
  model: z.string().trim().min(1).max(200).optional().describe('The model the plan agent uses for this research: a model the person may use (its id as the hub lists it) or a model category. Leave it out for the plan agent\'s settings, else the Plan agent role\'s model.'),
  sources: PlanSources,
  systems: PlanSystems,
  target: ContextGroupId.describe('The context group what is found is staged into (and added to when the plan is approved).'),
  limits: PlanResearchLimits.optional(),
});
export type PlanResearchArgs = z.infer<typeof PlanResearchArgs>;

/**
 * `research` of `hub/plan`: research the new plan as soon as its first questions are written, with these options (a
 * research's args without the plan and a question: it researches the whole plan). Its `model` is the plan agent's
 * for this research, not the planner's (that is `model` of `hub/plan` itself).
 */
export const PlanResearchOptions = PlanResearchArgs.omit({ run: true, focus: true }).describe(
  'Research the plan once its first questions are written: what the plan agent may read and search, where it stages what it finds, its model and its limits (as hub/plan_research takes them). The person approves the research on its card first and may change any of it there.',
);
export type PlanResearchOptions = z.infer<typeof PlanResearchOptions>;

/** How a research run ended: it finished, stopped at a limit, failed, or was cancelled. */
export const PLAN_RESEARCH_STOPS = ['done', 'limit', 'failed', 'cancelled'] as const;
export const PlanResearchStop = z.enum(PLAN_RESEARCH_STOPS);
export type PlanResearchStop = z.infer<typeof PlanResearchStop>;

/** What a research run did: what it staged (by class), the questions it added, what it cost and took, how it ended. */
export const PlanResearchResult = z.object({
  research: RunId.describe('The research run (this run): the staged items cite reads under it.'),
  agent: RunId.optional().describe('The plan agent\'s own run, under this one.'),
  staged: z.object({ new: z.number().int().min(0), updates: z.number().int().min(0), conflicts: z.number().int().min(0), duplicate: z.number().int().min(0) })
    .describe('The context it staged that is still staged, by how each compares with context: new, updates an existing item, conflicts with one, duplicate.'),
  questions: z.number().int().min(0).describe('How many questions it added to the plan.'),
  cost: Usd.describe('What it spent in US dollars, its reads and model calls together.'),
  time: z.number().min(0).describe('How long it took (ms).'),
  stop: PlanResearchStop.describe('`done`: it finished. `limit`: a limit stopped it. `failed`: it failed. `cancelled`: someone stopped it.'),
  summary: z.string().max(4000).describe('The plan agent\'s own summary of what it found and what is still open.'),
  notes: z.array(z.string().max(1000)).max(20).describe('What to know about how it ran: limits lowered to the admin\'s ceilings, and the like.'),
});
export type PlanResearchResult = z.infer<typeof PlanResearchResult>;

/**
 * What makes a chat the plan agent's (`Session.plan`): the plan it researches, its research run, the group it stages
 * into, which context it may search, the caps of each source, the question it focuses on, and how many items and
 * questions it may add. The plan agent's own tools read their plan from here, and the hub's gate holds its calls to it.
 */
export const PlanScope = z.object({
  plan: RunId,
  research: RunId,
  target: ContextGroupId,
  sources: PlanSources,
  /** Each source's caps, by system (`web`) or system and instance (`fs/laptop`). */
  perSource: z.record(z.string().min(1), PlanSourceCap).default({}),
  /** The instances it may read with, per system (none listed: any of the system's the person may use). */
  instances: z.record(SystemName, z.array(InstanceName).min(1)).default({}),
  focus: QualifiedName.optional(),
  /** The most items it may stage and questions it may add. */
  staged: z.number().int().min(0).optional(),
  questions: z.number().int().min(0).optional(),
});
export type PlanScope = z.infer<typeof PlanScope>;

/** The research limits a run gets: what was asked (else the settings' defaults), each lowered to its ceiling, with why. */
export interface ResolvedResearchLimits {
  readonly limits: { readonly minutes: number; readonly cost: number; readonly staged: number; readonly questions: number; readonly perSource: NonNullable<PlanResearchLimits['perSource']> };
  /** Each limit lowered to a ceiling, in words for the person and the caller. */
  readonly notes: readonly string[];
}

/** A number limit with its default and ceiling: asked, else the default, never over the ceiling. */
function held(asked: number | undefined, fallback: number | undefined, ceiling: number | undefined, last: number): { value: number; lowered?: number } {
  const wanted = asked ?? fallback ?? ceiling ?? last;
  return ceiling !== undefined && wanted > ceiling ? { value: ceiling, lowered: wanted } : { value: wanted };
}

/**
 * The limits a research run keeps to: each one asked for, else the plan agent's default, lowered to its ceiling when
 * over it (and said so in `notes`). A source's caps are lowered to the ceiling's caps of that source when it has some.
 */
export function researchLimits(asked: PlanResearchLimits | undefined, def: Pick<PlanAgentDef, 'defaults' | 'ceilings'>): ResolvedResearchLimits {
  const notes: string[] = [];
  const words = { minutes: (n: number) => `${n} minutes`, cost: (n: number) => formatCost(n), staged: (n: number) => `${n} staged items`, questions: (n: number) => `${n} questions` } as const;
  const out = { minutes: 0, cost: 0, staged: 0, questions: 0 };
  for (const field of ['minutes', 'cost', 'staged', 'questions'] as const) {
    const last = PLAN_AGENT_DEFAULTS.defaults[field];
    const one = held(asked?.[field], def.defaults[field], def.ceilings[field], last);
    out[field] = one.value;
    if (one.lowered !== undefined) notes.push(`You asked for ${words[field](one.lowered)}; the admin's ceiling for research is ${words[field](one.value)}, so it runs with that.`);
  }
  const perSource: Record<string, PlanSourceCap> = { ...def.defaults.perSource };
  for (const [source, cap] of Object.entries(asked?.perSource ?? {})) perSource[source] = { ...perSource[source], ...cap };
  for (const [source, ceiling] of Object.entries(def.ceilings.perSource ?? {})) {
    const cap = perSource[source] ?? {};
    const next: PlanSourceCap = { ...cap };
    if (ceiling.calls !== undefined && (cap.calls === undefined || cap.calls > ceiling.calls)) {
      if (cap.calls !== undefined) notes.push(`You asked for ${cap.calls} calls of ${source}; the admin's ceiling is ${ceiling.calls}, so it runs with that.`);
      next.calls = ceiling.calls;
    }
    if (ceiling.cost !== undefined && (cap.cost === undefined || cap.cost > ceiling.cost)) {
      if (cap.cost !== undefined) notes.push(`You asked for ${formatCost(cap.cost)} of ${source}; the admin's ceiling is ${formatCost(ceiling.cost)}, so it runs with that.`);
      next.cost = ceiling.cost;
    }
    perSource[source] = next;
  }
  return { limits: { ...out, perSource }, notes };
}

/** The source a call counts against: its system and instance (`fs/laptop`) when it has a cap, else its system. */
export function sourceCapOf(perSource: Readonly<Record<string, PlanSourceCap>>, system: string, instance: string | undefined): { readonly key: string; readonly cap: PlanSourceCap } | undefined {
  const exact = instance === undefined ? undefined : perSource[`${system}/${instance}`];
  if (exact !== undefined && instance !== undefined) return { key: `${system}/${instance}`, cap: exact };
  const whole = perSource[system];
  return whole === undefined ? undefined : { key: system, cap: whole };
}

// ─── Staged items and the uniqueness check ────────────────────────────────────

/**
 * How a staged item compares with what context already holds: `new`, `updates` (it says the same as an existing item,
 * newer or with more detail), `conflicts` (it disagrees with one), `duplicate` (already known).
 */
export const STAGED_CLASSES = ['new', 'updates', 'conflicts', 'duplicate'] as const;
export const StagedClass = z.enum(STAGED_CLASSES);
export type StagedClass = z.infer<typeof StagedClass>;

/** How a staged item stands to one existing item: every class but `new`. */
export const STAGED_MATCH_CLASSES = ['updates', 'conflicts', 'duplicate'] as const satisfies readonly StagedClass[];
export const StagedMatchClass = z.enum(STAGED_MATCH_CLASSES);
export type StagedMatchClass = z.infer<typeof StagedMatchClass>;

/** One existing item a staged item matched: how they stand, how sure the decision model was, or the LLM's reason. */
export const StagedMatch = z.object({
  name: QualifiedName,
  class: StagedMatchClass,
  probability: z.number().min(0).max(1).optional(),
  reason: z.string().max(1000).optional(),
});
export type StagedMatch = z.infer<typeof StagedMatch>;

/** Who rated a staged item against its nearest items: the decision model or an LLM. */
export const STAGED_CHECKERS = ['decide', 'llm'] as const;
export const StagedChecker = z.enum(STAGED_CHECKERS);
export type StagedChecker = z.infer<typeof StagedChecker>;

/** One uniqueness check of a staged item: its class, the items it matched, by which model, when, and the text it read. */
export const StagedCheck = z.object({
  class: StagedClass,
  matches: z.array(StagedMatch).max(50),
  by: StagedChecker,
  model: z.string(),
  at: Timestamp,
  /** The hash of the staged item's text the check read (a change checks it again). */
  contentHash: z.string(),
});
export type StagedCheck = z.infer<typeof StagedCheck>;

/**
 * The decision model's three answers about a staged item and one existing item: whether they answer the same question
 * (`same`), whether their answers disagree (`disagree`), and whether the staged one adds to it (`adds`: newer, or more
 * detail). Each is the probability of yes.
 */
export interface StagedPair {
  readonly name: QualifiedName;
  readonly same: number;
  readonly disagree: number;
  readonly adds: number;
}

/**
 * The class of a staged item from the ratings of its nearest items, and the items it matched (best first):
 * 1. no item is the same question at or above the threshold → `new`;
 * 2. one that is the same and disagrees → `conflicts`;
 * 3. one that is the same and adds (newer or more detail) → `updates`;
 * 4. otherwise → `duplicate`.
 * Each match keeps its own class; the item's class is the strongest among them (conflicts, then updates, then duplicate).
 */
export function classifyStaged(pairs: readonly StagedPair[], threshold: number): { readonly class: StagedClass; readonly matches: StagedMatch[] } {
  const matches = pairs
    .filter((pair) => pair.same >= threshold)
    .sort((a, b) => b.same - a.same)
    .map((pair): StagedMatch => ({
      name: pair.name, probability: pair.same,
      class: pair.disagree >= threshold ? 'conflicts' : pair.adds >= threshold ? 'updates' : 'duplicate',
    }));
  if (matches.length === 0) return { class: 'new', matches };
  const order: readonly StagedMatchClass[] = ['conflicts', 'updates', 'duplicate'];
  const strongest = order.find((kind) => matches.some((match) => match.class === kind)) ?? 'duplicate';
  return { class: strongest, matches };
}

/** The class of a staged item from the classes of its matches (an LLM's answer): the strongest, `new` with none. */
export function classOfMatches(matches: readonly Pick<StagedMatch, 'class'>[]): StagedClass {
  const order: readonly StagedMatchClass[] = ['conflicts', 'updates', 'duplicate'];
  return order.find((kind) => matches.some((match) => match.class === kind)) ?? 'new';
}

// ─── Knobs ────────────────────────────────────────────────────────────────────

/**
 * The quick knobs on a plan question: more options, condense it, break it up, reword it simpler, research just it, park
 * it (not now, or I don't know), or ask for a recommendation with reasons.
 */
export const PLAN_KNOBS = ['more_options', 'condense', 'break_up', 'reword', 'research', 'park', 'recommend'] as const;
export const PlanKnob = z.enum(PLAN_KNOBS);
export type PlanKnob = z.infer<typeof PlanKnob>;

// ─── The plan agent's settings ────────────────────────────────────────────────

/** How the uniqueness check rates: the decision model (the default), or an LLM (a model the admin picks, else the plan role's). */
export const PlanCheckBy = z.discriminatedUnion('by', [
  z.object({ by: z.literal('decide') }),
  z.object({ by: z.literal('llm'), model: ModelChoice.optional() }),
]);
export type PlanCheckBy = z.infer<typeof PlanCheckBy>;

/** The defaults of the plan agent's settings. */
export const PLAN_AGENT_DEFAULTS = {
  maxIterations: 40,
  defaults: { minutes: 10, cost: 1.5, staged: 30, questions: 20 },
  ceilings: { minutes: 60, cost: 10, staged: 200, questions: 100 },
  check: { by: 'decide' },
  nearest: 8,
  recheckDays: 7,
  maxStagedPerCall: 10,
} as const satisfies {
  readonly maxIterations: number; readonly defaults: PlanResearchLimits; readonly ceilings: PlanResearchLimits; readonly check: PlanCheckBy;
  readonly nearest: number; readonly recheckDays: number; readonly maxStagedPerCall: number;
};

/**
 * The plan agent's settings, as an admin stores them (hub option `planAgent`): its instructions and model (else its
 * role's), how many steps it may take, the limits a research run gets when it asks none (`defaults`) and the most it
 * may ask (`ceilings`), how staged items are checked, how many nearest items each is compared with, after how many days
 * an item is checked again before approval, and how many items one stage call may hold.
 */
export const PlanAgentDef = z.object({
  instructions: z.string().max(20_000).optional(),
  model: ModelChoice.optional(),
  maxIterations: z.number().int().min(1).max(200).default(PLAN_AGENT_DEFAULTS.maxIterations),
  defaults: PlanResearchLimits.default(PLAN_AGENT_DEFAULTS.defaults),
  ceilings: PlanResearchLimits.default(PLAN_AGENT_DEFAULTS.ceilings),
  check: PlanCheckBy.default(PLAN_AGENT_DEFAULTS.check),
  nearest: z.number().int().min(1).max(30).default(PLAN_AGENT_DEFAULTS.nearest),
  recheckDays: z.number().min(0).max(365).default(PLAN_AGENT_DEFAULTS.recheckDays),
  maxStagedPerCall: z.number().int().min(1).max(50).default(PLAN_AGENT_DEFAULTS.maxStagedPerCall),
});
export type PlanAgentDef = z.infer<typeof PlanAgentDef>;

/** The hub option an admin's plan agent settings are stored in. */
export const PLAN_AGENT_OPTION = 'planAgent';

/** The plan agent: the hub's agent a plan's research runs (`hub/plan_research`), its settings laid over its payload. */
export const PLAN_AGENT_FN = 'hub/plan_agent';

/**
 * The plan agent's settings as the admin page shows them: the settings in force (the stored ones over the defaults),
 * whether an admin stored any and who, the built-in instructions they replace, and the agent's versions so far.
 */
export const PlanAgentView = z.object({
  def: PlanAgentDef,
  stored: z.boolean(),
  setBy: z.string().optional(),
  updatedAt: Timestamp.optional(),
  /** The agent's built-in instructions (what `instructions` replaces when set). */
  base: z.string(),
  /** The defaults every setting falls back to. */
  defaults: PlanAgentDef,
  /** The plan agent's versions, newest first: one for each change of its settings. */
  versions: z.array(z.object({ version: z.string(), at: Timestamp, by: z.string().optional() })),
});
export type PlanAgentView = z.infer<typeof PlanAgentView>;

/** Save the plan agent's settings (`def`), or reset them to the defaults (`reset`). */
export const SetPlanAgentArgs = z.object({
  def: PlanAgentDef.optional().describe('The settings to save: instructions, model, steps, research limits, the uniqueness check. Leave out with `reset`.'),
  reset: z.boolean().optional().describe('True puts every setting back to its default.'),
});
export type SetPlanAgentArgs = z.infer<typeof SetPlanAgentArgs>;

/** One system research may read with, as the research form offers it: its read fns and its instances. */
export const PlanResearchSystem = z.object({
  system: SystemName,
  title: z.string(),
  reads: z.number().int().min(0),
  instances: z.array(z.object({ name: InstanceName, title: z.string(), connected: z.boolean() })),
});
export type PlanResearchSystem = z.infer<typeof PlanResearchSystem>;

/** What the research form and its approval card offer: the systems with read fns, and the limits' defaults and ceilings. */
export const PlanResearchChoices = z.object({
  systems: z.array(PlanResearchSystem),
  defaults: PlanResearchLimits,
  ceilings: PlanResearchLimits,
});
export type PlanResearchChoices = z.infer<typeof PlanResearchChoices>;

// ─── The agent's staging tool ─────────────────────────────────────────────────

/** One item the plan agent stages: its words, the question it answers, when it is for, its text and its sources. */
export const StageItem = z.object({
  title: z.string().trim().min(1).max(200).describe('A short title.'),
  question: z.string().trim().min(1).max(500).describe('The one question this item answers, in plain words.'),
  when: z.string().trim().min(1).max(500).describe('When a model should read it: the situations it is for.'),
  text: z.string().trim().min(1).max(20_000).describe('What was found, written to be read on its own; only what the sources say.'),
  sources: z.array(Provenance).min(1).max(20).describe('Where it came from: at least one source, each naming the run of the read that found it.'),
  informs: z.array(QualifiedName).max(20).optional().describe('The plan questions it helps answer, by their context names.'),
  quotes: z.array(z.string().max(2000)).max(10).optional().describe('Short quotes from the sources, for the person (never shown to other models).'),
});
export type StageItem = z.infer<typeof StageItem>;

/** `hub/plan_stage`: stage items into the plan (each checked against context before it is kept). */
export const PlanStageArgs = z.object({
  items: z.array(StageItem).min(1).max(50).describe('The items to stage (the settings cap how many one call may hold).'),
});
export type PlanStageArgs = z.infer<typeof PlanStageArgs>;

/** What staging did with each item: its name and class with the items it matched, or why it was refused. */
export const PlanStageResult = z.object({
  staged: z.array(z.object({ name: QualifiedName, title: z.string(), class: StagedClass, matches: z.array(StagedMatch), restaged: z.boolean() })),
  refused: z.array(z.object({ index: z.number().int().min(0), title: z.string(), reason: z.string() })),
});
export type PlanStageResult = z.infer<typeof PlanStageResult>;

/** `hub/plan_unstage`: withdraw staged items of the plan. */
export const PlanUnstageArgs = z.object({
  names: z.array(QualifiedName).min(1).max(100).describe('The staged items to withdraw, by name.'),
  reason: z.string().trim().min(1).max(500).optional().describe('Why, for the person.'),
});
export type PlanUnstageArgs = z.infer<typeof PlanUnstageArgs>;

/** What withdrawing did. */
export const PlanUnstageResult = z.object({ withdrawn: z.array(QualifiedName), skipped: z.array(z.object({ name: QualifiedName, reason: z.string() })) });
export type PlanUnstageResult = z.infer<typeof PlanUnstageResult>;
