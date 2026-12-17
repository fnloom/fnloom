/**
 * The uniqueness check of staged context (a plan's research, `staging.ts`): done by the hub's own code, not by the
 * agent, so it is predictable and the same every time.
 *
 * 1. **A quick search per item**: by meaning over its question, then by words over its text, at most `nearest`
 *    candidates. Only items the person may see, not switched off, with a status in `STAGED_MATCH_STATUSES` (staged
 *    items of other plans included, so two plans don't stage the same fact twice); never the item itself nor another
 *    item of the same plan. It is the only search that sees `staged` items besides a search within a plan.
 * 2. **One batch of ratings** for every item and candidate:
 *    - `decide` (the default): three yes/no questions per pair to the decision model (`same`, `disagree`, `adds`), in
 *      calls the decider splits; `classifyStaged` (core) with the decide role's threshold gives each item's class.
 *    - `llm`: one structured call per up to `LLM_BATCH` items with their candidates; matches naming items that weren't
 *      candidates are dropped.
 * 3. A candidate staged by another plan is reported with the reason "staged in plan <run>".
 *
 * Its cost goes to the research run (the `site`'s run).
 */
import { a } from '@aeye/schema';
import {
  classifyStaged, classOfMatches, crawlBatchSize, QualifiedName, STAGED_MATCH_CLASSES, switchedOff, yesProbability,
  type ContextRecord, type ContextStatus, type DecisionQuestion, type PlanCheckBy, type ResolvedRole, type RunId, type StagedCheck, type StagedMatch, type StagedPair,
} from '@fnloom/core';
import type { LlmGateway } from '../execution/index.ts';
import type { Search } from '../index/index.ts';
import type { Decider } from '../models/index.ts';
import { structuredAnswer } from '../models/structured.ts';
import type { Asking } from '../resources/index.ts';
import type { HubStore } from '../store/index.ts';
import { itemForDecision } from './duplicates.ts';
import { metadataHash } from './pending.ts';

/** The statuses the uniqueness check compares with: in use, waiting, ruled out, and other plans' staged items. */
export const STAGED_MATCH_STATUSES: readonly ContextStatus[] = ['active', 'pending_removal', 'pending_approval', 'not_applicable', 'staged'];

/** The purpose the check's model calls are recorded with. */
export const UNIQUENESS_PURPOSE = 'plan-uniqueness';

/** How many staged items one LLM call rates. */
export const LLM_BATCH = 8;

/** The most characters of a staged item's text the words search reads. */
const WORDS_CHARS = 1_000;

/** What the check needs. */
export interface UniquenessDeps {
  readonly store: HubStore;
  readonly search: () => Pick<Search, 'search'>;
  readonly decider: () => Pick<Decider, 'model' | 'ask'>;
  readonly llm: () => Pick<LlmGateway, 'chat'>;
  /** The model an LLM check uses (the admin's pick, else the plan role's); undefined while there is none. */
  readonly llmModel: (check: Extract<PlanCheckBy, { by: 'llm' }>) => Promise<ResolvedRole | undefined>;
  /** Whether the person may see an item (`ContextOwnership.sees`). */
  readonly sees: (record: ContextRecord, who: Asking) => Promise<boolean>;
  readonly clock: () => number;
}

/** How one check runs: rated how, against how many nearest items, in which run, and told what it cost. */
export interface UniquenessOptions {
  readonly check: PlanCheckBy;
  readonly nearest: number;
  readonly signal: AbortSignal;
  /** The research run the check is part of (its calls are charged to it). */
  readonly run?: RunId | undefined;
  readonly onCost?: (cost: number) => void;
}

/** Why the check couldn't run (no decision model, no LLM). */
export class UniquenessUnavailable extends Error {}

/** The plan a staged item belongs to, from its origin. */
function planOf(record: Pick<ContextRecord, 'origin'>): RunId | undefined {
  return record.origin?.type === 'plan' ? record.origin.plan : undefined;
}

/** The LLM's answer: per staged item (by its number), the candidates it matches (by their number) and how. */
const LlmRatings = structuredAnswer(a.object({
  items: a.array(a.object({
    staged: a.number().describe('The number of the new item, as given.'),
    matches: a.array(a.object({
      candidate: a.number().describe('The number of the existing item, as given.'),
      class: a.enum(STAGED_MATCH_CLASSES).describe('updates: the same question, and the new item is newer or has more detail; conflicts: the same question, and the answers disagree; duplicate: the same question and the same answer.'),
      reason: a.string().describe('Why, in one short sentence.'),
    })).describe('Only existing items that answer the same question as the new item; empty when none does.'),
  })),
}));

