/**
 * Context as questions, the hub's side: every context item is one question and
 * its answer, with a status that says whether it is in use.
 *
 * - `setting.ts`: what new context from systems and resources starts as (the admin's setting).
 * - `carry.ts`: what an item keeps when its source writes it again.
 * - `metadata.ts`: the metadata model's prompt and call (question, when, who asked, shelf life, the answer's part).
 * - `apply.ts`: writing that onto items, splitting an item that answers several questions.
 * - `duplicates.ts`: the duplicate and contradiction check by the decision model.
 * - `worker.ts`: the background job that fills metadata and checks items a few at a time.
 * - `review.ts`: statuses in bulk, the Review queue, merging, not-duplicate, re-extracting, an item's metadata.
 * - `plan-match.ts`: the plan's own matching of questions to existing items (the seam `hub/plan` builds on).
 * - `plan-prompts.ts`, `planner.ts`, `plans.ts`: `hub/plan`'s planner, and plans read, listed, answered and grown
 *   (each plan is its run's saved result, changed with `RunService.updateResult`).
 * - `plan-agent-def.ts`: the plan agent's settings (an admin's, laid over `hub/plan_agent`); `research.ts`: a research run.
 * - `staging.ts`, `uniqueness.ts`: context a plan's research stages (status `staged`, cited, verified) and the hub's
 *   own check of it against context (new, updates, conflicts, duplicate); `plan-rows.ts`: an item's notes and plan links,
 *   removed with it.
 *
 * The resources module builds it (`createContextQuestions`), beside the context library.
 */
import type { Logger } from '@ayepi/log';
import { seesOrigin, type ActorId, type ContextRecord, type ModelChoice, type QualifiedName, type ResolvedRole, type RunId } from '@fnloom/core';
import type { EventBus } from '../bus.ts';
import type { ContextGraph } from '../contextor/index.ts';
import type { LlmGateway, RunService } from '../execution/index.ts';
import type { Indexer, Search } from '../index/index.ts';
import type { Decider } from '../models/index.ts';
import type { HubStore } from '../store/index.ts';
import { ExtractionWriter } from './apply.ts';
import { DuplicateChecker } from './duplicates.ts';
import { MetadataExtractor } from './metadata.ts';
import { matchPlanQuestions, type PlanMatch } from './plan-match.ts';
import { ContextPlanner } from './planner.ts';
import { ContextPlans } from './plans.ts';
import { contextIndexItems } from '../index/indexer.ts';
import { ContextReview } from './review.ts';
import type { ContextOwnership } from '../context-owners/service.ts';
import { QuestionsWorker } from './worker.ts';
import { StagedContext } from './staging.ts';
import { PLAN_PURPOSE } from './plan-prompts.ts';
import { PlanAgentSettings } from './plan-agent-def.ts';
import type { Catalog } from '../catalog/index.ts';
import { StagedUniqueness } from './uniqueness.ts';
import { PlanKnobs } from './knobs.ts';

/** The services of context as questions (`ResourceServices.questions`). */
export interface ContextQuestions {
  readonly review: ContextReview;
  readonly worker: QuestionsWorker;
  readonly extractor: MetadataExtractor;
  readonly writer: ExtractionWriter;
  readonly checker: DuplicateChecker;
  /** Plans (`hub/plan` and the fns and endpoints that read, answer and grow them). */
  readonly plans: ContextPlans;
  /** The uniqueness check of staged context. */
  readonly uniqueness: StagedUniqueness;
  /** Staged context and the plan agent's tools over its plan; absent without context owners (tests of this module alone). */
  readonly staging?: StagedContext;
  /** The plan agent's settings (an admin's, laid over `hub/plan_agent`). */
  readonly planAgent: PlanAgentSettings;
  /** The plan viewer's quick knobs (`hub/plan_knob`) and what it reads of a plan's notes. */
  readonly knobs: PlanKnobs;
  /**
   * For `hub/plan`: each question matched to the existing item that asks the same, if any (open plan questions
   * included, which nothing else searches). Needs a decision model: undefined while none is set.
   */
  matchPlanQuestions(questions: readonly string[], signal: AbortSignal, options?: { readonly run?: RunId; readonly onCost?: (cost: number) => void }): Promise<PlanMatch[] | undefined>;
}

/** What context as questions is built from. */
export interface ContextQuestionsDeps {
  readonly store: HubStore;
  readonly bus: EventBus;
  readonly log: Logger;
  readonly clock: () => number;
  readonly hubActor: ActorId;
  readonly graph: () => ContextGraph;
  readonly indexer: () => Pick<Indexer, 'upsert' | 'remove'>;
  readonly search: () => Pick<Search, 'search'>;
  readonly decider: () => Pick<Decider, 'model' | 'ask'>;
  readonly llm: () => Pick<LlmGateway, 'chat'>;
  /** The metadata role's model now (`ModelRoles.resolve('metadata')`). */
  readonly metadataModel: () => Promise<ResolvedRole | undefined>;
  /** The plan role's model now (`ModelRoles.resolve('plan')`). */
  readonly planModel: () => Promise<ResolvedRole | undefined>;
  /** A model a planning call asks for by name (`model` of `hub/plan`, `hub/plan_expand`), resolved; else why not. */
  readonly pickPlanModel?: (name: string) => Promise<ResolvedRole | { readonly problem: string }>;
  /** A model an admin pinned (the plan agent's check model), against what providers offer now; undefined when it can't be used. */
  readonly resolveModel?: (model: ModelChoice) => Promise<ResolvedRole | undefined>;
  /** The catalog, so saving the plan agent's settings declares the agent again with them; absent in tests of this module alone. */
  readonly catalog?: () => Pick<Catalog, 'manifest' | 'importManifest'>;
  /** Whether an embedder is up now. */
  readonly embedderReady: () => boolean;
  /** Runs, whose saved results are plans. */
  readonly runs: () => Pick<RunService, 'get' | 'updateResult'>;
  readonly settings: { readonly batch: number; readonly interval: number; readonly maxSplit: number; readonly nearest: number; readonly minChars?: number };
  /**
   * Context owners and groups (`context-owners/`): the check compares only what owners allow and proposes what it
   * would change for a person's own items (a split, a newer fact replacing an older), Review is scoped to what the asker
   * decides, and every change is in the history. Absent in tests of this module alone.
   */
  readonly owners?: () => ContextOwnership;
}

