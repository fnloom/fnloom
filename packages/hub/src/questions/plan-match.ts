/**
 * The plan's own matching (for `hub/ctx_plan`, which another lane builds on this): for each
 * question a plan raises, the existing context item that already is that question, if any, so a question appears once
 * however many branches raise it. It is the one search that sees `pending_plan` items (open plan questions) besides
 * those in use and those ruled out; normal search never does. Each question's nearest items (by meaning, no threshold)
 * are put to the decision model as "the same question?", all of them in one decision split into calls the model takes;
 * the most likely yes at or above the decide role's threshold is the match.
 */
import { QualifiedName, switchedOff, yesProbability, type ContextRecord, type ContextStatus, type DecisionQuestion } from '@fnloom/core';
import type { Search } from '../index/index.ts';
import type { Decider, DecisionModel, ModelSite } from '../models/index.ts';
import type { HubStore } from '../store/index.ts';
import { itemForDecision } from './duplicates.ts';

/** The statuses the plan's matching looks at: questions in use, open plan questions, and those ruled out. */
export const PLAN_MATCH_STATUSES: readonly ContextStatus[] = ['active', 'pending_removal', 'pending_plan', 'not_applicable'];

/** What the matching needs. */
export interface PlanMatchDeps {
  readonly store: HubStore;
  readonly search: Pick<Search, 'search'>;
  readonly decider: Pick<Decider, 'ask'>;
}

/** One question's match: the item, and how sure the decision model was; undefined when none is the same question. */
export interface PlanMatch {
  readonly question: string;
  readonly match?: { readonly record: ContextRecord; readonly probability: number };
}

/**
 * The items nearest a question that the plan's matching considers (`PLAN_MATCH_STATUSES`, open plan questions
 * included), at most `limit`, best first.
 */
export async function planCandidates(deps: Pick<PlanMatchDeps, 'store' | 'search'>, question: string, limit: number): Promise<ContextRecord[]> {
  const out: ContextRecord[] = [];
  await deps.search.search({
    text: question, kinds: ['context'], limit, match: 'semantic',
    keep: async (hit) => {
      const name = QualifiedName.safeParse(hit.key);
      const record = name.success ? await deps.store.table('context').get(name.data) : undefined;
      if (record === undefined || switchedOff(record) || !PLAN_MATCH_STATUSES.includes(record.status)) return false;
      out.push(record);
      return true;
    },
  });
  return out;
}

/** Match each question to an existing item asking the same, or none. */
export async function matchPlanQuestions(
  deps: PlanMatchDeps, questions: readonly string[], options: { readonly model: DecisionModel; readonly site: ModelSite; readonly signal: AbortSignal; readonly nearest?: number; readonly onCost?: (cost: number) => void },
): Promise<PlanMatch[]> {
  const nearest = options.nearest ?? 10;
  const candidates = await Promise.all(questions.map((question) => planCandidates(deps, question, nearest)));
  const asked: Record<string, DecisionQuestion> = {};
  questions.forEach((question, q) => {
    candidates[q]?.forEach((record, c) => {
      asked[`q${q}_c${c}`] = {
        type: 'predicate',
        instructions: `New question: ${question}\n\nExisting item:\n${itemForDecision(record)}\n\nDoes the existing item ask the same question as the new question (the same subject and the same need, even if worded differently)?`,
      };
    });
  });
  if (Object.keys(asked).length === 0) return questions.map((question) => ({ question }));
  const decided = await deps.decider.ask({
    input: 'You match the questions a plan raises with items of knowledge an AI assistant already keeps, each the answer to one question (or an open question waiting for an answer).',
    questions: asked, model: options.model, site: options.site, signal: options.signal,
  });
  options.onCost?.(decided.cost);
  return questions.map((question, q) => {
    let best: PlanMatch['match'];
    (candidates[q] ?? []).forEach((record, c) => {
      const probability = yesProbability(decided.answers[`q${q}_c${c}`]);
      if (probability >= options.model.threshold && (best === undefined || probability > best.probability)) best = { record, probability };
    });
    return best === undefined ? { question } : { question, match: best };
  });
}
