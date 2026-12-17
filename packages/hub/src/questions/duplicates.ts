/**
 * The duplicate and contradiction check, run on context as it comes in and after its
 * metadata is filled, while a decision model is set. The item's question (its text, when it has none) is searched
 * for the 10 nearest items by `embedding`, with no similarity threshold;
 * then the decision model is asked, for each, whether the two answer the same question and whether their answers
 * disagree. All of an item's questions go in one decision, which the hub's decider splits into calls the model takes,
 * as `hub/ctx_crawl` does (`models/decide.ts`). Answered yes at or above the decide role's threshold:
 * - **same question**: the older of the two (`lastModifiedOf`) is marked a possible duplicate of the newer one
 *   (`duplicate`), unless a person said the pair aren't duplicates (`notDuplicates`);
 * - **disagree**: both are flagged (`contradiction`), each pointing at the other.
 * Either way the item is marked checked for its current text (`checked`), so it is checked again only when it changes.
 *
 * With context owners (`pairs`), the check knows whose items it compares: two people's
 * personal items are never compared; a person's own item against a shared one they can see flags only their own item
 * ("your memory differs from Shared › X"), never the shared one; and a person's newer memory that contradicts their
 * own older one is proposed to replace it (`supersede`), rather than flagging both.
 * Search hits without a vector (no embedder) are compared all the same, found by words.
 */
import {
  crawlBatchSize, lastModifiedOf, switchedOff, liveStatus, QualifiedName, yesProbability, type ContextFlag, type ContextRecord, type DecisionQuestion,
  itemAttribution,
} from '@fnloom/core';
import type { Search } from '../index/index.ts';
import type { Decider, DecisionModel } from '../models/index.ts';
import type { HubStore } from '../store/index.ts';
import { metadataHash } from './metadata.ts';

/** The purpose the check's decision calls are recorded with. */
export const DUPLICATES_PURPOSE = 'context-duplicates';

/** How many nearest items the check compares with. */
export const DUPLICATE_NEAREST = 10;

/** The most characters of each item a question shows the decision model. */
const ITEM_CHARS = 1_200;

/** What the check needs. */
export interface DuplicateCheckDeps {
  readonly store: HubStore;
  readonly search: () => Pick<Search, 'search'>;
  readonly decider: () => Pick<Decider, 'model' | 'ask'>;
  readonly clock: () => number;
  /** How many nearest items are compared (default `DUPLICATE_NEAREST`). */
  readonly nearest?: number;
  readonly onContext?: (name: QualifiedName) => void;
  /** Whether and how two items may be compared (`context-owners`); absent: every pair, flagged on both. */
  readonly pairs?: (a: ContextRecord, b: ContextRecord) => Promise<PairRule>;
  /** A person's newer item contradicts their own older one: propose that it replaces it. */
  readonly supersede?: (older: ContextRecord, newer: ContextRecord, evidence: { readonly similarity?: number; readonly disagree: number; readonly model: string }) => Promise<void>;
}

/**
 * How a pair may be compared: `none` (never: two people's personal items), `both` (flags on both, as before),
 * `only-a` / `only-b` (a person's own item against a shared one: only theirs is flagged), `same-person` (one
 * person's own items: a contradiction proposes the newer replaces the older).
 */
export type PairRule = 'none' | 'both' | 'only-a' | 'only-b' | 'same-person';

/** What one check found: the items it compared with, the duplicates and the contradictions it flagged. */
export interface CheckOutcome {
  readonly compared: readonly QualifiedName[];
  readonly duplicates: ReadonlyArray<{ readonly older: QualifiedName; readonly newer: QualifiedName }>;
  readonly contradictions: readonly QualifiedName[];
}

/** An item as a question shows it: its question (or description), and the start of its text. */
export function itemForDecision(record: Pick<ContextRecord, 'name' | 'decl'>): string {
  const { decl } = record;
  const content = (decl.content ?? '').trim();
  return [
    `Question it answers: ${decl.question ?? decl.description}`,
    `Answer: ${content.length > ITEM_CHARS ? `${content.slice(0, ITEM_CHARS)}…` : content || '(none yet)'}`,
  ].join('\n');
}

