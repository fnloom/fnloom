/**
 * The request cost warning while writing: nothing asked while warnings are off or for an empty draft or a command; a
 * draft over the threshold shows the warning with its details; someone shown no figures gets the words alone; × hides
 * it for this draft only.
 */
import { SessionId, type RequestEstimate } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { fakeCaller } from '../../test/fakes.ts';
import { DraftCostWarning } from './request-cost.ts';

const NOW = 5_000_000;
const OVER: RequestEstimate = {
  warn: true, threshold: 0.1,
  estimate: { cost: 0.132, model: 'claude-opus-5-5', input: 182_400, cached: 180_000, output: 1_200, cache: 'warm', lastAt: NOW - 3 * 60_000, cacheMinutes: 5 },
};

function warning(on: boolean, answer: RequestEstimate = OVER) {
  const api = {
    requestWarning: fakeCaller<'requestWarning'>(() => Promise.resolve({ on, value: on ? { threshold: 0.1 } : {} })),
    requestEstimate: fakeCaller<'requestEstimate'>(() => Promise.resolve(answer)),
  };
  return { api, store: new DraftCostWarning(api, SessionId.parse('ses_1'), () => NOW) };
}

const settled = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0); });

describe('the request cost warning while writing', () => {
  it('asks nothing while warnings are off', async () => {
    const { api, store } = warning(false);
    store.update('Plan the whole migration', 0);
    await settled();
    expect(api.requestEstimate.calls).toHaveLength(0);
    expect(store.shown.value).toBeUndefined();
  });

  it('shows a draft over the threshold with the estimate\'s details, and asks again only when the draft changes', async () => {
    const { api, store } = warning(true);
    store.update('Plan the whole migration', 1);
    await settled();
    expect(api.requestEstimate.calls[0]?.[0]).toEqual({ session: 'ses_1', text: 'Plan the whole migration', attachments: 1 });
    expect(store.shown.value?.text).toBe('This request may be above the $0.10 threshold');
    expect(store.shown.value?.details).toContain('Cached: the last request was 3 min ago, within the 5 min the prompt cache lasts');
    store.update('Plan the whole migration ', 1);
    await settled();
    expect(api.requestEstimate.calls).toHaveLength(1);
    // empty, or a command: nothing shown and nothing asked
    store.update('/compact', 0);
    expect(store.shown.value).toBeUndefined();
    store.update('', 0);
    await settled();
    expect(api.requestEstimate.calls).toHaveLength(1);
  });

  it('hides it for this draft when dismissed, and warns again for the next', async () => {
    const { store } = warning(true);
    store.update('Plan the whole migration', 0);
    await settled();
    store.dismiss();
    expect(store.shown.value).toBeUndefined();
    store.update('Plan the whole migration, and the tests', 0);
    await settled();
    expect(store.shown.value).toBeUndefined();
    // sent: the next draft may warn
    store.clear();
    store.update('Now the docs', 0);
    await settled();
    expect(store.shown.value?.text).toBe('This request may be above the $0.10 threshold');
  });

  it('gives someone shown no figures the warning alone, and nothing under the threshold', async () => {
    const hidden = warning(true, { warn: true, hidden: true }).store;
    hidden.update('Plan it', 0);
    await settled();
    expect(hidden.shown.value).toEqual({ text: 'This request may be above the cost threshold', details: [] });
    const under = warning(true, { ...OVER, warn: false }).store;
    under.update('Plan it', 0);
    await settled();
    expect(under.shown.value).toBeUndefined();
  });
});
