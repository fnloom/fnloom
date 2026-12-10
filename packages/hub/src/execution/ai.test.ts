import type { BaseRequest, Request, Response } from '@aeye/core';
import type { DecisionRequest, EmbeddingRequest, EmbeddingResponse, SpeechRequest, SpeechResponse, TranscriptionRequest } from '@aeye/ai';
import { limiter } from '@ayepi/rate';
import { WorkDelayError } from '@ayepi/work';
import { BudgetId, ModelCategoryId, RunId, SystemName, TurnId, type Run } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { RecordingBus, testStore, memoryLog } from '../testing.ts';
import { cacheSupportOf, estimatedTokens, HUB_PURPOSE, HUB_WORK_ACTOR, HubAiHooks } from './ai.ts';
import { StoreModelCallLog } from '../metrics/calls.ts';
import { BudgetRefused, causeOf, LlmRateLimited } from './errors.ts';
import { InteractionRecorder } from './interactions.ts';
import { HubLedger } from './ledger.ts';
import { ModelResolver } from './models.ts';
import { transientDelay } from './queues.ts';
import { CallReceipts, LlmCallScope, type HubCallContext } from './scope.ts';
import { LedgerSpend } from './spend.ts';
import { openRouterProviders } from './providers.ts';
import { ALICE, ALICE_INFO, executionRig, OPEN_LIMITS, testSettings } from './testing.ts';

const RUN = RunId.parse('run_1');
const emptyRequest: Request = { messages: [] };
const hiRequest: Request = { messages: [{ role: 'user', content: 'hi' }] };
const reply = (content: string, model: string): Response => ({ content, finishReason: 'stop', model });

/** A run and its turn in a store, for the hooks to reserve against. */
async function seeded(turnCost = 1) {
  const store = await testStore();
  const { log } = memoryLog();
  let n = 0;
  const base = { store, bus: new RecordingBus(), clock: () => 1_000, random: () => `${++n}`, settings: testSettings(), log };
  const limits = { ...OPEN_LIMITS, turn: { cost: turnCost, time: 60_000 } };
  const turn = await store.table('turns').insert({
    id: TurnId.parse('trn_1'), actor: ALICE, user: ALICE_INFO, time: { now: 0, timeZone: 'UTC', local: '' }, status: 'running', limits, cost: 0, errors: 'feed-back', createdAt: 0,
  });
  const run: Run = {
    id: RUN, fn: 'tools/helper', fnVersion: 'v1', kind: 'hub/llm', system: SystemName.parse('hub'), root: RUN, turn: turn.id, key: 'k', actor: ALICE, caller: ALICE, args: {},
    status: 'running', allowed: { cancel: true, pause: false, background: false }, cost: 0, totalCost: 0, priority: 'interactive', background: false, attempt: 1, errors: [],
    stateChanges: [], createdAt: 0,
  };
  await store.table('runs').insert(run);
  const ledger = new HubLedger(base, new LedgerSpend(store));
  const added: number[] = [];
  const tokens: number[] = [];
  const calls = new StoreModelCallLog({ store, clock: base.clock, log, random: base.random });
  const scope = new LlmCallScope({ run: RUN, turn: turn.id, fn: run.fn, actor: ALICE, iteration: 2, priority: 'interactive', limits, queuedAt: 500 });
  const hooks = (limit = 10) => new HubAiHooks({
    ...base, ledger, recorder: new InteractionRecorder(base), calls,
    costs: { addCost: (_run, cost) => { added.push(cost); return Promise.resolve(); }, addTokens: (_run, used) => { tokens.push(used); return Promise.resolve(); } },
    modelLimit: limiter({ limit, window: 60_000 }),
  });
  return { store, ledger, scope, hooks, added, tokens };
}