/** What the LLM is told. */
const LLM_INSTRUCTIONS = [
  'You check new items of knowledge an AI agent found while researching, against items of knowledge the harness already keeps. Each item is the answer to one question.',
  'For each new item, say which existing items (only among its own candidates) answer the same question (the same subject and the same need, even in other words), and how the new one stands to each: `updates` (newer, or with more detail), `conflicts` (the answers disagree) or `duplicate` (it says nothing the existing item does not). An existing item that answers a different question is not a match, however close its subject.',
].join('\n');

/** The decision model's three questions about a staged item (A) and one candidate (B). */
function pairQuestions(candidate: ContextRecord): { same: DecisionQuestion; disagree: DecisionQuestion; adds: DecisionQuestion } {
  const other = itemForDecision(candidate);
  return {
    same: { type: 'predicate', instructions: `Item B:\n${other}\n\nDo item A and item B answer the same question (the same subject and the same need, even if worded differently)?` },
    disagree: { type: 'predicate', instructions: `Item B:\n${other}\n\nDo item A's answer and item B's answer disagree (one says something the other contradicts)?` },
    adds: { type: 'predicate', instructions: `Item B:\n${other}\n\nDoes item A add to item B: is it newer, or does it give more detail on the same question?` },
  };
}

/** The decision input: one staged item as item A. */
function stagedInput(record: Pick<ContextRecord, 'name' | 'decl'>): string {
  return [
    'You compare items of knowledge an AI assistant keeps. Each item is the answer to one question. Item A is new: an agent found it while researching a plan. Each question names an item B the assistant already keeps.',
    '',
    'Item A:',
    itemForDecision(record),
  ].join('\n');
}

/** Checks staged items against what context holds. */
export class StagedUniqueness {
  readonly #deps: UniquenessDeps;

  constructor(deps: UniquenessDeps) {
    this.#deps = deps;
  }