/** The decision input: the item being checked, as item A. */
export function checkInput(record: Pick<ContextRecord, 'name' | 'decl'>): string {
  return [
    'You compare items of knowledge an AI assistant keeps. Each item is the answer to one question. Item A is new or just changed; each question names another item B.',
    '',
    'Item A:',
    itemForDecision(record),
  ].join('\n');
}

/** The two questions about one neighbour: whether it asks the same question, and whether the answers disagree. */
export function pairQuestions(other: Pick<ContextRecord, 'name' | 'decl'>): { same: DecisionQuestion; disagree: DecisionQuestion } {
  const b = `Item B:\n${itemForDecision(other)}`;
  return {
    same: { type: 'predicate', instructions: `${b}\n\nDo item A and item B answer the same question, so that one of them would be enough (the same subject and the same need, even if worded differently)?` },
    disagree: { type: 'predicate', instructions: `${b}\n\nDo item A and item B give answers about the same thing that cannot both be true (they disagree or contradict each other)?` },
  };
}

/** Whether a person said these two aren't duplicates. */
function notDuplicates(a: ContextRecord, b: ContextRecord): boolean {
  return (a.notDuplicates ?? []).includes(b.name) || (b.notDuplicates ?? []).includes(a.name);
}

/** Two items that come from one another (split from the same original, or one split from the other) are never compared. */
function related(a: ContextRecord, b: ContextRecord): boolean {
  return a.split?.from === b.name || b.split?.from === a.name || (a.split?.from !== undefined && a.split.from === b.split?.from);
}

/** Runs the check. */
export class DuplicateChecker {
  readonly #deps: DuplicateCheckDeps;

  constructor(deps: DuplicateCheckDeps) {
    this.#deps = deps;
  }

  /** The decision model now, or undefined while none can be used. */
  async model(): Promise<DecisionModel | undefined> {
    const model = await this.#deps.decider().model();
    return 'problem' in model ? undefined : model;
  }