describe('the hub AI hooks', () => {
  it('record a call outside a scope as the hub’s own work, held and settled against the budgets with no interaction', async () => {
    const { hooks, store } = await seeded();
    const h = hooks();
    const request: EmbeddingRequest = { texts: ['a', 'bcd'] };
    // the engine method says what the call is, with its typed request
    const ctx = { purpose: 'index', media: { modality: 'embed', request } } as const;
    const response: EmbeddingResponse = { embeddings: [{ embedding: [1, 2, 3], index: 0 }, { embedding: [4, 5, 6], index: 1 }], model: 'embed-1' };
    await h.before(ctx, request, { id: 'embed-1', provider: 'openai' }, 1);
    await h.after(ctx, response, true, false, { text: { input: 4 } }, 0.0001);
    expect(await store.table('llmInteractions').count()).toBe(0);
    expect(await store.table('reservations').count()).toBe(1);
    // its ledger line: the hub's own work (no run), charged to the hub's actor
    expect((await store.table('ledger').find({ limit: 5 })).items).toMatchObject([{ purpose: 'index', actor: HUB_WORK_ACTOR, cost: 0.0001, model: 'embed-1' }]);
    expect((await store.table('modelCalls').find({ limit: 5 })).items).toMatchObject([{
      modality: 'embed', model: 'embed-1', provider: 'openai', purpose: 'index', status: 'done', cost: 0.0001,
      units: { modality: 'embed', texts: 2, characters: 4, tokens: 4, dimensions: 3 }, sent: 4, received: 48,
    }]);
  });

  it('keep a call’s context attribution on its model call and ledger line, and write its shares and day', async () => {
    const { hooks, store, scope } = await seeded();
    const h = hooks();
    const request: EmbeddingRequest = { texts: ['a', 'bcd'] };
    // the hub's own work, split over two items in two groups
    const work = { purpose: 'index', media: { modality: 'embed', request }, attribution: { op: 'embed' }, shares: [{ item: 'hub/a', group: 'shared', weight: 1 }, { item: 'hub/b', group: 'documents', weight: 3 }] } as const;
    await h.before(work, request, { id: 'embed-1', provider: 'openai' }, 1);
    const embedded: EmbeddingResponse = { embeddings: [{ embedding: [1], index: 0 }, { embedding: [2], index: 1 }], model: 'embed-1' };
    await h.after(work, embedded, true, false, { text: { input: 4 } }, 0.4);
    // a run's chat call (a crawl inside a chat), attributed to one group
    const ctx = { call: scope, receipts: new CallReceipts(), attribution: { op: 'crawl', group: 'shared', actor: ALICE } } as const;
    await h.before(ctx, hiRequest, { id: 'm1', provider: 'openrouter' }, 0.01);
    await h.after(ctx, reply('hello', 'm1'), true, false, { text: { input: 3, output: 2 } }, 0.2);
    const calls = (await store.table('modelCalls').find({ limit: 5, order: [['startedAt', 'asc']] })).items;
    expect(calls.map((call) => call.attribution?.op).sort()).toEqual(['crawl', 'embed']);
    const lines = (await store.table('ledger').find({ limit: 5 })).items;
    expect(lines.map((line) => line.attribution?.op).sort()).toEqual(['crawl', 'embed']);
    const shares = (await store.table('modelCallShares').find({ limit: 10 })).items;
    expect(shares.map((share) => [share.op, share.item, share.group, Number(share.cost.toFixed(3))]).sort()).toEqual([['crawl', '', 'shared', 0.2], ['embed', 'hub/a', 'shared', 0.1], ['embed', 'hub/b', 'documents', 0.3]]);
    const days = (await store.table('contextSpendDaily').find({ limit: 10 })).items;
    expect(days.map((day) => [day.op, day.group, day.calls]).sort()).toEqual([['crawl', 'shared', 1], ['embed', 'documents', 1], ['embed', 'shared', 1]]);
  });

  it('name a call no one gave a purpose the hub’s', async () => {
    const { hooks, store } = await seeded();
    await hooks().before({}, emptyRequest, { id: 'm', provider: 'p' }, 1);
    expect((await store.table('modelCalls').find({ limit: 5 })).items).toMatchObject([{ modality: 'chat', purpose: HUB_PURPOSE, status: 'running' }]);
  });

  it('point a chat call’s model call, interaction and ledger line at each other, and add its tokens to the run', async () => {
    const { hooks, store, scope, tokens } = await seeded();
    const h = hooks();
    const receipts = new CallReceipts();
    const ctx = { call: scope, receipts };
    await h.before(ctx, hiRequest, { id: 'm1', provider: 'openrouter' }, 0.01);
    await h.after(ctx, reply('hello', 'm1'), true, false, { text: { input: 3, output: 2 } }, 0.004);
    const call = (await store.table('modelCalls').find({ limit: 5 })).items[0];
    const interaction = (await store.table('llmInteractions').find({ limit: 5 })).items[0];
    expect(call).toMatchObject({ modality: 'chat', run: RUN, fn: 'tools/helper', interaction: interaction?.id, units: { input: 3, output: 2 }, cost: 0.004, queued: 500 });
    expect(interaction?.modelCall).toBe(call?.id);
    expect((await store.table('ledger').find({ limit: 5 })).items[0]?.modelCall).toBe(call?.id);
    expect(scope.last?.modelCall).toBe(call?.id);
    expect(receipts.last).toEqual({ modelCall: call?.id, model: 'm1', provider: 'openrouter', cost: 0.004 });
    expect(tokens).toEqual([5]);
  });

  it('close a failed or stopped call’s record with why', async () => {
    const { hooks, store, scope } = await seeded();
    const h = hooks();
    const heard: TranscriptionRequest = { audio: new Uint8Array(10) };
    const said: SpeechRequest = { text: 'hi there' };
    const spoken: SpeechResponse = { audio: new ReadableStream(), model: 'tts-1' };
    const a = { call: scope, media: { modality: 'transcribe', request: heard } } as const;
    await h.before(a, heard, { id: 'whisper-1', provider: 'openai' }, 0);
    await h.failed(a, new Error('no hearing'));
    const b = { call: scope, media: { modality: 'speech', request: said } } as const;
    await h.before(b, said, { id: 'tts-1', provider: 'openai' }, 0);
    await h.after(b, spoken, false, true, {}, 0);
    const rows = (await store.table('modelCalls').find({ order: [['startedAt', 'asc']], limit: 5 })).items;
    expect(rows.map((r) => [r.modality, r.status, r.error])).toEqual([['transcribe', 'failed', 'no hearing'], ['speech', 'aborted', 'stopped by its caller']]);
  });

  it('refuse a non-chat call its engine did not describe, so no call goes unrecorded or mislabelled', async () => {
    const { hooks, store } = await seeded();
    const said: SpeechRequest = { text: 'hi' };
    await expect(hooks().before({ purpose: 'x' }, said, { id: 'tts-1', provider: 'openai' }, 0)).rejects.toThrow('did not make through its engine');
    expect(await store.table('modelCalls').count()).toBe(0);
  });

  it('reserve, save the interaction as streaming, then settle it with the real cost', async () => {
    const { hooks, store, scope, added } = await seeded();
    const h = hooks();
    const ctx = { call: scope };
    await h.before(ctx, hiRequest, { id: 'm1', provider: 'openrouter' }, 0.01);
    const open = (await store.table('llmInteractions').find({ limit: 5 })).items[0];
    expect(open).toMatchObject({ status: 'streaming', iteration: 2, model: 'm1', provider: 'openrouter', queuedAt: 500, request: hiRequest });
    expect((await store.table('reservations').find({ limit: 5 })).items[0]?.estimate).toBeCloseTo(0.0125);
    scope.markFirstToken(900);
    await h.after(ctx, reply('hello', 'm1'), true, false, { text: { input: 3, output: 2 } }, 0.004);
    const closed = await store.table('llmInteractions').get(open?.id ?? '');
    expect(closed).toMatchObject({ status: 'done', cost: 0.004, usage: { input: 3, output: 2 }, response: { content: 'hello' }, firstTokenAt: 900 });
    expect((await store.table('ledger').find({ limit: 5 })).items).toMatchObject([{ cost: 0.004, tokens: 5, model: 'm1', llmCall: open?.id, run: RUN }]);
    expect(added).toEqual([0.004]);
    expect(scope.last).toMatchObject({ model: 'm1', cost: 0.004 });
    expect(scope.cost).toBeCloseTo(0.004);
  });

  it('mark a call cut short as aborted or failed', async () => {
    const { hooks, store, scope } = await seeded();
    const h = hooks();
    const a = { call: scope };
    await h.before(a, emptyRequest, { id: 'm', provider: 'p' }, 0);
    await h.after(a, reply('par', 'm'), false, true, {}, 0);
    const b = { call: scope };
    await h.before(b, emptyRequest, { id: 'm', provider: 'p' }, 0);
    await h.failed(b, new Error('boom'));
    const statuses = (await store.table('llmInteractions').find({ limit: 5 })).items.map((i) => [i.status, i.error]);
    expect(statuses).toEqual([['aborted', 'stopped by its caller'], ['failed', 'boom']]);
  });

  it('say what stopped a call (a newer message), and keep what a cut-short call used and was billed', async () => {
    const { hooks, store } = await seeded();
    const h = hooks();
    const stop = new AbortController();
    const scope = new LlmCallScope({ run: RUN, turn: TurnId.parse('trn_1'), fn: 'tools/helper', actor: ALICE, iteration: 3, priority: 'interactive', limits: OPEN_LIMITS, queuedAt: 500, signal: stop.signal });
    const ctx = { call: scope };
    await h.before(ctx, hiRequest, { id: 'm1', provider: 'anthropic' }, 0.01);
    stop.abort('interrupted');
    await h.after(ctx, reply('par', 'm1'), false, true, { text: { input: 400, output: 3 } }, 0.0021);
    const [call] = (await store.table('modelCalls').find({ limit: 5 })).items;
    expect(call).toMatchObject({ status: 'aborted', error: 'a newer message took over', failure: { kind: 'stopped', by: 'newer-message' }, iteration: 3, cost: 0.0021, units: { input: 400, output: 3 } });
  });

  it('write the provider’s words and status on a call whose stream ended, when aeye tells the error after the stream', async () => {
    const { hooks, store, scope } = await seeded();
    const h = hooks();
    const ctx = { call: scope };
    await h.before(ctx, hiRequest, { id: 'm1', provider: 'anthropic' }, 0.01);
    // aeye's order: the stream's `finally` (afterRequest, not finished), then `onError` with what the provider threw
    await h.after(ctx, reply('', 'm1'), false, false, {}, 0);
    const api = Object.assign(new Error('400 {"type":"error","error":{"type":"invalid_request_error","message":"tools.3.custom: Invalid schema"}}'), { status: 400 });
    await h.failed(ctx, Object.assign(new Error('tools.3.custom: Invalid schema'), { name: 'SchemaRejectedError', cause: api }));
    const [call] = (await store.table('modelCalls').find({ limit: 5 })).items;
    expect(call).toMatchObject({ status: 'failed', failure: { kind: 'schema', status: 400 } });
    expect(call?.error).toContain('Invalid schema');
    const [interaction] = (await store.table('llmInteractions').find({ limit: 5 })).items;
    expect(interaction).toMatchObject({ status: 'failed', failure: { kind: 'schema', status: 400 } });
  });

  it('refuse a call over budget before anything is saved', async () => {
    const { hooks, store, scope } = await seeded(0);
    await expect(hooks().before({ call: scope }, emptyRequest, { id: 'm', provider: 'p' }, 0.01)).rejects.toBeInstanceOf(BudgetRefused);
    expect(await store.table('llmInteractions').count()).toBe(0);
  });

  it('refuse a call over its model rate', async () => {
    const { hooks, scope } = await seeded();
    const h = hooks(1);
    await h.before({ call: scope }, emptyRequest, { id: 'm', provider: 'p' }, 0);
    await expect(h.before({ call: scope }, emptyRequest, { id: 'm', provider: 'p' }, 0)).rejects.toBeInstanceOf(LlmRateLimited);
  });
});

