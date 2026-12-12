/**
 * The hub AI's less travelled paths: added model-call hooks that throw or refuse before and after the records open, the
 * pre-budget check a cold GPU fallback asks (`allows`), after hooks that fail, the Vault's mask on a chat call, a
 * switching engine handing each call to the AI it holds, pictures priced at the nearest size, and an aeye engine whose
 * image, transcription and speech models answer with links, segments and audio.
 */
import type { Request } from '@aeye/core';
import type { ImageGenerationChunk, ImageGenerationRequest, ImageGenerationResponse, ModelInfo, Provider, SpeechRequest, SpeechResponse, TranscriptionRequest, TranscriptionResponse } from '@aeye/ai';
import { limiter } from '@ayepi/rate';
import { RunId, SystemName, TurnId, type Run } from '@fnloom/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StoreModelCallLog } from '../metrics/calls.ts';
import { memoryLog, RecordingBus, testStore } from '../testing.ts';
import { AeyeLlm, createHubAi, HubAiHooks, pricedImageUsage, SwitchingLlm, type RefreshableEngine } from './ai.ts';
import { InteractionRecorder } from './interactions.ts';
import { HubLedger } from './ledger.ts';
import { ModelCallHooks, ModelCallRefused, type ModelCallHook } from './model-hooks.ts';
import { CallReceipts, LlmCallScope } from './scope.ts';
import { LedgerSpend } from './spend.ts';
import { ALICE, ALICE_INFO, OPEN_LIMITS, testSettings } from './testing.ts';

const RUN = RunId.parse('run_cov');

/** A fake standing in for a port or record the code under test only partly reads. */
function fake<T>(value: unknown): T {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- each fake has the members the code under test reads
  return value as T;
}
const hiRequest: Request = { messages: [{ role: 'user', content: 'hi' }] };

/** Hooks over a store with a run and its turn, with the given added hooks and vault guard. */
async function seeded(options: { added?: ModelCallHook[]; vault?: { guard: { maskValue: <T>(value: T, where?: string) => { value: T; hits: string[] } } } } = {}) {
  const store = await testStore();
  const { log, records } = memoryLog();
  let n = 0;
  const bus = new RecordingBus();
  const base = { store, bus, clock: () => 1_000, random: () => `${++n}`, settings: testSettings(), log };
  const limits = { ...OPEN_LIMITS, turn: { cost: 1, time: 60_000 } };
  const turn = await store.table('turns').insert({
    id: TurnId.parse('trn_cov'), actor: ALICE, user: ALICE_INFO, time: { now: 0, timeZone: 'UTC', local: '' }, status: 'running', limits, cost: 0, errors: 'feed-back', createdAt: 0,
  });
  const run: Run = {
    id: RUN, fn: 'tools/helper', fnVersion: 'v1', kind: 'hub/llm', system: SystemName.parse('hub'), root: RUN, turn: turn.id, key: 'k', actor: ALICE, caller: ALICE, args: {},
    status: 'running', allowed: { cancel: true, pause: false, background: false }, cost: 0, totalCost: 0, priority: 'interactive', background: false, attempt: 1, errors: [],
    stateChanges: [], createdAt: 0,
  };
  await store.table('runs').insert(run);
  const chain = new ModelCallHooks();
  for (const hook of options.added ?? []) chain.add(hook);
  const hooks = new HubAiHooks({
    ...base, ledger: new HubLedger(base, new LedgerSpend(store)), recorder: new InteractionRecorder(base),
    calls: new StoreModelCallLog({ store, clock: base.clock, log, random: base.random }),
    costs: { addCost: () => Promise.resolve(), addTokens: () => Promise.resolve() }, modelLimit: limiter({ limit: 10, window: 60_000 }),
    hooks: chain, ...(options.vault === undefined ? {} : { vault: options.vault }),
  });
  const scope = new LlmCallScope({ run: RUN, turn: turn.id, fn: run.fn, actor: ALICE, iteration: 0, priority: 'interactive', limits, queuedAt: 500 });
  return { store, hooks, scope, records, bus };
}

const MODEL = { id: 'm', provider: 'p' };

