/**
 * Model pools: which instances of one model are a pool, which member a call goes to (fewest in flight times how long a
 * call takes there), backoff and probing after a failure, and calls that move to another member when one fails before
 * answering (chaos: members that drop mid-call, a slow member, a member back after its backoff).
 */
import type { DecisionRequest, Provider } from '@aeye/ai';
import type { Chunk, Request, Response } from '@aeye/core';
import { InstanceName, SystemName, type ProviderModelDecl, type SystemProviderDecl } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { memoryLog } from '../testing.ts';
import { ModelPool, ModelPools, routedProvider, type RouteInput } from './pools.ts';
import { PoolMembers } from './pool-members.ts';
import { RemoteProvider, RemoteProviderError } from './remote.ts';

const OLLAMA = SystemName.parse('ollama');
const BACKOFF = { first: 100, most: 400 };

/** A clock the test moves. */
function clock(): { now: () => number; at: number; advance(ms: number): void } {
  const c = { at: 1_000, now: () => c.at, advance: (ms: number) => { c.at += ms; } };
  return c;
}

function pool(members: readonly string[], at = clock()): ModelPool {
  const p = new ModelPool({ pool: 'ollama/qwen3:8b', system: 'ollama', model: 'qwen3:8b', version: 'sha256:1' }, { log: memoryLog().log, clock: at.now, backoff: BACKOFF });
  p.setMembers(members.map((provider) => ({ provider })));
  return p;
}

const chat = (id: string, version?: string): ProviderModelDecl => ({ id, capabilities: ['chat', 'streaming'], contextWindow: 8192, pricing: { input: 0, output: 0 }, caching: false, ...(version === undefined ? {} : { version }) });
const decl = (name: string, models: ProviderModelDecl[], instance?: string): SystemProviderDecl => ({ name, description: `Ollama on ${name}`, models, ...(instance === undefined ? {} : { instance: InstanceName.parse(instance) }) });
const remote = (system: SystemName, d: SystemProviderDecl): RemoteProvider => new RemoteProvider(system, d, () => undefined);

describe('ModelPools', () => {
  it('pools only instances of one system serving the same model at the same version, chat or decision models only', () => {
    const pools = new ModelPools({ log: memoryLog().log, backoff: BACKOFF });
    const vec: ProviderModelDecl = { id: 'embeddinggemma', capabilities: ['embedding'], contextWindow: 2048, dimensions: 768, pricing: { input: 0, output: 0 }, caching: false };
    const desk = remote(OLLAMA, decl('desk', [chat('qwen3:8b', 'sha256:1'), chat('llama3', 'sha256:a'), vec], 'desk'));
    const gpu = remote(OLLAMA, decl('gpu', [chat('qwen3:8b', 'sha256:1'), chat('llama3', 'sha256:b'), vec], 'gpu'));
    const other = remote(SystemName.parse('vllm'), decl('pod', [chat('qwen3:8b', 'sha256:1')]));
    pools.setProviders({ [desk.name]: desk, [gpu.name]: gpu, [other.name]: other });
    const list = pools.list();
    expect(list.map((p) => [p.pool, p.members.map((m) => m.provider)])).toEqual([['ollama/qwen3:8b', ['ollama/desk', 'ollama/gpu']]]);
    expect(list[0]).toMatchObject({ system: 'ollama', model: 'qwen3:8b', version: 'sha256:1', members: [{ instance: 'desk', about: 'Ollama on desk', state: 'up', inFlight: 0 }, { instance: 'gpu' }] });
    expect(pools.of('ollama/gpu', 'qwen3:8b')?.identity.pool).toBe('ollama/qwen3:8b');
    // different digests are different models; embeddings have their own pool; another system never joins
    expect(pools.of('ollama/desk', 'llama3')).toBeUndefined();
    expect(pools.of('ollama/desk', 'embeddinggemma')).toBeUndefined();
    expect(pools.of('vllm/pod', 'qwen3:8b')).toBeUndefined();
  });

  it('keeps what it measured of a member across a reload, and drops a pool whose second member left', () => {
    const pools = new ModelPools({ log: memoryLog().log, backoff: BACKOFF });
    const desk = remote(OLLAMA, decl('desk', [chat('qwen3:8b', 'sha256:1')]));
    const gpu = remote(OLLAMA, decl('gpu', [chat('qwen3:8b', 'sha256:1')]));
    pools.setProviders({ [desk.name]: desk, [gpu.name]: gpu });
    pools.of('ollama/desk', 'qwen3:8b')?.begin('ollama/desk').ok();
    pools.setProviders({ [desk.name]: desk, [gpu.name]: gpu });
    expect(pools.list()[0]?.members[0]).toMatchObject({ provider: 'ollama/desk', done: 1 });
    pools.setProviders({ [desk.name]: desk });
    expect(pools.list()).toEqual([]);
    expect(pools.of('ollama/desk', 'qwen3:8b')).toBeUndefined();
  });
});

