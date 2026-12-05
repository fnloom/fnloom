/**
 * Cold GPU-pool models: a call waits for a GPU worker and says so, up to the admin's limit; past it the model is cold
 * and calls someone waits on go to the fallback; background work waits as long as it takes; an answer warms it again.
 */
import type { ModelCapability, Provider } from '@aeye/ai';
import type { Response } from '@aeye/core';
import { describe, expect, it } from 'vitest';
import { memoryLog } from '../testing.ts';
import { COLD_GPU_MESSAGE, ColdGpuModels, unavailable, type GpuSetting } from './cold-gpu.ts';
import { RemoteProviderError } from './remote.ts';

const ANSWER: Response = { content: 'hi', finishReason: 'stop', model: 'qwen3:32b' };

/** A provider that refuses the connection `fails` times, then answers. */
function server(fails: number, error: () => Error = () => Object.assign(new Error('connect ECONNREFUSED 10.0.0.9:11434'), { code: 'ECONNREFUSED' })) {
  const seen = { calls: 0 };
  const provider: Provider = {
    name: 'gpu', config: {}, checkHealth: () => Promise.resolve(true),
    createExecutor: () => () => {
      seen.calls += 1;
      return seen.calls <= fails ? Promise.reject(error()) : Promise.resolve(ANSWER);
    },
  };
  return { provider, seen };
}

function tracker(setting: GpuSetting, said: string[] = []) {
  return new ColdGpuModels({ setting: () => setting, log: memoryLog().log, every: 20, say: (run, message) => { said.push(`${run}: ${message}`); } });
}

const KEY = { provider: 'gpu', model: 'qwen3:32b' };
const SETTING: GpuSetting = { models: ['gpu/qwen3:32b'], waitMs: 200, fallback: 'openai/gpt-5-mini' };

/** Run a wrapped provider's executor once. */
function call(provider: Provider): Promise<Response> {
  const make = provider.createExecutor;
  if (make === undefined) throw new Error('no executor');
  return make(provider.config)({ messages: [] }, {});
}

describe('cold GPU models', () => {
  it('know which models GPU pools serve', () => {
    const cold = tracker(SETTING);
    expect(cold.isGpu('gpu', 'qwen3:32b')).toBe(true);
    expect(cold.isGpu('openai', 'gpt-5-mini')).toBe(false);
  });

  it('make a call wait for a GPU worker and say so on its run, then answer once one does', async () => {
    const said: string[] = [];
    const cold = tracker(SETTING, said);
    const { provider, seen } = server(3);
    expect(await call(cold.wrap(provider, KEY, { run: 'run_1', aborted: () => false }))).toEqual(ANSWER);
    expect(seen.calls).toBe(4);
    expect(said).toEqual([`run_1: ${COLD_GPU_MESSAGE}`]);
    expect(cold.fallbackFor('gpu', 'qwen3:32b')).toBeUndefined();
  });

  it('give up past the admin\'s limit, mark the model cold so calls go to the fallback, and warm it on an answer', async () => {
    const cold = tracker(SETTING);
    const { provider } = server(1_000);
    await expect(call(cold.wrap(provider, KEY, { run: 'run_1', aborted: () => false }))).rejects.toThrow(/No GPU worker for gpu\/qwen3:32b started/);
    expect(cold.cold('gpu', 'qwen3:32b')).toBe(true);
    expect(cold.fallbackFor('gpu', 'qwen3:32b')).toBe('openai/gpt-5-mini');
    // no fallback set: none
    expect(tracker({ models: SETTING.models, waitMs: 200 }).fallbackFor('gpu', 'qwen3:32b')).toBeUndefined();
    // a server answers again: warm
    const back = server(0);
    await call(cold.wrap(back.provider, KEY, { run: 'run_2', aborted: () => false }));
    expect(cold.fallbackFor('gpu', 'qwen3:32b')).toBeUndefined();
  });

  it('let background work wait past the limit, and not wait on the request\'s own fault', async () => {
    const cold = tracker({ ...SETTING, waitMs: 10_000 });
    const slow = server(15);
    expect(await call(tracker({ ...SETTING, waitMs: 50 }).wrap(slow.provider, KEY, { aborted: () => false }))).toEqual(ANSWER);
    expect(slow.seen.calls).toBe(16);
    const bad = server(1, () => new RemoteProviderError('the request is too long for the model', 'model'));
    await expect(call(cold.wrap(bad.provider, KEY, { run: 'run_1', aborted: () => false }))).rejects.toThrow(/too long/);
    expect(bad.seen.calls).toBe(1);
  });
});