describe('added model-call hooks', () => {
  it('let a refusing pre-budget hook answer `allows` without holding or recording anything; later hooks are not asked', async () => {
    const asked: string[] = [];
    const { hooks, store, scope } = await seeded({
      added: [
        { name: 'policy', order: 150, before: (view) => { asked.push(`policy:${view.model.id}`); return view.model.id === 'banned' ? { refuse: 'not this model' } : undefined; } },
        { name: 'audit', order: 400, before: () => { asked.push('audit'); return { refuse: 'never asked here' }; } },
      ],
    });
    expect(await hooks.allows({ call: scope }, hiRequest, { id: 'banned', provider: 'p' })).toBe('not this model');
    expect(await hooks.allows({ actor: ALICE }, hiRequest, MODEL)).toBeUndefined();
    // a request that is neither a chat nor described by its engine method is never checked
    expect(await hooks.allows({}, {}, MODEL)).toBeUndefined();
    expect(asked).toEqual(['policy:banned', 'policy:m']);
    expect(await store.table('modelCalls').count()).toBe(0);
    expect(await store.table('reservations').count()).toBe(0);
  });

  it('pass on a hook that throws before the records open, with nothing recorded', async () => {
    const { hooks, store, scope } = await seeded({ added: [{ name: 'broken', before: () => { throw new Error('hook broke'); } }] });
    await expect(hooks.before({ call: scope }, hiRequest, MODEL, 0)).rejects.toThrow('hook broke');
    expect(await store.table('modelCalls').count()).toBe(0);
  });

  it('close the call as failed, with the reason, when a hook after the records throws or refuses', async () => {
    const thrown = await seeded({ added: [{ name: 'late', order: 400, before: () => { throw new Error('late hook broke'); } }] });
    await expect(thrown.hooks.before({ call: thrown.scope }, hiRequest, MODEL, 0)).rejects.toThrow('late hook broke');
    expect((await thrown.store.table('modelCalls').find({ limit: 5 })).items).toMatchObject([{ status: 'failed', error: 'late hook broke', cost: 0 }]);

    const refused = await seeded({ added: [{ name: 'late', order: 400, before: () => ({ refuse: 'over the line' }) }] });
    await expect(refused.hooks.before({ call: refused.scope }, hiRequest, MODEL, 0)).rejects.toBeInstanceOf(ModelCallRefused);
    expect((await refused.store.table('modelCalls').find({ limit: 5 })).items).toMatchObject([{ status: 'failed' }]);
    expect(refused.bus.of('model.call')).toMatchObject([{ status: 'failed', refused: 'over the line' }]);
  });

  it('log an after hook that throws, and still close the call and tell it', async () => {
    const ended: string[] = [];
    const { hooks, scope, store, records } = await seeded({
      added: [
        { name: 'noisy', order: 400, after: () => { throw new Error('after broke'); } },
        { name: 'quiet', order: 410, after: (_view, end) => { ended.push(end.status); } },
      ],
    });
    const ctx = { call: scope };
    await hooks.before(ctx, hiRequest, MODEL, 0);
    await hooks.after(ctx, { model: 'm' }, true, false, { text: { input: 1, output: 1 } }, 0.001);
    expect(ended).toEqual(['done']);
    expect(records.some((record) => record.msg === 'llm.hook.after.failed' && record['hook'] === 'noisy')).toBe(true);
    expect((await store.table('modelCalls').find({ limit: 5 })).items).toMatchObject([{ status: 'done', cost: 0.001 }]);
  });
});

describe('the hooks around calls that are not open', () => {
  it('ignore an after, a move and a failure for a context with no open call', async () => {
    const { hooks, store } = await seeded();
    await hooks.after({}, { model: 'm' }, true, false, {}, 0);
    hooks.moved({}, 'other');
    await hooks.failed(undefined, new Error('no ctx'));
    expect(await store.table('modelCalls').count()).toBe(0);
  });
});