describe('the hub’s own work against budgets', () => {
  const hubBudget = (maxCost: number, values: Record<string, unknown> = {}) => ({
    id: BudgetId.parse('bgt_hub'), target: { scope: 'hub' as const }, period: 'all-time' as const, maxCost, onLimit: 'refuse' as const, setBy: ALICE, ...values,
  });

  it('refuse a search decision, an embedding and a chat with no run before the call when the hub budget is used up', async () => {
    const { hooks, store } = await seeded();
    await store.table('budgets').insert(hubBudget(0.001));
    const h = hooks();
    const embed: EmbeddingRequest = { texts: ['query'] };
    const decision: DecisionRequest = { input: 'x', questions: {} };
    const calls: Array<{ ctx: HubCallContext; request: BaseRequest }> = [
      { ctx: { purpose: 'search:decision:fn', media: { modality: 'decide', request: decision } }, request: decision },
      { ctx: { purpose: 'search', media: { modality: 'embed', request: embed } }, request: embed },
      { ctx: { purpose: 'suggestions' }, request: hiRequest },
    ];
    for (const call of calls) {
      const refused = await h.before({ ...call.ctx, actor: ALICE }, call.request, { id: 'm', provider: 'p' }, 0.01).then(() => undefined, (error: unknown) => error);
      expect(causeOf(refused, BudgetRefused)?.message).toContain('hub budget');
    }
    // nothing was opened: no model call, no hold
    expect(await store.table('modelCalls').count()).toBe(0);
    expect(await store.table('reservations').count()).toBe(0);
  });

  it('charge a call to the person it serves', async () => {
    const { hooks, store } = await seeded();
    const h = hooks();
    const ctx = { purpose: 'dictation', actor: ALICE };
    await h.before(ctx, hiRequest, { id: 'm', provider: 'p' }, 0.001);
    await h.after(ctx, reply('ok', 'm'), true, false, { text: { input: 5, output: 2 } }, 0.0004);
    expect((await store.table('ledger').find({ limit: 5 })).items).toMatchObject([{ purpose: 'dictation', actor: ALICE, cost: 0.0004, tokens: 7 }]);
  });

  it('hold a budget’s tokens on the estimate aeye gives', async () => {
    const { hooks, store } = await seeded();
    await store.table('budgets').insert(hubBudget(100, { maxTokens: 100 }));
    const refused = await hooks().before({ purpose: 'index' }, hiRequest, { id: 'm', provider: 'p' }, 0.001, { text: { cacheWrite: 90, output: 50 } }).then(() => undefined, (error: unknown) => error);
    expect(causeOf(refused, BudgetRefused)?.message).toContain('100 tokens');
    expect(estimatedTokens({ text: { input: 3, cached: 4, cacheWrite: 5, output: 6 }, reasoning: { output: 2 }, audio: { input: 7, seconds: 9 }, embeddings: { tokens: 8, count: 1 } })).toBe(35);
  });
});

