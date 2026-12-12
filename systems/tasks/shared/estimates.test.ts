/**
 * Estimate suggestions: words compared without stop words and plain endings, embeddings by cosine when both sides
 * have one, likeness weighted by type, assignee and wording, weighted quantiles, and suggestions from similar tasks'
 * actuals or from correcting a given estimate by their actual/estimate ratio, each saying how many tasks it rests on.
 */
import { describe, expect, it } from 'vitest';
import { cosine, likeness, MIN_SCORE, suggest, weightedQuantile, wordLikeness, wordsOf, type HistoryRow } from './estimates.ts';

const HOUR = 3_600_000;

const row = (task: string, text: string, time: number, more: Partial<HistoryRow> = {}): HistoryRow => ({ task, text, estimate: {}, actual: { time }, ...more });

describe('wording', () => {
  it('compares words, not stop words or endings', () => {
    expect([...wordsOf('Writing the tests for the parser')].sort()).toEqual(['parser', 'test', 'writ']);
    expect(wordLikeness('Fix the login bug', 'fix login bugs')).toBe(1);
    expect(wordLikeness('Fix the login bug', 'Paint the fence')).toBe(0);
    expect(wordLikeness('', 'anything')).toBe(0);
  });

  it('measures embeddings by cosine, and vectors of another size as unlike', () => {
    expect(cosine([1, 0], [1, 0])).toBe(1);
    expect(cosine([1, 0], [0, 1])).toBe(0);
    expect(cosine([1, 0], [-1, 0])).toBe(0);
    expect(cosine([1], [1, 0])).toBe(0);
  });

  it('weights the same type, the same assignee and wording, preferring meaning when both have it', () => {
    const r = row('t1', 'Review the pull request', HOUR, { type: 'review', assignee: 'agent:coder', embedding: [1, 0] });
    expect(likeness({ text: 'Review the pull request', type: 'review', assignee: 'agent:coder' }, r)).toBeCloseTo(1);
    expect(likeness({ text: 'Something else entirely', type: 'review' }, r)).toBeCloseTo(0.35);
    // meaning wins over words when both have embeddings
    expect(likeness({ text: 'Unrelated words', embedding: [1, 0] }, r)).toBeCloseTo(0.4);
  });
});

describe('weighted quantiles', () => {
  it('takes the value where the weights reach the quantile', () => {
    const items = [{ value: 1, weight: 1 }, { value: 2, weight: 1 }, { value: 10, weight: 2 }];
    expect(weightedQuantile(items, 0.5)).toBe(2);
    expect(weightedQuantile(items, 0.75)).toBe(10);
    expect(weightedQuantile(items, 0.25)).toBe(1);
    expect(weightedQuantile([], 0.5)).toBeUndefined();
  });
});

describe('suggest', () => {
  const history: HistoryRow[] = [
    row('a', 'Write release notes', 2 * HOUR, { type: 'docs', assignee: 'person:ann', estimate: { time: HOUR } }),
    row('b', 'Write release notes for 1.2', 3 * HOUR, { type: 'docs', assignee: 'person:ann', estimate: { time: 2 * HOUR } }),
    row('c', 'Write release notes for 1.3', 4 * HOUR, { type: 'docs', assignee: 'person:ann', estimate: { time: 2 * HOUR } }),
    row('z', 'Repaint the office', 40 * HOUR, { type: 'chores' }),
  ];

  it('suggests the weighted median of similar tasks\' actuals, with a range and how many it rests on', () => {
    const s = suggest({ text: 'Write release notes for 1.4', type: 'docs', assignee: 'person:ann' }, history, 'time');
    expect(s.how).toBe('actuals');
    expect(s.basedOn).toBe(3);
    expect(s.value).toBe(3 * HOUR);
    expect(s.low).toBe(2 * HOUR);
    expect(s.high).toBe(4 * HOUR);
    expect(s.similar.map((x) => x.task)).not.toContain('z');
  });

  it('corrects a given estimate by how far similar tasks ran over theirs', () => {
    const s = suggest({ text: 'Write release notes for 1.4', type: 'docs', assignee: 'person:ann', estimate: 2 * HOUR }, history, 'time');
    expect(s.how).toBe('ratio');
    // ratios 2, 1.5, 2: the median is 2
    expect(s.ratio).toBe(2);
    expect(s.value).toBe(4 * HOUR);
    expect(s.low).toBe(3 * HOUR);
  });

  it('says it has nothing to go on when no finished task is similar enough', () => {
    const s = suggest({ text: 'Plan the offsite' }, history, 'time');
    expect(s).toEqual({ measure: 'time', how: 'none', basedOn: 0, similar: [] });
    expect(MIN_SCORE).toBeGreaterThan(0);
  });

  it('works on cost and a type\'s own measures, skipping tasks that never recorded them', () => {
    const rows = [row('p1', 'Print flyers', HOUR, { type: 'print', actual: { pages: 120 } }), row('p2', 'Print flyers again', HOUR, { type: 'print', actual: { time: HOUR } })];
    expect(suggest({ text: 'Print flyers', type: 'print' }, rows, 'pages')).toMatchObject({ how: 'actuals', value: 120, basedOn: 1 });
    expect(suggest({ text: 'Print flyers', type: 'print' }, rows, 'cost').how).toBe('none');
  });
});
