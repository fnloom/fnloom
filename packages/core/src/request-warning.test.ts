/** The request cost warning's words: the warning with and without its figure, the threshold, and the estimate's details. */
import { describe, expect, it } from 'vitest';
import { overThreshold, parseThreshold, RequestWarning, requestCacheText, requestEstimateLines, requestWarningText, type RequestCostEstimate } from './request-warning.ts';

const NOW = 10_000_000;

function estimate(patch: Partial<RequestCostEstimate> = {}): RequestCostEstimate {
  return { cost: 0.0812, model: 'claude-opus-5-5', input: 42_100, cached: 38_000, output: 900, cache: 'warm', lastAt: NOW - 3 * 60_000, cacheMinutes: 5, ...patch };
}

describe('the request cost warning', () => {
  it('says the threshold as money is written everywhere, or no figure for someone shown none', () => {
    expect(requestWarningText(0.5)).toBe('This request may be above the $0.50 threshold');
    expect(requestWarningText(0.0123)).toBe('This request may be above the $0.0123 threshold');
    expect(requestWarningText(undefined)).toBe('This request may be above the cost threshold');
  });

  it('warns only over the threshold, not at it', () => {
    expect(overThreshold(0.51, 0.5)).toBe(true);
    expect(overThreshold(0.5, 0.5)).toBe(false);
    expect(overThreshold(0.01, 0.5)).toBe(false);
  });

  it('keeps the threshold positive, and none means off', () => {
    expect(RequestWarning.safeParse({ threshold: 0.25 }).success).toBe(true);
    expect(RequestWarning.safeParse({}).success).toBe(true);
    expect(RequestWarning.safeParse({ threshold: 0 }).success).toBe(false);
    expect(RequestWarning.safeParse({ threshold: -1 }).success).toBe(false);
  });

  it('details the estimate: the model, the tokens, and why the cache counted or not', () => {
    expect(requestEstimateLines(estimate(), NOW)).toEqual([
      'About $0.0812 for one model request; fn calls in the turn make more',
      'Model: claude-opus-5-5',
      'Input: 42,100 tokens, 38,000 of them cached',
      'Output: about 900 tokens',
      'Cached: the last request was 3 min ago, within the 5 min the prompt cache lasts',
    ]);
    // a model name the person may not see is left out
    expect(requestEstimateLines(estimate({ model: '', cached: 0, cache: 'cold', lastAt: NOW - 12 * 60_000 }), NOW)).toEqual([
      'About $0.0812 for one model request; fn calls in the turn make more',
      'Input: 42,100 tokens',
      'Output: about 900 tokens',
      'Not cached: the last request was 12 min ago, past the 5 min the prompt cache lasts',
    ]);
  });

  it('says every reason the cache did not count', () => {
    const why = (patch: Partial<RequestCostEstimate>): string => requestCacheText(estimate(patch), NOW);
    expect(why({ cache: 'no-last-call', lastAt: undefined })).toBe('Not cached: this chat has sent no request to read a cache from');
    expect(why({ cache: 'other-model' })).toBe('Not cached: the last request went to another model');
    expect(why({ cache: 'cache-off', cacheMinutes: 0 })).toBe('Not cached: the prompt cache is set to last 0 minutes');
    expect(why({ cache: 'no-cached-price' })).toBe('Not cached: claude-opus-5-5 has no cached-input price');
    expect(why({ cache: 'warm', lastAt: NOW - 10_000 })).toBe('Cached: the last request was less than a minute ago, within the 5 min the prompt cache lasts');
    expect(why({ cache: 'cold', lastAt: NOW - 5 * 3_600_000, cacheMinutes: 60 })).toBe('Not cached: the last request was 5 h ago, past the 60 min the prompt cache lasts');
  });
});

describe('the threshold as an admin types it', () => {
  it('takes dollars with or without the sign, blank as off, and refuses nothing or too much', () => {
    expect(parseThreshold('0.50')).toEqual({ ok: true, value: 0.5 });
    expect(parseThreshold(' $2 ')).toEqual({ ok: true, value: 2 });
    expect(parseThreshold('1,200')).toEqual({ ok: true, value: 1_200 });
    expect(parseThreshold('')).toEqual({ ok: true, value: undefined });
    expect(parseThreshold('0')).toMatchObject({ ok: false });
    expect(parseThreshold('-1')).toMatchObject({ ok: false });
    expect(parseThreshold('lots')).toMatchObject({ ok: false });
    expect(parseThreshold('20000')).toMatchObject({ ok: false, problem: 'Enter an amount up to $10,000.' });
  });
});
