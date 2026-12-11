/**
 * A draft's estimated cost for one request (the request cost warning): the math, warm and cold cache, a model with no
 * cached-input price, unknown prices and a model chosen per call giving none; and, on the real compactor, a chat's
 * estimate from its last call, its model's prices and "Prompt cache lasts".
 */
import { agent, fn, g, system } from '@fnloom/sdk';
import type { Chunk } from '@aeye/core';
import { afterEach, describe, expect, it } from 'vitest';
import { AUTO_MODEL } from '../contextor/limits.ts';
import { AGENT_KIND } from './index.ts';
import { DEFAULT_OUTPUT_TOKENS, DraftCosts, knownPrices, requestCost, type RequestCostParts } from './request-cost.ts';
import { ALICE, AGENT, executionRig, SESSION, TEST_MODEL, type ExecutionRig } from './testing.ts';

const NOW = 100_000_000;
const PRICES = { input: 1, output: 2, cached: 0.1 };

function parts(patch: Partial<RequestCostParts> = {}): RequestCostParts {
  return {
    model: 'test-model', prices: PRICES, base: 10_000, added: 500, output: 1_000, cacheMinutes: 5, now: NOW,
    last: { model: 'test-model', provider: 'openrouter', at: NOW - 3 * 60_000, prompt: 9_000 }, ...patch,
  };
}

describe('a request\'s estimated cost', () => {
  it('reads the last prompt from the cache while it is warm, at the cached-input price', () => {
    const warm = requestCost(parts());
    // 10,500 in, 9,000 of them cached: (1,500 × $1 + 9,000 × $0.10 + 1,000 × $2) / 1M
    expect(warm).toMatchObject({ input: 10_500, cached: 9_000, output: 1_000, cache: 'warm', lastAt: NOW - 3 * 60_000, cacheMinutes: 5, model: 'test-model' });
    expect(warm?.cost).toBeCloseTo(0.0044);
  });

  it('prices it all as input once the cache is cold, or set to last 0 minutes', () => {
    const cold = requestCost(parts({ now: NOW + 10 * 60_000 }));
    expect(cold).toMatchObject({ cached: 0, cache: 'cold' });
    // (10,500 × $1 + 1,000 × $2) / 1M
    expect(cold?.cost).toBeCloseTo(0.0125);
    expect(requestCost(parts({ cacheMinutes: 0 }))).toMatchObject({ cached: 0, cache: 'cache-off' });
  });

  it('counts no cache for a model with no cached-input price, after another model, or with no call before', () => {
    const plain = requestCost(parts({ prices: { input: 1, output: 2 } }));
    expect(plain).toMatchObject({ cached: 0, cache: 'no-cached-price' });
    expect(plain?.cost).toBeCloseTo(0.0125);
    expect(requestCost(parts({ last: { model: 'other-model', provider: 'openrouter', at: NOW - 60_000, prompt: 9_000 } }))).toMatchObject({ cached: 0, cache: 'other-model' });
    const first = requestCost(parts({ last: undefined }));
    expect(first).toMatchObject({ cached: 0, cache: 'no-last-call' });
    expect(first?.lastAt).toBeUndefined();
  });

  it('gives none when the model or its prices aren\'t known', () => {
    expect(requestCost(parts({ prices: undefined }))).toBeUndefined();
    expect(requestCost(parts({ model: AUTO_MODEL }))).toBeUndefined();
    expect(requestCost(parts({ model: 'openrouter/auto' }))).toBeUndefined();
    // a router's "it varies" price
    expect(knownPrices({ input: -1, output: -1 })).toBe(false);
    expect(requestCost(parts({ prices: { input: -1, output: -1 } }))).toBeUndefined();
    expect(knownPrices({ input: 0, output: 0 })).toBe(true);
  });
});