describe('the Vault mask on a chat call', () => {
  it('replaces a message carrying a secret with its masked copy before the call is recorded', async () => {
    const guard = {
      maskValue: <T>(value: T): { value: T; hits: string[] } => {
        const text = JSON.stringify(value);
        return text.includes('sk-secret') ? { value: fake<T>(JSON.parse(text.replaceAll('sk-secret', '[vault:key]'))), hits: ['key'] } : { value, hits: [] };
      },
    };
    const { hooks, scope } = await seeded({ vault: { guard } });
    const request: Request = { messages: [{ role: 'user', content: 'my key is sk-secret' }, { role: 'user', content: 'nothing here' }] };
    await hooks.before({ call: scope }, request, MODEL, 0);
    expect(request.messages).toEqual([{ role: 'user', content: 'my key is [vault:key]' }, { role: 'user', content: 'nothing here' }]);
  });
});

describe('a switching engine', () => {
  it('hands estimates, dictation and decisions to the AI it holds, and knows the providers it was built with', async () => {
    const calls: string[] = [];
    const engine = fake<RefreshableEngine>({
      estimateImage: () => { calls.push('estimate'); return Promise.resolve({ cost: 0.04, model: 'painter', provider: 'openai' }); },
      listen: async function* () { calls.push('listen'); yield await Promise.resolve({ text: 'heard' }); },
      decide: () => { calls.push('decide'); return Promise.resolve({ answers: [] }); },
    });
    const switching = new SwitchingLlm(() => engine, { openai: fake<Provider>({}) });
    expect(switching.serves('openai')).toBe(true);
    expect(switching.serves('anthropic')).toBe(false);
    expect(await switching.estimateImage({ prompt: 'a fox', metadata: {} }, {})).toEqual({ cost: 0.04, model: 'painter', provider: 'openai' });
    const heard: unknown[] = [];
    for await (const part of switching.listen({ audio: (async function* () { /* no audio */ })(), sampleRate: 16_000, metadata: {} }, {})) heard.push(part);
    expect(heard).toEqual([{ text: 'heard' }]);
    expect(await switching.decide({ input: 'x', questions: {}, metadata: {} }, {})).toEqual({ answers: [] });
    expect(calls).toEqual(['estimate', 'listen', 'decide']);
  });
});

describe('pricing pictures at the nearest priced size', () => {
  it('picks the size nearest by area among several, and leaves a quality with no sizes as asked', () => {
    const model = { pricing: { image: { output: [{ quality: 'standard', sizes: [{ width: 512, height: 512, cost: 0.01 }, { width: 1024, height: 1024, cost: 0.02 }, { width: 2048, height: 2048, cost: 0.08 }] }] } } };
    const usage = { image: { output: [{ quality: 'standard', size: { width: 1100, height: 1000 }, count: 1 }] } };
    expect(pricedImageUsage(model, usage)).toEqual({ image: { output: [{ quality: 'standard', size: { width: 1024, height: 1024 }, count: 1 }] } });
    const empty = { pricing: { image: { output: [{ quality: 'standard', sizes: [] }] } } };
    expect(pricedImageUsage(empty, usage)).toBe(usage);
  });
});

/** A model that makes pictures (answered by link), hears and speaks. */
const PAINTER: ModelInfo = {
  id: 'linker', provider: 'fake', name: 'Linker', tier: 'flagship', contextWindow: 0, capabilities: new Set(['image']),
  supportedParameters: new Set(['imageStream']), pricing: { image: { output: [{ quality: 'medium', sizes: [{ width: 1024, height: 1024, cost: 0.02 }] }] } },
};
const EAR: ModelInfo = { id: 'ear', provider: 'fake', name: 'Ear', tier: 'efficient', contextWindow: 0, capabilities: new Set(['hearing']), pricing: { audio: { input: 1 } } };
const VOICE: ModelInfo = { id: 'voice', provider: 'fake', name: 'Voice', tier: 'efficient', contextWindow: 0, capabilities: new Set(['audio']), pricing: { audio: { output: 1 } } };