describe('ModelPool.choose', () => {
  it('spreads calls: the member with fewer in flight first', () => {
    const p = pool(['a', 'b']);
    const first = p.choose();
    p.begin(first ?? '');
    const second = p.choose();
    expect(new Set([first, second])).toEqual(new Set(['a', 'b']));
  });

  it('gives a slow member fewer calls: in flight times how long a call takes there', () => {
    const at = clock();
    const p = pool(['fast', 'slow'], at);
    const run = (member: string, ms: number): void => { const lease = p.begin(member); at.advance(ms); lease.ok(); };
    run('fast', 10);
    run('slow', 100);
    // fast with 3 calls in flight (4 × 10) still finishes before slow with none (1 × 100)
    const counts: Record<string, number> = { fast: 0, slow: 0 };
    for (let i = 0; i < 12; i++) { const to = p.choose() ?? ''; counts[to] = (counts[to] ?? 0) + 1; p.begin(to); }
    expect(counts['fast']).toBeGreaterThan(counts['slow'] ?? 0);
    expect(counts['slow']).toBeGreaterThan(0);
  });

  it('backs a failed member off, probes it with one call once its wait is over, and takes it back on success', () => {
    const at = clock();
    const p = pool(['a', 'b'], at);
    p.begin('a').failed(new Error('connection reset'));
    expect(p.status().members[0]).toMatchObject({ state: 'down', failed: 1, until: 1_100, lastError: 'connection reset' });
    expect([p.choose(), p.choose()]).toEqual(['b', 'b']);
    at.advance(100);
    expect(p.choose()).toBe('a');
    const probe = p.begin('a');
    // a probe takes one call at a time
    expect(p.choose()).toBe('b');
    probe.failed(new Error('still down'));
    // the wait doubled
    expect(p.status().members[0]).toMatchObject({ state: 'down', until: 1_300 });
    at.advance(200);
    p.begin(p.choose() ?? '').ok();
    expect(p.status().members[0]).toMatchObject({ state: 'up', done: 1 });
    expect(p.status().members[0]?.lastError).toBeUndefined();
  });

  it('never holds a call: with every member backed off it goes to the one whose wait ends first', () => {
    const at = clock();
    const p = pool(['a', 'b'], at);
    p.begin('a').failed(new Error('x'));
    at.advance(10);
    p.begin('b').failed(new Error('y'));
    expect(p.choose()).toBe('a');
    expect(p.choose(new Set(['a']))).toBe('b');
    expect(p.choose(new Set(['a', 'b']))).toBeUndefined();
  });

  it('caps the backoff at its most', () => {
    const at = clock();
    const p = pool(['a'], at);
    // each failure is a probe after the last wait (a failure while already backed off doesn't back it off again)
    for (let i = 0; i < 6; i++) { at.advance(1_000); p.choose(); p.begin('a').failed(new Error('down')); }
    expect(p.status().members[0]?.until).toBe(7_000 + 400);
  });

  it('counts a failure of a call already running when its member was backed off, without backing it off again', () => {
    const at = clock();
    const p = pool(['a', 'b'], at);
    const [one, two] = [p.begin('a'), p.begin('a')];
    one.failed(new Error('first'));
    two.failed(new Error('second'));
    expect(p.status().members[0]).toMatchObject({ state: 'down', failed: 2, until: 1_100, lastError: 'second', inFlight: 0 });
  });
});