  /** The nearest items to one item (by its question's meaning, else its words), at most `nearest`, never itself or a relative. */
  async neighbours(record: ContextRecord): Promise<Array<{ readonly record: ContextRecord; readonly similarity?: number }>> {
    const { store } = this.#deps;
    const most = this.#deps.nearest ?? DUPLICATE_NEAREST;
    const text = record.decl.question ?? `${record.decl.description}\n${record.decl.content ?? ''}`.slice(0, 2_000);
    const found: Array<{ record: ContextRecord; similarity?: number }> = [];
    await this.#deps.search().search({
      text, kinds: ['context'], limit: most, match: 'semantic', lane: 'background',
      keep: async (hit) => {
        const name = QualifiedName.safeParse(hit.key);
        if (!name.success || name.data === record.name) return false;
        const other = await store.table('context').get(name.data);
        // compared with what is in use or waiting to be: never hidden items, open plan questions, or ruled-out ones
        if (other === undefined || switchedOff(other) || !(liveStatus(other.status) || other.status === 'pending_approval') || related(record, other)) return false;
        found.push({ record: other, ...(hit.similarity === undefined ? {} : { similarity: Math.max(0, Math.min(1, hit.similarity)) }) });
        return true;
      },
    });
    return found.slice(0, most);
  }

  /** The neighbours that may be compared with an item, each with how (`PairRule`); every one, flagged on both, without owners. */
  async #comparable(record: ContextRecord, near: ReadonlyArray<{ readonly record: ContextRecord; readonly similarity?: number }>): Promise<Array<{ readonly record: ContextRecord; readonly similarity?: number; readonly rule: PairRule }>> {
    const out: Array<{ readonly record: ContextRecord; readonly similarity?: number; readonly rule: PairRule }> = [];
    for (const one of near) {
      const rule = this.#deps.pairs === undefined ? 'both' : await this.#deps.pairs(record, one.record);
      if (rule !== 'none') out.push({ ...one, rule });
    }
    return out;
  }

  /** Check one item now (read fresh from the store), flag what the decision model finds, and mark it checked. */
  async check(name: QualifiedName, signal: AbortSignal): Promise<CheckOutcome | undefined> {
    const { store, clock } = this.#deps;
    const model = await this.model();
    const record = await store.table('context').get(name);
    // only what is in use or waiting to be is compared (a split original, hidden, is checked through its split items)
    if (model === undefined || record === undefined || !(liveStatus(record.status) || record.status === 'pending_approval')) return undefined;
    const near = await this.#comparable(record, await this.neighbours(record));
    const questions: Record<string, DecisionQuestion> = {};
    near.forEach((one, index) => {
      const pair = pairQuestions(one.record);
      questions[`same_${index}`] = pair.same;
      questions[`disagree_${index}`] = pair.disagree;
    });
    const at = clock();
    const outcome: { compared: QualifiedName[]; duplicates: Array<{ older: QualifiedName; newer: QualifiedName }>; contradictions: QualifiedName[] } = {
      compared: near.map((one) => one.record.name), duplicates: [], contradictions: [],
    };
    if (near.length > 0) {
      const decided = await this.#deps.decider().ask({
        input: checkInput(record), questions, model: { ...model, maxQuestions: crawlBatchSize(model.maxQuestions) }, site: { purpose: DUPLICATES_PURPOSE, attribution: itemAttribution(record, 'dupe-check') }, signal,
      });
      for (const [index, one] of near.entries()) {
        const same = yesProbability(decided.answers[`same_${index}`]);
        const disagree = yesProbability(decided.answers[`disagree_${index}`]);
        const similarity = one.similarity === undefined ? {} : { similarity: one.similarity };
        const rule = one.rule;
        if (same >= model.threshold) {
          const mine = await store.table('context').get(record.name);
          const theirs = await store.table('context').get(one.record.name);
          if (mine !== undefined && theirs !== undefined && !notDuplicates(mine, theirs)) {
            // against a shared item only the person's own is flagged
            const [older, newer] = rule === 'only-a' ? [mine, theirs] : rule === 'only-b' ? [theirs, mine] : olderFirst(mine, theirs);
            const flag: ContextFlag = { of: newer.name, ...similarity, reason: `The decision model judged that both answer the same question (${Math.round(same * 100)}% sure).`, at };
            await store.table('context').put({ ...older, duplicate: flag });
            this.#deps.onContext?.(older.name);
            outcome.duplicates.push({ older: older.name, newer: newer.name });
          }
        }
        if (disagree >= model.threshold && rule === 'same-person' && this.#deps.supersede !== undefined) {
          const mine = await store.table('context').get(record.name);
          const theirs = await store.table('context').get(one.record.name);
          if (mine !== undefined && theirs !== undefined) {
            const [older, newer] = olderFirst(mine, theirs);
            await this.#deps.supersede(older, newer, { ...similarity, disagree, model: model.model });
            outcome.contradictions.push(one.record.name);
          }
        } else if (disagree >= model.threshold) {
          const reason = `The decision model judged that their answers disagree (${Math.round(disagree * 100)}% sure).`;
          const pairs = [[record.name, one.record.name], [one.record.name, record.name]] as const;
          for (const [from, to] of rule === 'only-a' ? [pairs[0]] : rule === 'only-b' ? [pairs[1]] : pairs) {
            const row = await store.table('context').get(from);
            if (row !== undefined) { await store.table('context').put({ ...row, contradiction: { of: to, ...similarity, reason, at } }); this.#deps.onContext?.(from); }
          }
          outcome.contradictions.push(one.record.name);
        }
      }
    }
    const latest = await store.table('context').get(record.name);
    if (latest !== undefined) await store.table('context').put({ ...latest, checked: { contentHash: metadataHash(latest), at } });
    return outcome;
  }
}

/** Two items, the older first (by when they last changed; by name when that is the same). */
export function olderFirst(a: ContextRecord, b: ContextRecord): [ContextRecord, ContextRecord] {
  const ta = lastModifiedOf(a);
  const tb = lastModifiedOf(b);
  return ta < tb || (ta === tb && a.name < b.name) ? [a, b] : [b, a];
}