class FakeMedia implements Provider<Record<string, never>> {
  readonly name = 'fake';
  readonly config: Record<string, never> = {};
  answer: ImageGenerationResponse = { images: [{ url: 'https://pictures.test/a.png' }], model: 'linker' };
  checkHealth(): Promise<boolean> { return Promise.resolve(true); }
  generateImage = (_request: ImageGenerationRequest): Promise<ImageGenerationResponse> => Promise.resolve(this.answer);
  generateImageStream = async function* (): AsyncGenerator<ImageGenerationChunk> {
    // a progress chunk with no picture is skipped; the draft and the picture come by link
    yield await Promise.resolve({ done: false, progress: 0.1 });
    yield { image: { url: 'https://pictures.test/draft.png' }, done: false, progress: 0.5 };
    yield { image: { url: 'https://pictures.test/final.png' }, done: true, progress: 1 };
  };
  transcribe = (_request: TranscriptionRequest): Promise<TranscriptionResponse> => Promise.resolve({ text: 'hello there', model: 'ear', segments: fake<NonNullable<TranscriptionResponse['segments']>>([{ id: 0, start: 0, end: 1.5, text: 'hello there' }]) });
  speech = (_request: SpeechRequest): Promise<SpeechResponse> => Promise.resolve(fake<SpeechResponse>({ audio: new Response(new Uint8Array([7, 8, 9])).body, model: 'voice', responseFormat: 'mp3' }));
}

async function aeye() {
  const store = await testStore();
  const { log } = memoryLog();
  let n = 0;
  const base = { store, bus: new RecordingBus(), clock: () => 1_000, random: () => `${++n}`, settings: testSettings(), log };
  const hooks = new HubAiHooks({
    ...base, ledger: new HubLedger(base, new LedgerSpend(store)), recorder: new InteractionRecorder(base),
    calls: new StoreModelCallLog({ store, clock: base.clock, log, random: base.random }),
    costs: { addCost: () => Promise.resolve(), addTokens: () => Promise.resolve() }, modelLimit: limiter({ limit: 10, window: 60_000 }),
  });
  const fake = new FakeMedia();
  const engine = new AeyeLlm(createHubAi({ providers: { fake }, hooks, log, models: [PAINTER, EAR, VOICE] }));
  return { engine, fake, store, receipts: () => ({ receipts: new CallReceipts() }) };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('an aeye engine', () => {
  it('fetches a picture a model answered with as a link, with the type the link gives', async () => {
    const fetched: string[] = [];
    vi.stubGlobal('fetch', (url: string) => { fetched.push(url); return Promise.resolve(new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/webp' } })); });
    const { engine } = await aeye();
    expect(await engine.image({ prompt: 'a fox', metadata: { model: 'linker' } }, {})).toEqual([{ bytes: new Uint8Array([1, 2, 3]), mime: 'image/webp' }]);
    expect(fetched).toEqual(['https://pictures.test/a.png']);
  });

  it('streams drafts by link, skipping chunks with no picture', async () => {
    vi.stubGlobal('fetch', (url: string) => Promise.resolve(new Response(new TextEncoder().encode(url))));
    const { engine } = await aeye();
    const drafts: Array<{ index: number; text: string }> = [];
    const made = await engine.image({ prompt: 'a fox', metadata: { model: 'linker' }, drafts: 1, onDraft: (image, index) => { drafts.push({ index, text: new TextDecoder().decode(image.bytes) }); return Promise.resolve(); } }, {});
    expect(drafts).toEqual([{ index: 0, text: 'https://pictures.test/draft.png' }]);
    expect(made.map((image) => new TextDecoder().decode(image.bytes))).toEqual(['https://pictures.test/final.png']);
  });

  it('refuses a picture with neither bytes nor a link', async () => {
    const { engine, fake } = await aeye();
    fake.answer = { images: [{}], model: 'linker' };
    await expect(engine.image({ prompt: 'a fox', metadata: { model: 'linker' } }, {})).rejects.toThrow('the image model answered with no image');
  });

  it('keeps a transcription\'s segments, and returns speech as bytes with its type', async () => {
    const { engine, receipts } = await aeye();
    const heard = await engine.transcribe({ audio: new Uint8Array([1, 2]), mime: 'audio/wav', metadata: { model: 'ear' } }, receipts());
    expect(heard).toEqual({ text: 'hello there', segments: [{ start: 0, end: 1.5, text: 'hello there' }] });
    const spoken = await engine.speech({ text: 'hi', format: 'mp3', metadata: { model: 'voice' } }, receipts());
    expect([...spoken.audio]).toEqual([7, 8, 9]);
    expect(spoken.mime).toBe('audio/mpeg');
  });
});