describe('transient failures', () => {
  it('wait out rate limits and budgets that say wait, even inside a wrapper', () => {
    const wrapped = new Error('prompt failed', { cause: new LlmRateLimited('m', 1_500) });
    expect(transientDelay(wrapped)).toBe(1_500);
    expect(causeOf(wrapped, LlmRateLimited)?.retryAfter).toBe(1_500);
    expect(transientDelay(new BudgetRefused('full', BudgetId.parse('bgt_1'), 60_000))).toBe(60_000);
    expect(transientDelay(new BudgetRefused('full', BudgetId.parse('bgt_1')))).toBeUndefined();
    expect(transientDelay(new WorkDelayError({ delay: 5 }))).toBeUndefined();
  });
});

describe('model choices', () => {
  it('resolve ids, categories and weights, with the hub default otherwise', async () => {
    const store = await testStore();
    await store.table('modelCategories').insert({ id: ModelCategoryId.parse('mct_1'), name: 'fast', description: 'Fast ones', models: ['m-fast', 'm-slow'] });
    const models = new ModelResolver({ store, settings: testSettings(), roles: { resolve: () => Promise.resolve(undefined) } });
    expect(await models.resolve(undefined)).toEqual({ model: 'test-model' });
    expect(await models.resolve({ model: 'x' })).toEqual({ model: 'x' });
    expect(await models.resolve({ category: 'fast' })).toEqual({ model: 'm-fast' });
    expect(await models.resolve({ category: 'none' })).toEqual({ model: 'test-model' });
    expect(await models.resolve({ auto: { cost: 1, accuracy: 0.5 } })).toEqual({ weights: { cost: 1, accuracy: 0.5 } });
  });

  it('use the chat role’s model, on its provider, when no choice names one', async () => {
    const store = await testStore();
    const roles = { resolve: (role: string) => Promise.resolve(role === 'chat' ? { model: 'qwen2.5:3b', provider: 'ollama' } : undefined) };
    const models = new ModelResolver({ store, settings: testSettings(), roles });
    expect(await models.resolve(undefined)).toEqual({ model: 'qwen2.5:3b', provider: 'ollama' });
    expect(await models.resolve({ category: 'none' })).toEqual({ model: 'qwen2.5:3b', provider: 'ollama' });
    expect(await models.resolve({ model: 'x' })).toEqual({ model: 'x' });
  });
});

describe('providers', () => {
  it('make OpenRouter the provider only with a key', () => {
    expect(openRouterProviders(undefined)).toEqual({});
    const provider = openRouterProviders('sk-test')['openrouter'];
    expect(provider?.name).toBe('openrouter');
    expect(typeof provider?.createStreamer?.()).toBe('function');
    expect(typeof provider?.createExecutor?.()).toBe('function');
  });

  it('list the models the hub AI can pick from', async () => {
    const rig = await executionRig();
    expect(await rig.module.llm.models()).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'test-model', name: 'Test model', capabilities: ['chat', 'streaming', 'tools', 'json', 'structured'] })]));
  });
});

describe('cacheSupportOf', () => {
  it('say yes for a cached-input price, no for prices without one, unknown with no prices', () => {
    expect(cacheSupportOf({ pricing: { text: { input: 1, output: 2, cached: 0.1 } } })).toBe('yes');
    expect(cacheSupportOf({ pricing: { text: { input: 1, output: 2 } } })).toBe('no');
    expect(cacheSupportOf({ pricing: {} })).toBe('unknown');
    expect(cacheSupportOf(undefined)).toBe('unknown');
  });
});