const readDef = fn({ description: 'Read a file.', args: g.obj({ path: g.text() }), returns: g.text(), tags: ['read'] });
const files = system('fs', { description: 'Files.' }).with({ fns: { read: readDef } });
const helper = agent({ description: 'Helps.', args: g.obj({}), returns: g.text(), instructions: 'Be helpful.', tools: [files.fns.read], maxIterations: 4 });
const CACHING = { ...TEST_MODEL, pricing: { text: { input: 1, output: 2, cached: 0.1 } } };

let rig: ExecutionRig | undefined;
afterEach(async () => { await rig?.module.stop(); rig = undefined; });

async function started(options: Parameters<typeof executionRig>[0] = {}): Promise<ExecutionRig> {
  const r = await executionRig({ compaction: true, ...options });
  rig = r;
  r.catalog.add('fs', 'read', readDef);
  r.catalog.add('tools', 'helper', helper);
  await r.module.start();
  await r.session({});
  return r;
}

/** A reply whose prompt was `input` tokens and whose answer was `output`. */
function reply(input: number, output: number): Chunk[] {
  return [{ content: 'Done.' }, { finishReason: 'stop', usage: { text: { input, output }, cost: 0.001 } }];
}

async function exchange(r: ExecutionRig, text: string): Promise<void> {
  const turn = await r.turn({ session: SESSION, text });
  const { run } = await r.module.agents.start({ kind: AGENT_KIND, fn: 'tools/helper', args: {}, turn: turn.id, key: 'answer', actor: ALICE, caller: AGENT, priority: 'interactive', background: false, handlers: [], session: SESSION });
  await r.module.runs.wait(run);
}

async function estimate(r: ExecutionRig, text: string, attachments = 0) {
  const session = await r.store.table('sessions').get(SESSION);
  if (session === undefined) throw new Error('no session');
  return new DraftCosts(() => r.module.compaction, () => r.time.now).estimate(session, ALICE, { text, attachments });
}

describe('a chat draft\'s estimate', () => {
  it('starts from the last prompt and its answer, reads the cache while warm, and goes cold past "Prompt cache lasts"', async () => {
    const r = await started({ models: [CACHING] });
    r.provider.script(reply(20_000, 400));
    await exchange(r, 'One');
    r.time.now += 60_000;
    const warm = await estimate(r, 'And the next thing?');
    expect(warm).toMatchObject({ model: 'test-model', cached: 20_000, output: 400, cache: 'warm', cacheMinutes: 5 });
    // the last prompt, its answer, and the new text with its framing
    expect(warm?.input).toBeGreaterThan(20_400);
    expect(warm?.input).toBeLessThan(20_440);
    const withPicture = await estimate(r, 'And the next thing?', 1);
    expect((withPicture?.input ?? 0) - (warm?.input ?? 0)).toBe(1_000);
    r.time.now += 10 * 60_000;
    const cold = await estimate(r, 'And the next thing?');
    expect(cold).toMatchObject({ cached: 0, cache: 'cold' });
    expect(cold?.cost ?? 0).toBeGreaterThan(warm?.cost ?? 0);
    // the chat's own "Prompt cache lasts" counts
    await r.store.table('sessions').update(SESSION, { compactionSettings: { oldChatMinutes: 60 } });
    expect(await estimate(r, 'And the next thing?')).toMatchObject({ cache: 'warm', cacheMinutes: 60 });
  });

  it('plans the request of a chat with no call yet, and assumes a usual answer', async () => {
    const r = await started({ models: [CACHING] });
    const first = await estimate(r, 'Hello');
    expect(first).toMatchObject({ cache: 'no-last-call', cached: 0, output: DEFAULT_OUTPUT_TOKENS });
    // the system prompt and the fn declarations are in it
    expect(first?.input).toBeGreaterThan(20);
  });

  it('gives none for a model with no prices', async () => {
    const r = await started({ models: [{ ...TEST_MODEL, pricing: {} }] });
    r.provider.script(reply(20_000, 400));
    await exchange(r, 'One');
    expect(await estimate(r, 'Next')).toBeUndefined();
  });
});