/** A fake member: streams `words`, failing as `fail` says (before any chunk, or after the first). */
interface FakeOptions { fail?: 'before' | 'after' | 'request'; delay?: number }
function fake(name: string, calls: string[], options: () => FakeOptions = () => ({})): Provider {
  const answer = async function* (): AsyncGenerator<Chunk, Response> {
    calls.push(name);
    const o = options();
    if (o.delay !== undefined) await new Promise((resolve) => setTimeout(resolve, o.delay));
    if (o.fail === 'request') throw new RemoteProviderError(`${name}: bad request`, 'model');
    if (o.fail === 'before') throw new RemoteProviderError(`${name} is not connected`, 'provider');
    yield { content: `from ${name}` };
    if (o.fail === 'after') throw new Error(`${name} dropped mid-answer`);
    yield { finishReason: 'stop' };
    return { content: `from ${name}`, finishReason: 'stop', model: 'qwen3:8b' };
  };
  return {
    name, config: {}, checkHealth: () => Promise.resolve(true),
    createStreamer: () => answer,
    createExecutor: () => async () => { const g = answer(); let n = await g.next(); while (n.done !== true) n = await g.next(); return n.value; },
    decide: async (request: DecisionRequest) => { const g = answer(); await g.next(); return { answers: {}, model: typeof request.model === 'string' ? request.model : 'm' }; },
  };
}

const REQUEST: Request = { messages: [{ role: 'user', content: 'hi' }] };

async function stream(provider: Provider): Promise<string> {
  let text = '';
  const s = provider.createStreamer?.()(REQUEST, {}, {});
  if (s === undefined) throw new Error('no streamer');
  for await (const chunk of s) text += chunk.content ?? '';
  return text;
}

function route(p: ModelPool, providers: Record<string, Provider>, first: string, extra: Partial<RouteInput> = {}): { input: RouteInput; moves: string[] } {
  const moves: string[] = [];
  return { moves, input: { pool: p, first, provider: (key) => providers[key], moved: (to) => { moves.push(to); }, log: memoryLog().log, aborted: () => false, ...extra } };
}