describe('what counts as no GPU worker yet', () => {
  it('is only a connection that failed, or a proxy saying 502, 503 or 504', () => {
    for (const error of [
      Object.assign(new Error('connect ECONNREFUSED 10.0.0.9:11434'), { code: 'ECONNREFUSED' }), new Error('read ECONNRESET'), new Error('fetch failed'),
      Object.assign(new Error('Bad Gateway'), { status: 502 }), new Error('503 Service Unavailable'), new RemoteProviderError('ollama is not connected', 'provider'),
    ]) expect(unavailable(error)).toBe(true);
    for (const error of [
      Object.assign(new Error('Unauthorized'), { status: 401 }), new Error('401 Unauthorized'), new RemoteProviderError('gpu: invalid api key', 'auth'),
      new RemoteProviderError('gpu: 401 Unauthorized', 'provider'), new RemoteProviderError('gpu: rate limit', 'limit'), Object.assign(new Error('boom'), { status: 500 }),
      new Error('the model returned nothing'), 'not an error',
    ]) expect(unavailable(error)).toBe(false);
  });

  it('fails a call on a refused key at once, background work too, instead of waiting', async () => {
    const cold = tracker({ ...SETTING, waitMs: 10_000 });
    for (const run of ['run_1', undefined]) {
      const refused = server(1_000, () => new RemoteProviderError('gpu: 401 Unauthorized', 'provider'));
      await expect(call(cold.wrap(refused.provider, KEY, { ...(run === undefined ? {} : { run }), aborted: () => false }))).rejects.toThrow(/401/);
      expect(refused.seen.calls).toBe(1);
    }
  });
});

describe('a call past the limit', () => {
  const fallbackModel = { provider: 'openai', id: 'gpt-5-mini', name: 'GPT-5 mini', capabilities: new Set<ModelCapability>(), tier: 'efficient', contextWindow: 1, pricing: {} } as const;
  it('goes to the fallback itself, priced as the fallback, when the hub\'s checks allow it', async () => {
    const cold = tracker(SETTING);
    const gpu = server(1_000);
    const seen: unknown[] = [];
    const other: Provider = {
      name: 'openai', config: {}, checkHealth: () => Promise.resolve(true),
      createExecutor: () => (_request, _context, metadata) => { seen.push(metadata); return Promise.resolve({ ...ANSWER, model: 'gpt-5-mini', usage: { text: { input: 10, output: 5 } } }); },
    };
    const wrapped = cold.wrap(gpu.provider, KEY, {
      run: 'run_1', aborted: () => false,
      fallback: () => Promise.resolve({ provider: other, model: fallbackModel, price: () => 0.002 }),
    });
    const answer = await call(wrapped);
    expect(answer.model).toBe('gpt-5-mini');
    expect(answer.usage?.cost).toBe(0.002);
    expect(seen).toEqual([expect.objectContaining({ model: fallbackModel })]);
    expect(cold.cold('gpu', 'qwen3:32b')).toBe(true);
  });

  it('fails saying why when the hub\'s checks refuse the fallback for it', async () => {
    const cold = tracker(SETTING);
    const wrapped = cold.wrap(server(1_000).provider, KEY, { run: 'run_1', aborted: () => false, fallback: () => Promise.resolve({ refused: 'the model policy allows only local models' }) });
    await expect(call(wrapped)).rejects.toThrow(/fallback model can't be used for it: the model policy allows only local models/);
  });
});
