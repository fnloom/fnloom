/**
 * Estimate suggestions that learn from how long and how much finished tasks really took (evidence-based scheduling):
 * each done task with an actual adds a row to the history (`server/store.ts`), and a new task's suggestion comes from
 * the rows most like it: the same task type, the same assignee, and similar wording (by meaning when both have
 * embeddings, else by shared words). Pure, so the weighting is tested without a store.
 *
 * With an estimate already given, the suggestion scales it by how far similar tasks' actuals were from their own
 * estimates (the weighted median ratio); without one, it is the weighted median of similar tasks' actuals. The range
 * is the weighted 25th to 75th percentile, and every suggestion says how many tasks it rests on.
 */

/** A measure: `time` (ms), `cost` (USD) or a task type's own measure by its key. */
export type Measure = string;

/** One finished task as the history keeps it. */
export interface HistoryRow {
  readonly task: string;
  readonly type?: string | undefined;
  readonly assignee?: string | undefined;
  /** Its name and details, as words are compared. */
  readonly text: string;
  readonly embedding?: readonly number[] | undefined;
  /** What was estimated, by measure. */
  readonly estimate: Readonly<Record<Measure, number>>;
  /** What it really took, by measure. */
  readonly actual: Readonly<Record<Measure, number>>;
}

/** The task a suggestion is for. */
export interface Draft {
  readonly type?: string | undefined;
  readonly assignee?: string | undefined;
  readonly text: string;
  readonly embedding?: readonly number[] | undefined;
  /** An estimate already given for the measure, which the suggestion corrects. */
  readonly estimate?: number | undefined;
}

/** How much each likeness counts; a row must reach `MIN_SCORE` to count at all. */
export const WEIGHTS = { type: 0.35, assignee: 0.25, words: 0.4 } as const;
export const MIN_SCORE = 0.3;
/** How many of the most similar rows a suggestion uses. */
export const TOP = 25;

/** A suggestion for one measure. */
export interface Suggestion {
  readonly measure: Measure;
  /** The suggested value, absent when nothing similar has an actual. */
  readonly value?: number;
  readonly low?: number;
  readonly high?: number;
  /** `ratio`: the given estimate corrected by similar tasks' actual/estimate; `actuals`: similar tasks' actuals; `none`. */
  readonly how: 'ratio' | 'actuals' | 'none';
  /** The median actual/estimate of similar tasks (with `ratio`). */
  readonly ratio?: number;
  /** How many finished tasks it rests on. */
  readonly basedOn: number;
  /** The most similar ones, with how similar (0 to 1). */
  readonly similar: ReadonlyArray<{ readonly task: string; readonly score: number }>;
}

/** Words that say nothing about the work. */
const STOP = new Set('a an and the of to for in on at by with from into is are be or it this that these those as our my your their its we i'.split(' '));

/** The words of a text, lower case, without stop words, with a plain plural or -ing/-ed ending cut. */
export function wordsOf(text: string): Set<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(words.filter((word) => word.length > 1 && !STOP.has(word)).map(stem));
}

function stem(word: string): string {
  if (word.length > 5 && word.endsWith('ing')) { return word.slice(0, -3); }
  if (word.length > 4 && word.endsWith('ed')) { return word.slice(0, -2); }
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) { return word.slice(0, -1); }
  return word;
}

/** How many words two texts share, over the words either has (Jaccard), 0 to 1. */
export function wordLikeness(a: string, b: string): number {
  const x = wordsOf(a);
  const y = wordsOf(b);
  if (x.size === 0 || y.size === 0) { return 0; }
  let shared = 0;
  for (const word of x) { if (y.has(word)) { shared += 1; } }
  return shared / (x.size + y.size - shared);
}

/** Cosine similarity of two vectors of one size, as 0 to 1 (negative counts as 0). */
export function cosine(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) { return 0; }
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : Math.max(0, dot / Math.sqrt(na * nb));
}

/** How alike a finished task is to the draft, 0 to 1: the same type, the same assignee, and wording. */
export function likeness(draft: Draft, row: HistoryRow): number {
  const type = draft.type !== undefined && draft.type === row.type ? 1 : 0;
  const assignee = draft.assignee !== undefined && draft.assignee === row.assignee ? 1 : 0;
  const words = draft.embedding !== undefined && row.embedding !== undefined && draft.embedding.length === row.embedding.length
    ? cosine(draft.embedding, row.embedding)
    : wordLikeness(draft.text, row.text);
  return WEIGHTS.type * type + WEIGHTS.assignee * assignee + WEIGHTS.words * words;
}

/** The weighted quantile `q` (0 to 1) of values with weights. */
export function weightedQuantile(items: ReadonlyArray<{ readonly value: number; readonly weight: number }>, q: number): number | undefined {
  const sorted = items.filter((item) => item.weight > 0 && Number.isFinite(item.value)).sort((a, b) => a.value - b.value);
  const total = sorted.reduce((sum, item) => sum + item.weight, 0);
  if (sorted.length === 0 || total === 0) { return undefined; }
  let seen = 0;
  for (const item of sorted) {
    seen += item.weight;
    if (seen / total >= q - 1e-9) { return item.value; }
  }
  return sorted[sorted.length - 1]?.value;
}

/** A suggested value for one measure, from the history rows given (the store narrows them first). */
export function suggest(draft: Draft, rows: readonly HistoryRow[], measure: Measure): Suggestion {
  const scored = rows
    .filter((row) => row.actual[measure] !== undefined)
    .map((row) => ({ row, score: likeness(draft, row) }))
    .filter((item) => item.score >= MIN_SCORE)
    .sort((a, b) => b.score - a.score)
    .slice(0, TOP);
  const similar = scored.slice(0, 5).map((item) => ({ task: item.row.task, score: round(item.score) }));
  if (draft.estimate !== undefined && draft.estimate > 0) {
    const ratios = scored.flatMap((item) => {
      const estimated = item.row.estimate[measure];
      const actual = item.row.actual[measure];
      return estimated !== undefined && estimated > 0 && actual !== undefined ? [{ value: actual / estimated, weight: item.score }] : [];
    });
    const ratio = weightedQuantile(ratios, 0.5);
    if (ratio !== undefined) {
      const low = weightedQuantile(ratios, 0.25) ?? ratio;
      const high = weightedQuantile(ratios, 0.75) ?? ratio;
      return { measure, value: draft.estimate * ratio, low: draft.estimate * low, high: draft.estimate * high, how: 'ratio', ratio: round(ratio), basedOn: ratios.length, similar };
    }
  }
  const actuals = scored.flatMap((item) => {
    const actual = item.row.actual[measure];
    return actual === undefined ? [] : [{ value: actual, weight: item.score }];
  });
  const value = weightedQuantile(actuals, 0.5);
  if (value === undefined) { return { measure, how: 'none', basedOn: 0, similar }; }
  return { measure, value, low: weightedQuantile(actuals, 0.25) ?? value, high: weightedQuantile(actuals, 0.75) ?? value, how: 'actuals', basedOn: actuals.length, similar };
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