describe('routedProvider', () => {
  it('moves a call that fails before answering to another member, and says so', async () => {
    const calls: string[] = [];
    const p = pool(['a', 'b']);
    const providers = { a: fake('a', calls, () => ({ fail: 'before' })), b: fake('b', calls) };
    const { input, moves } = route(p, providers, 'a');
    expect(await stream(routedProvider(input))).toBe('from b');
    expect(calls).toEqual(['a', 'b']);
    expect(moves).toEqual(['b']);
    expect(p.status().members.map((m) => [m.provider, m.state, m.inFlight])).toEqual([['a', 'down', 0], ['b', 'up', 0]]);
  });

  it("can't move a call that already streamed part of its answer: it fails, and the member is backed off", async () => {
    const calls: string[] = [];
    const p = pool(['a', 'b']);
    const { input, moves } = route(p, { a: fake('a', calls, () => ({ fail: 'after' })), b: fake('b', calls) }, 'a');
    await expect(stream(routedProvider(input))).rejects.toThrow('a dropped mid-answer');
    expect(calls).toEqual(['a']);
    expect(moves).toEqual([]);
    expect(p.status().members[0]).toMatchObject({ state: 'down', inFlight: 0 });
  });

  it("doesn't count the request's own fault or a caller's stop against a member, nor move the call", async () => {
    const calls: string[] = [];
    const p = pool(['a', 'b']);
    const { input } = route(p, { a: fake('a', calls, () => ({ fail: 'request' })), b: fake('b', calls) }, 'a');
    await expect(stream(routedProvider(input))).rejects.toThrow('bad request');
    const stopped = route(p, { a: fake('a', calls, () => ({ fail: 'before' })), b: fake('b', calls) }, 'a', { aborted: () => true });
    await expect(stream(routedProvider(stopped.input))).rejects.toThrow('not connected');
    expect(calls).toEqual(['a', 'a']);
    expect(p.status().members.every((m) => m.state === 'up' && m.failed === 0 && m.inFlight === 0)).toBe(true);
  });

  it('fails with the last error when every member fails', async () => {
    const calls: string[] = [];
    const p = pool(['a', 'b']);
    const { input } = route(p, { a: fake('a', calls, () => ({ fail: 'before' })), b: fake('b', calls, () => ({ fail: 'before' })) }, 'a');
    await expect(stream(routedProvider(input))).rejects.toThrow('b is not connected');
    expect(calls).toEqual(['a', 'b']);
  });

  it('moves calls answered whole (not streamed) and decisions too', async () => {
    const calls: string[] = [];
    const p = pool(['a', 'b']);
    const providers = { a: fake('a', calls, () => ({ fail: 'before' })), b: fake('b', calls) };
    const executor = routedProvider(route(p, providers, 'a').input).createExecutor?.();
    expect((await executor?.(REQUEST, {}, {}))?.content).toBe('from b');
    const at = clock();
    const q = pool(['a', 'b'], at);
    const decided = await routedProvider(route(q, providers, 'a').input).decide?.({ input: 'x', questions: {}, model: 'judge' }, {});
    expect(decided?.model).toBe('judge');
    expect(calls).toEqual(['a', 'b', 'a', 'b']);
  });

  it('chaos: under random drops and a slow member, every call answers or fails only after every member failed, and nothing stays in flight', async () => {
    let seed = 7;
    const random = (): number => { seed = (seed * 16_807) % 2_147_483_647; return seed / 2_147_483_647; };
    const calls: string[] = [];
    const p = new ModelPool({ pool: 'ollama/qwen3:8b', system: 'ollama', model: 'qwen3:8b' }, { log: memoryLog().log, backoff: { first: 1, most: 4 } });
    p.setMembers([{ provider: 'a' }, { provider: 'b' }, { provider: 'slow' }]);
    const drop = (): FakeOptions => { const r = random(); return r < 0.2 ? { fail: 'before' } : r < 0.25 ? { fail: 'after' } : {}; };
    const providers = { a: fake('a', calls, drop), b: fake('b', calls, drop), slow: fake('slow', calls, () => ({ ...drop(), delay: 5 })) };
    const results: Array<PromiseSettledResult<string>> = [];
    // six waves of ten calls at once, so what is measured of each member steers the later waves
    for (let wave = 0; wave < 6; wave++) {
      results.push(...await Promise.allSettled(Array.from({ length: 10 }, async () => {
        const first = p.choose() ?? 'a';
        return stream(routedProvider(route(p, providers, first).input));
      })));
    }
    const answered = results.filter((r) => r.status === 'fulfilled');
    expect(answered.length).toBeGreaterThan(40);
    for (const r of results) {
      if (r.status === 'rejected') expect(String(r.reason)).toMatch(/not connected|dropped mid-answer/);
    }
    expect(p.status().members.every((m) => m.inFlight === 0)).toBe(true);
    // every member took calls, the slow one fewest
    const count = (name: string): number => calls.filter((c) => c === name).length;
    expect(count('a')).toBeGreaterThan(0);
    expect(count('slow')).toBeLessThan(Math.max(count('a'), count('b')));
  });
});

describe('pool member health', () => {
  it('reports a member down after three failures in a row, once, and recovered when it takes work again', () => {
    let now = 1_000;
    const heard: unknown[] = [];
    const members = new PoolMembers<{ provider: string }>({ first: 100, most: 1_000 }, () => now, (health) => { heard.push(health); });
    members.set([{ provider: 'a' }]);
    const a = members.get('a');
    if (a === undefined) throw new Error('no member');
    members.failed(a, 'refused');
    members.failed(a, 'refused');
    expect(heard).toEqual([]);
    members.failed(a, 'refused');
    members.failed(a, 'refused');
    expect(heard).toEqual([{ kind: 'down', provider: 'a', error: 'refused', until: 1_400 }]);
    now = 61_000;
    members.succeeded(a, 1, 10);
    expect(heard[1]).toEqual({ kind: 'recovered', provider: 'a', downFor: 60_000 });
    // one failure after recovering isn't down
    members.failed(a, 'refused');
    expect(heard).toHaveLength(2);
  });
});
