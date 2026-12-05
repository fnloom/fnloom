/**
 * Model pools through the hub's AI: two Ollama instances serving one model (the same id and digest), each a system
 * provider over its own link, share a chat load, and a call moves to the other instance when one fails or disconnects,
 * recorded as a `ModelCall` of the instance that answered; the one that failed comes back after its backoff.
 */
import type { Providers } from '@aeye/ai';
import { limiter } from '@ayepi/rate';
import { InstanceName, SystemName, type SystemProviderDecl } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { AeyeLlm, createHubAi, HubAiHooks } from '../execution/ai.ts';
import { InteractionRecorder } from '../execution/interactions.ts';
import { HubLedger } from '../execution/ledger.ts';
import { LedgerSpend } from '../execution/spend.ts';
import { linkServer, testSettings, TestSystem } from '../execution/testing.ts';
import type { SystemConnection } from '../link/index.ts';
import { StoreModelCallLog } from '../metrics/calls.ts';
import { memoryLog, RecordingBus, testStore } from '../testing.ts';
import { ModelPools } from './pools.ts';
import { RemoteProvider } from './remote.ts';

const OLLAMA = SystemName.parse('ollama');
const DIGEST = 'sha256:5f0a1f';

/** One Ollama instance's provider: the same model at the same digest on both. */
const instance = (name: string): SystemProviderDecl => ({
  name, description: `Ollama on ${name}`, instance: InstanceName.parse(name),
  models: [
    { id: 'qwen3:8b', version: DIGEST, capabilities: ['chat', 'streaming'], contextWindow: 8192, pricing: { input: 0, output: 0 }, caching: false },
    { id: 'judge', version: DIGEST, capabilities: ['decision'], contextWindow: 8192, pricing: { input: 0, output: 0 }, caching: false },
  ],
});

/** A connected instance whose chats answer after `delay` ms, naming itself. */
function connected(name: string, delay: { ms: number }): { system: TestSystem; link: { on: boolean }; connection: () => SystemConnection | undefined } {
  const hub = linkServer();
  const system = new TestSystem('ollama', hub);
  system.behaviour.providerChat = async function* chat() {
    await new Promise((resolve) => setTimeout(resolve, delay.ms));
    yield { type: 'chunk', chunk: { content: `from ${name}` } };
    yield { type: 'chunk', chunk: { finishReason: 'stop' } };
    yield { type: 'done', usage: { input: 10, output: 2 } };
  };
  const link = { on: true };
  const connection = system.connection(hub);
  return { system, link, connection: () => (link.on ? connection : undefined) };
}

async function rig() {
  const store = await testStore();
  const { log } = memoryLog();
  let n = 0;
  // the pools measure calls by the real clock, moved on by `time.at` to pass a backoff
  const time = { at: 0 };
  const base = { store, bus: new RecordingBus(), clock: () => 10_000 + time.at, random: () => `${++n}`, settings: testSettings(), log };
  const calls = new StoreModelCallLog({ store, clock: base.clock, log, random: base.random });
  const hooks = new HubAiHooks({
    ...base, ledger: new HubLedger(base, new LedgerSpend(store)), recorder: new InteractionRecorder(base), calls,
    costs: { addCost: () => Promise.resolve(), addTokens: () => Promise.resolve() }, modelLimit: limiter({ limit: 1_000, window: 60_000 }),
  });
  const delays = { desk: { ms: 15 }, gpu: { ms: 15 } };
  const desk = connected('desk', delays.desk);
  const gpu = connected('gpu', delays.gpu);
  const deskProvider = new RemoteProvider(OLLAMA, instance('desk'), desk.connection);
  const gpuProvider = new RemoteProvider(OLLAMA, instance('gpu'), gpu.connection);
  const providers: Providers = { [deskProvider.name]: deskProvider, [gpuProvider.name]: gpuProvider };
  const pools = new ModelPools({ log, clock: () => Date.now() + time.at, backoff: { first: 2_000, most: 60_000 } });
  pools.setProviders(providers);
  const models = [...await deskProvider.listModels(), ...await gpuProvider.listModels()];
  const ai = createHubAi({ providers, hooks, log, models, pools });
  /** A chat as a role pinned to the desk instance asks for it. */
  const ask = async (): Promise<string> => (await ai.chat.get({ messages: [{ role: 'user', content: 'hi' }] }, { metadata: { model: 'qwen3:8b', provider: 'ollama/desk' } })).content;
  const recorded = async (): Promise<Array<{ provider: string; status: string }>> => (await store.table('modelCalls').find({ limit: 100 })).items.map((c) => ({ provider: c.provider, status: c.status }));
  return { ai, engine: new AeyeLlm(ai), desk, gpu, delays, pools, time, ask, recorded };
}