  /**
   * The candidates of one staged item: by meaning over its question, then by words over its text, at most `nearest`,
   * only what the person may see and the check compares with (`STAGED_MATCH_STATUSES`), never the item itself or another
   * item of its plan.
   */
  async candidates(record: ContextRecord, who: Asking, nearest: number): Promise<ContextRecord[]> {
    const { store } = this.#deps;
    const plan = planOf(record);
    const out: ContextRecord[] = [];
    const seen = new Set<QualifiedName>([record.name]);
    const keep = async (key: string): Promise<boolean> => {
      const name = QualifiedName.safeParse(key);
      if (!name.success || seen.has(name.data) || out.length >= nearest) return false;
      seen.add(name.data);
      const other = await store.table('context').get(name.data);
      if (other === undefined || switchedOff(other) || !STAGED_MATCH_STATUSES.includes(other.status)) return false;
      if (plan !== undefined && planOf(other) === plan) return false;
      if (!(await this.#deps.sees(other, who))) return false;
      out.push(other);
      return true;
    };
    const question = record.decl.question ?? record.decl.description;
    await this.#deps.search().search({ text: question, kinds: ['context'], limit: nearest, match: 'semantic', keep: (hit) => keep(hit.key) });
    if (out.length < nearest) {
      const words = (record.decl.content ?? '').slice(0, WORDS_CHARS).trim();
      if (words !== '') await this.#deps.search().search({ text: words, kinds: ['context'], limit: nearest - out.length, match: 'text', keep: (hit) => keep(hit.key) });
    }
    return out;
  }

  /** Check staged items (one batch of ratings for all of them): each item's check, by name. */
  async check(items: readonly ContextRecord[], who: Asking, options: UniquenessOptions): Promise<Map<QualifiedName, StagedCheck>> {
    const found = await Promise.all(items.map(async (record) => ({ record, candidates: await this.candidates(record, who, options.nearest) })));
    const rated = options.check.by === 'decide' ? await this.#decide(found, options) : await this.#llm(found, options.check, options);
    const at = this.#deps.clock();
    const out = new Map<QualifiedName, StagedCheck>();
    for (const { record, candidates } of found) {
      const one = rated.results.get(record.name) ?? { class: 'new' as const, matches: [] };
      const byName = new Map(candidates.map((candidate) => [candidate.name, candidate]));
      // another plan's staged item says so, whatever else was said about it
      const matches = one.matches.map((match): StagedMatch => {
        const other = byName.get(match.name);
        const theirs = other?.status === 'staged' ? planOf(other) : undefined;
        return theirs === undefined ? match : { ...match, reason: `staged in plan ${theirs}${match.reason === undefined ? '' : `; ${match.reason}`}` };
      });
      out.set(record.name, { class: one.class, matches, by: options.check.by, model: rated.model, at, contentHash: metadataHash(record) });
    }
    return out;
  }

  /** The decision model's ratings: three questions per pair, all in one decision the decider splits into calls. */
  async #decide(found: ReadonlyArray<{ readonly record: ContextRecord; readonly candidates: readonly ContextRecord[] }>, options: UniquenessOptions): Promise<Rated> {
    const model = await this.#deps.decider().model();
    if ('problem' in model) throw new UniquenessUnavailable(`The uniqueness check needs a decision model: ${model.problem}`);
    const results = new Map<QualifiedName, { class: StagedCheck['class']; matches: StagedMatch[] }>();
    // each staged item is its own decision (item A differs), asked one after another
    for (const { record, candidates } of found) {
      if (candidates.length === 0) { results.set(record.name, { class: 'new', matches: [] }); continue; }
      const questions: Record<string, DecisionQuestion> = {};
      candidates.forEach((candidate, c) => {
        const pair = pairQuestions(candidate);
        questions[`c${c}_same`] = pair.same;
        questions[`c${c}_disagree`] = pair.disagree;
        questions[`c${c}_adds`] = pair.adds;
      });
      const decided = await this.#deps.decider().ask({
        input: stagedInput(record), questions, model: { ...model, maxQuestions: crawlBatchSize(model.maxQuestions) },
        site: { purpose: UNIQUENESS_PURPOSE, ...(options.run === undefined ? {} : { run: options.run }) }, signal: options.signal,
      });
      options.onCost?.(decided.cost);
      const pairs: StagedPair[] = candidates.map((candidate, c) => ({
        name: candidate.name, same: yesProbability(decided.answers[`c${c}_same`]), disagree: yesProbability(decided.answers[`c${c}_disagree`]), adds: yesProbability(decided.answers[`c${c}_adds`]),
      }));
      results.set(record.name, classifyStaged(pairs, model.threshold));
    }
    return { model: model.model, results };
  }

  /** An LLM's ratings: one structured call per `LLM_BATCH` staged items with their candidates. */
  async #llm(found: ReadonlyArray<{ readonly record: ContextRecord; readonly candidates: readonly ContextRecord[] }>, check: Extract<PlanCheckBy, { by: 'llm' }>, options: UniquenessOptions): Promise<Rated> {
    const model = await this.#deps.llmModel(check);
    if (model === undefined) throw new UniquenessUnavailable('The uniqueness check is set to use an LLM, but no model is set for it (the Context plans role).');
    const results = new Map<QualifiedName, { class: StagedCheck['class']; matches: StagedMatch[] }>();
    const asked = found.filter((one) => one.candidates.length > 0);
    for (const one of found) if (one.candidates.length === 0) results.set(one.record.name, { class: 'new', matches: [] });
    for (let start = 0; start < asked.length; start += LLM_BATCH) {
      const batch = asked.slice(start, start + LLM_BATCH);
      const prompt = batch.map(({ record, candidates }, s) => [
        `New item ${s + 1}:`, itemForDecision(record), '', `Its candidates:`,
        ...candidates.map((candidate, c) => `Existing item ${c + 1}:\n${itemForDecision(candidate)}`),
      ].join('\n')).join('\n\n---\n\n');
      const answer = await this.#deps.llm().chat(
        { request: { messages: [{ role: 'system', content: LLM_INSTRUCTIONS }, { role: 'user', content: prompt }], responseFormat: LlmRatings.responseFormat }, model: { model: model.model }, provider: model.provider },
        { purpose: UNIQUENESS_PURPOSE, ...(options.run === undefined ? {} : { run: options.run }) }, options.signal,
      );
      options.onCost?.(answer.cost);
      const read = LlmRatings.read(answer.value)?.items ?? [];
      batch.forEach(({ record, candidates }, s) => {
        const said = read.find((item) => item.staged === s + 1);
        const matches: StagedMatch[] = [];
        for (const match of said?.matches ?? []) {
          // a number that wasn't among this item's candidates is dropped
          const candidate = Number.isInteger(match.candidate) ? candidates[match.candidate - 1] : undefined;
          if (candidate === undefined || matches.some((one) => one.name === candidate.name)) continue;
          matches.push({ name: candidate.name, class: match.class, ...(match.reason.trim() === '' ? {} : { reason: match.reason.trim().slice(0, 1000) }) });
        }
        results.set(record.name, { class: classOfMatches(matches), matches });
      });
    }
    return { model: model.model, results };
  }
}

/** The ratings of a batch: by which model, and each item's class and matches. */
interface Rated {
  readonly model: string;
  readonly results: Map<QualifiedName, { class: StagedCheck['class']; matches: StagedMatch[] }>;
}
