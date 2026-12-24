/**
 * What an eval's or a rewrite's card shows (`EvalCard.vue`), read from the run's result: one shape for the three evals
 * and the two rewrites, with each item's answers and calls in words. What has no answer, was left or was not written is
 * always its own part, never folded into the answers.
 */
import { RunId } from '@fnloom/core';
import { z } from 'zod';

const Calls = z.array(z.object({ fn: z.string(), count: z.number(), failed: z.number() })).optional();
const Answer = z.union([z.string(), z.number()]);
const Lines = z.array(z.string()).default([]);

/** The parts of a result the card shows; what a fn doesn't answer is empty. */
export const EvalView = z.object({
  says: z.string(),
  complete: z.boolean(),
  results: z.array(z.object({ at: z.string(), value: Answer.optional(), values: z.record(z.string(), Answer).optional(), sure: z.number().optional(), calls: Calls })).default([]),
  counts: z.record(z.string(), z.number()).default({}),
  summary: z.string().optional(),
  changed: Lines,
  failed: z.array(z.object({ at: z.string(), why: z.string(), calls: Calls })).default([]),
  moved: Lines,
  saved: z.object({ moved: z.array(z.string()) }).optional(),
  cost: z.number().default(0),
  models: Lines,
  notes: Lines,
  more: z.string().optional(),
  waiting: z.object({ run: RunId }).optional(),
  rest: z.object({}).optional(),
  left: z.number().default(0),
});
export type EvalViewValue = z.infer<typeof EvalView>;

/** The mark beside the title when not everything is done: it waits, it was only a sample, or something is missing. */
export function markOf(view: EvalViewValue): { readonly words: string; readonly tone: 'neutral' | 'warn' } | undefined {
  if (view.complete) { return undefined; }
  if (view.waiting !== undefined) { return { words: 'Waiting for your OK', tone: 'neutral' }; }
  const sample = view.rest !== undefined && view.failed.length === 0 && view.left === 0 && view.moved.length === 0 && (view.saved?.moved ?? []).length === 0;
  return sample ? { words: 'A sample', tone: 'neutral' } : { words: 'Not complete', tone: 'warn' };
}

/** The answers a card lists before "Show all". */
export const FIRST = 8;

/** The columns of the answers' table: each named answer, or the one there is. */
export function answerColumns(view: EvalViewValue): string[] {
  const names = new Set(view.results.flatMap((one) => Object.keys(one.values ?? {})));
  return names.size > 0 ? [...names] : ['Answer'];
}

/** One item's answer in a column. */
export function answerIn(item: EvalViewValue['results'][number], column: string): string {
  return String((item.values === undefined ? item.value : item.values[column]) ?? '');
}

/** The calls made for an item, in words: "notes/add 2 times (1 failed)". */
export function callWords(calls: EvalViewValue['failed'][number]['calls']): string {
  return (calls ?? []).map(({ fn, count, failed }) => {
    const times = count === 1 ? '' : ` ${String(count)} times`;
    const bad = failed === 0 ? '' : count === 1 ? ' (failed)' : ` (${String(failed)} failed)`;
    return `${fn}${times}${bad}`;
  }).join(', ');
}

/** Which models did it and what it cost, in words; empty when no model was asked. */
export function costWords({ cost, models }: Pick<EvalViewValue, 'cost' | 'models'>): string {
  const by = models.length === 0 ? '' : `Done by ${models.join(' and ')}`;
  const price = cost === 0 ? '' : cost < 0.01 ? 'less than $0.01' : `$${cost.toFixed(2)}`;
  return [by, price].filter((part) => part !== '').join(', ');
}