/** Build the services. */
export function createContextQuestions(deps: ContextQuestionsDeps): ContextQuestions {
  const { store, bus, log, clock, hubActor, settings } = deps;
  const onContext = (name: QualifiedName): void => { bus.publish('context.changed', { name }); };
  const extractor = new MetadataExtractor({ llm: deps.llm, model: deps.metadataModel, clock });
  const owners = deps.owners;
  const writer = new ExtractionWriter({
    store, graph: deps.graph, indexer: deps.indexer, clock, hubActor, maxSplit: settings.maxSplit, ...(settings.minChars === undefined ? {} : { minChars: settings.minChars }), onContext,
    ...(owners === undefined ? {} : { proposeSplit: (record: ContextRecord, parts: ReadonlyArray<{ title: string; text: string; question: string; when: string }>, model: string) => owners().proposeSplit(record, parts, model) }),
  });
  const checker = new DuplicateChecker({
    store, search: deps.search, decider: deps.decider, clock, nearest: settings.nearest, onContext,
    ...(owners === undefined ? {} : { pairs: (a: ContextRecord, b: ContextRecord) => owners().pairRule(a, b), supersede: (older: ContextRecord, newer: ContextRecord, evidence: { readonly similarity?: number; readonly disagree: number; readonly model: string }) => owners().supersede(older, newer, evidence) }),
  });
  const worker = new QuestionsWorker({ store, bus, log, extractor, writer, checker, batch: settings.batch, interval: settings.interval });
  const review = new ContextReview({
    store, graph: deps.graph, indexer: deps.indexer, clock, log, onContext, ...(owners === undefined ? {} : { owners }),
    onDecided: (decided) => { bus.publish('context.decision', decided); },
    // re-extracting fills the item now, then checks what it wrote
    reextract: async (name, signal) => {
      const applied = await worker.extractOne(name, signal);
      for (const written of applied.written) await checker.check(written, signal).catch(() => undefined);
      return applied;
    },
  });
  const match: ContextQuestions['matchPlanQuestions'] = async (questions, signal, options) => {
    const model = await checker.model();
    if (model === undefined) return undefined;
    return matchPlanQuestions({ store, search: deps.search(), decider: deps.decider() }, questions, {
      model, site: { purpose: PLAN_PURPOSE, ...(options?.run === undefined ? {} : { run: options.run }) }, signal, nearest: settings.nearest,
      ...(options?.onCost === undefined ? {} : { onCost: options.onCost }),
    });
  };
  // a plan's items are stored like the metadata writer stores items: with their edges and index rows
  const write = async (record: ContextRecord): Promise<void> => {
    await store.table('context').put(record);
    await deps.graph().derive(record);
    await deps.indexer().upsert(contextIndexItems(record.name, record.decl, record.system), { vectors: 'background' });
    onContext(record.name);
  };
  const planner = new ContextPlanner({ store, llm: deps.llm, clock, log, hubActor, match, write });
  const plans = new ContextPlans({
    store, clock, log, planner, planModel: deps.planModel, ...(deps.pickPlanModel === undefined ? {} : { pickModel: deps.pickPlanModel }), decideReady: async () => (await checker.model()) !== undefined, embedderReady: deps.embedderReady, runs: deps.runs, write,
  });
  const planAgent = new PlanAgentSettings({ store, clock, log, ...(deps.catalog === undefined ? {} : { catalog: deps.catalog }) });
  // who may see an item: by its owners and groups when they run, else by its origin alone
  const sees = async (record: ContextRecord, who: { readonly actor: ActorId }): Promise<boolean> => (owners === undefined ? seesOrigin(record.origin, who) : owners().sees(record, who));
  const knobs = new PlanKnobs({ store, clock, log, plans: () => plans, llm: deps.llm, runs: deps.runs, sees });
  const uniqueness = new StagedUniqueness({
    store, search: deps.search, decider: deps.decider, llm: deps.llm, clock,
    // an LLM check uses the model the admin pinned in the plan agent's settings, else the plan role's
    llmModel: (check) => (check.model === undefined || deps.resolveModel === undefined ? deps.planModel() : deps.resolveModel(check.model)),
    sees,
  });
  const staging = owners === undefined ? undefined : new StagedContext({
    store, clock, log, owners, plans: () => plans, uniqueness: () => uniqueness,
    // the admin's stored settings (with their defaults)
    def: () => planAgent.def(),
  });
  return { review, worker, extractor, writer, checker, plans, uniqueness, planAgent, knobs, ...(staging === undefined ? {} : { staging }), matchPlanQuestions: match };
}
