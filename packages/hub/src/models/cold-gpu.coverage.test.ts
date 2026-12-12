/**
 * Cold GPU-pool models, streaming: a stream that finds no GPU worker waits and retries, one that already sent part of
 * its answer fails as it would have, and past the limit the stream goes to the fallback, priced as the fallback. Also
 * the admin's fallback model whether or not the model is cold, and providers that can't answer or stream.
 */
import type { ModelCapability, Provider } from '@aeye/ai';
import type { Chunk, Response } from '@aeye/core';
import { describe, expect, it } from 'vitest';
import { memoryLog } from '../testing.ts';
import { COLD_GPU_MESSAGE, ColdGpuModels, type GpuSetting } from './cold-gpu.ts';

const KEY = { provider: 'gpu', model: 'qwen3:32b' };
const SETTING: GpuSetting = { models: ['qwen3:32b'], waitMs: 60, fallback: 'openai/gpt-5-mini' };
const DONE: Response = { content: 'hi', finishReason: 'stop', model: 'qwen3:32b', usage: { text: { input: 3, output: 2 } } };
const refused = (): Error => Object.assign(new Error('connect ECONNREFUSED 10.0.0.9:11434'), { code: 'ECONNREFUSED' });
const fallbackModel = { provider: 'openai', id: 'gpt-5-mini', name: 'GPT-5 mini', capabilities: new Set<ModelCapability>(), tier: 'efficient', contextWindow: 1, pricing: {} } as const;

function tracker(setting: GpuSetting | undefined, said: string[] = []) {
  const log = memoryLog();
  return { cold: new ColdGpuModels({ setting: () => setting, log: log.log, every: 10, say: (run, message) => { said.push(`${run}: ${message}`); } }), log };
}

/** A streaming provider that fails `fails` times before its first chunk, then streams `text` (or fails mid-stream). */
function streamer(fails: number, options: { midFail?: boolean } = {}) {
  const seen = { calls: 0 };
  const provider: Provider = {
    name: 'gpu', config: {}, checkHealth: () => Promise.resolve(true),
    createStreamer: () => async function* stream(): AsyncGenerator<Chunk, Response> {
      seen.calls += 1;
      await Promise.resolve();
      if (seen.calls <= fails) throw refused();
      yield { content: 'h' };
      if (options.midFail === true) throw refused();
      yield { content: 'i' };
      return DONE;
    },
  };
  return { provider, seen };
}

/** Drain a wrapped provider's stream: its chunks and its response. */
async function drain(provider: Provider): Promise<{ chunks: Chunk[]; response: Response }> {
  const make = provider.createStreamer;
  if (make === undefined) throw new Error('no streamer');
  const chunks: Chunk[] = [];
  const it = make(provider.config)({ messages: [] }, {}, {});
  let item = await it.next();
  while (item.done !== true) { chunks.push(item.value); item = await it.next(); }
  return { chunks, response: item.value };
}

describe('the admin\'s fallback model', () => {
  it('is the fallback whether the model is cold or not, never the model itself, and none when unset', () => {
    expect(tracker(SETTING).cold.fallbackModel('gpu', 'qwen3:32b')).toBe('openai/gpt-5-mini');
    expect(tracker(SETTING).cold.fallbackModel('openai', 'gpt-5-mini')).toBeUndefined();
    expect(tracker({ models: [], waitMs: 1 }).cold.fallbackModel('gpu', 'qwen3:32b')).toBeUndefined();
    expect(tracker(undefined).cold.fallbackModel('gpu', 'qwen3:32b')).toBeUndefined();
    expect(tracker(undefined).cold.isGpu('gpu', 'qwen3:32b')).toBe(false);
    // a bare model id in the list matches any provider
    expect(tracker(SETTING).cold.isGpu('other', 'qwen3:32b')).toBe(true);
  });
});

