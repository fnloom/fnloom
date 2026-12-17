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

/** `hub/ctx_plan_research`: research a plan (or one question of it) and stage what is missing from context. */
export const PlanResearchArgs = z.object({
  run: RunId.describe('The plan: the id of the hub/ctx_plan run that made it.'),
  focus: QualifiedName.optional().describe('One question of the plan to research, by its context name; leave out to research the whole plan.'),
  guidance: z.string().trim().max(4000).optional().describe('What the person wants looked at, in their words.'),
  sources: PlanSources,
  systems: PlanSystems,
  target: ContextGroupId.describe('The context group what is found is staged into (and added to when the plan is approved).'),
  limits: PlanResearchLimits.optional(),
});
export type PlanResearchArgs = z.infer<typeof PlanResearchArgs>;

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