describe('model pools in the hub', () => {
  it('two Ollama instances of one model share a chat load', async () => {
    const { desk, gpu, ask, recorded, pools } = await rig();
    const answers = await Promise.all(Array.from({ length: 8 }, () => ask()));
    expect(answers.filter((a) => a === 'from desk').length).toBeGreaterThan(0);
    expect(answers.filter((a) => a === 'from gpu').length).toBeGreaterThan(0);
    expect(desk.system.chats.length + gpu.system.chats.length).toBe(8);
    // each call is recorded as the instance that answered it
    const calls = await recorded();
    expect(calls.filter((c) => c.provider === 'ollama/gpu')).toHaveLength(gpu.system.chats.length);
    expect(calls.every((c) => c.status === 'done')).toBe(true);
    expect(pools.list().find((p) => p.pool === 'ollama/qwen3:8b')?.members.map((m) => [m.provider, m.inFlight])).toEqual([['ollama/desk', 0], ['ollama/gpu', 0]]);
  });

  it('a slow instance gets fewer calls', async () => {
    const { desk, gpu, delays, ask } = await rig();
    delays.desk.ms = 80;
    delays.gpu.ms = 5;
    // measure each once, then a steady load
    await Promise.all([ask(), ask()]);
    for (let i = 0; i < 4; i++) await Promise.all([ask(), ask(), ask()]);
    expect(gpu.system.chats.length).toBeGreaterThan(desk.system.chats.length);
  });

  it('fails over: an instance that errors or disconnects is backed off, its calls answered by the other, and it comes back after its backoff', async () => {
    const { desk, ask, recorded, pools, time } = await rig();
    desk.system.behaviour.providerChat = async function* broken() { yield { type: 'error', message: 'model runner crashed', kind: 'provider' }; };
    const answers = await Promise.all(Array.from({ length: 4 }, () => ask()));
    expect(answers).toEqual(['from gpu', 'from gpu', 'from gpu', 'from gpu']);
    expect(pools.list().find((p) => p.pool === 'ollama/qwen3:8b')?.members[0]).toMatchObject({ provider: 'ollama/desk', state: 'down', lastError: 'ollama/desk: model runner crashed' });
    // a call that moved names the instance that answered
    expect((await recorded()).every((c) => c.provider === 'ollama/gpu' && c.status === 'done')).toBe(true);

    // while backed off, desk takes nothing
    const before = desk.system.chats.length;
    await ask();
    expect(desk.system.chats.length).toBe(before);

    // the desk Ollama is fixed but its system dropped off the link: the probe after the backoff fails, the call moves
    desk.system.behaviour.providerChat = async function* again() { yield { type: 'chunk', chunk: { content: 'from desk' } }; yield { type: 'chunk', chunk: { finishReason: 'stop' } }; yield { type: 'done', usage: { input: 10, output: 2 } }; };
    desk.link.on = false;
    time.at += 2_000;
    expect(await ask()).toBe('from gpu');
    expect(pools.list().find((p) => p.pool === 'ollama/qwen3:8b')?.members[0]).toMatchObject({ state: 'down', failed: 3, lastError: 'ollama is not connected' });

    // it reconnects; after its (doubled) backoff one probe call goes to it, and it is back
    desk.link.on = true;
    time.at += 4_000;
    expect(await ask()).toBe('from desk');
    expect(pools.list().find((p) => p.pool === 'ollama/qwen3:8b')?.members[0]).toMatchObject({ state: 'up' });
  });

  it('decisions fail over too', async () => {
    const { engine, desk, gpu, recorded } = await rig();
    desk.system.behaviour.providerDecide = () => { throw new Error('desk decider is down'); };
    const answer = await engine.decide({ input: 'Is it raining?', questions: { rain: { type: 'predicate', instructions: 'Is it raining?' } }, metadata: { model: 'judge', provider: 'ollama/desk' } }, { purpose: 'test' });
    expect(answer.answers).toHaveProperty('rain');
    expect(desk.system.decisions).toHaveLength(1);
    expect(await recorded()).toEqual([{ provider: 'ollama/gpu', status: 'done' }]);
    expect(gpu.system.decisions).toHaveLength(1);
  });
});