describe('a stream to a GPU-pool model', () => {
  it('waits for a GPU worker, saying so once, then streams the answer and keeps the model warm', async () => {
    const said: string[] = [];
    const { cold } = tracker({ ...SETTING, waitMs: 10_000 }, said);
    const { provider, seen } = streamer(2);
    const { chunks, response } = await drain(cold.wrap(provider, KEY, { run: 'run_1', aborted: () => false }));
    expect(chunks.map((chunk) => chunk.content).join('')).toBe('hi');
    expect(response).toEqual(DONE);
    expect(seen.calls).toBe(3);
    expect(said).toEqual([`run_1: ${COLD_GPU_MESSAGE}`]);
    expect(cold.cold('gpu', 'qwen3:32b')).toBe(false);
  });

  it('fails as it would have once part of the answer went out, without retrying', async () => {
    const { cold } = tracker(SETTING);
    const { provider, seen } = streamer(0, { midFail: true });
    await expect(drain(cold.wrap(provider, KEY, { run: 'run_1', aborted: () => false }))).rejects.toThrow(/ECONNREFUSED/);
    expect(seen.calls).toBe(1);
  });

  it('stops waiting when the call was aborted', async () => {
    const { cold } = tracker(SETTING);
    const { provider, seen } = streamer(1_000);
    await expect(drain(cold.wrap(provider, KEY, { run: 'run_1', aborted: () => true }))).rejects.toThrow(/ECONNREFUSED/);
    expect(seen.calls).toBe(1);
  });

  it('goes to the fallback past the limit, streaming it and pricing the response as the fallback', async () => {
    const { cold, log } = tracker(SETTING);
    const seen: unknown[] = [];
    const other: Provider = {
      name: 'openai', config: {}, checkHealth: () => Promise.resolve(true),
      createStreamer: () => async function* stream(_request, _context, metadata): AsyncGenerator<Chunk, Response> {
        seen.push(metadata);
        await Promise.resolve();
        yield { content: 'fallback' };
        return { ...DONE, model: 'gpt-5-mini' };
      },
    };
    const wrapped = cold.wrap(streamer(1_000).provider, KEY, {
      run: 'run_1', aborted: () => false, fallback: () => Promise.resolve({ provider: other, model: fallbackModel, price: (usage) => (usage.text?.input ?? 0) / 1000 }),
    });
    const { chunks, response } = await drain(wrapped);
    expect(chunks).toEqual([{ content: 'fallback' }]);
    expect(response.model).toBe('gpt-5-mini');
    expect(response.usage?.cost).toBe(0.003);
    expect(seen).toEqual([expect.objectContaining({ model: fallbackModel })]);
    expect(cold.cold('gpu', 'qwen3:32b')).toBe(true);
    expect(log.records.some((entry) => entry.msg === 'models.gpu.fallback')).toBe(true);
  });

  it('fails past the limit with no fallback set, or a fallback that cannot stream', async () => {
    const { cold } = tracker(SETTING);
    await expect(drain(cold.wrap(streamer(1_000).provider, KEY, { run: 'run_1', aborted: () => false }))).rejects.toThrow(/No GPU worker for gpu\/qwen3:32b started within 0 minutes/);
    const mute: Provider = { name: 'openai', config: {}, checkHealth: () => Promise.resolve(true) };
    const wrapped = cold.wrap(streamer(1_000).provider, KEY, { run: 'run_1', aborted: () => false, fallback: () => Promise.resolve({ provider: mute, model: fallbackModel, price: () => 0 }) });
    await expect(drain(wrapped)).rejects.toThrow(/No GPU worker/);
  });
});

describe('a call past the limit whose fallback cannot answer', () => {
  it('fails with the wait\'s message, and a response without usage is passed through unpriced', async () => {
    const { cold } = tracker(SETTING);
    const gpu: Provider = { name: 'gpu', config: {}, checkHealth: () => Promise.resolve(true), createExecutor: () => () => Promise.reject(refused()) };
    const mute: Provider = { name: 'openai', config: {}, checkHealth: () => Promise.resolve(true) };
    const run = (provider: Provider): Promise<Response> => {
      const make = provider.createExecutor;
      if (make === undefined) throw new Error('no executor');
      return make(provider.config)({ messages: [] }, {});
    };
    await expect(run(cold.wrap(gpu, KEY, { run: 'run_1', aborted: () => false, fallback: () => Promise.resolve({ provider: mute, model: fallbackModel, price: () => 9 }) }))).rejects.toThrow(/No GPU worker/);
    const plain: Provider = { name: 'openai', config: {}, checkHealth: () => Promise.resolve(true), createExecutor: () => () => Promise.resolve({ content: 'ok', finishReason: 'stop', model: 'gpt-5-mini' }) };
    const answer = await run(cold.wrap(gpu, KEY, { run: 'run_1', aborted: () => false, fallback: () => Promise.resolve({ provider: plain, model: fallbackModel, price: () => 9 }) }));
    expect(answer).toEqual({ content: 'ok', finishReason: 'stop', model: 'gpt-5-mini' });
  });

  it('keeps a provider with neither executor nor streamer as it is', () => {
    const { cold } = tracker(SETTING);
    const bare: Provider = { name: 'gpu', config: { a: 1 }, checkHealth: () => Promise.resolve(true) };
    const wrapped = cold.wrap(bare, KEY, { aborted: () => false });
    expect(wrapped.createExecutor).toBeUndefined();
    expect(wrapped.createStreamer).toBeUndefined();
    expect(wrapped.config).toEqual({ a: 1 });
  });
});
