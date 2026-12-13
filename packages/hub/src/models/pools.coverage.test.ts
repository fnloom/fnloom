/**
 * Model pools, the edges: what a pool says of its members, leases on a member that left or ended twice, a lease
 * begun at choosing used for the first attempt, members that aren't set up or can't stream, answer or decide (the call
 * moves on), a caller that stops reading mid-stream (the member's stream is closed and the call stops counting), and
 * the first member's zero data retention rules carried over.
 */
import type { DecisionRequest, Provider } from '@aeye/ai';
import type { Chunk, Request, Response } from '@aeye/core';
import { describe, expect, it } from 'vitest';
import { memoryLog } from '../testing.ts';
import { ModelPool, routedProvider, type RouteInput } from './pools.ts';

const REQUEST: Request = { messages: [{ role: 'user', content: 'hi' }] };
const DONE: Response = { content: 'ok', finishReason: 'stop', model: 'qwen3:8b' };

function pool(members: readonly string[]): ModelPool {
  const p = new ModelPool({ pool: 'ollama/qwen3:8b', system: 'ollama', model: 'qwen3:8b' }, { log: memoryLog().log, clock: () => 1_000, backoff: { first: 100, most: 400 } });
  p.setMembers(members.map((provider) => ({ provider })));
  return p;
}

function route(p: ModelPool, providers: Record<string, Provider | undefined>, first: string, extra: Partial<RouteInput> = {}): { input: RouteInput; moves: string[] } {
  const moves: string[] = [];
  return { moves, input: { pool: p, first, provider: (key) => providers[key], moved: (to) => { moves.push(to); }, log: memoryLog().log, aborted: () => false, ...extra } };
}

/** A member with only some abilities. */
function member(name: string, abilities: { stream?: boolean; answer?: boolean; decide?: boolean }, seen: { closed?: boolean } = {}): Provider {
  return {
    name, config: { name }, checkHealth: () => Promise.resolve(true),
    ...(abilities.stream === true ? {
      createStreamer: () => async function* stream(): AsyncGenerator<Chunk, Response> {
        try {
          yield { content: `${name}-1` };
          yield { content: `${name}-2` };
          return DONE;
        } finally {
          seen.closed = true;
        }
      },
    } : {}),
    ...(abilities.answer === true ? { createExecutor: () => () => Promise.resolve({ ...DONE, content: `from ${name}` }) } : {}),
    ...(abilities.decide === true ? { decide: (request: DecisionRequest) => Promise.resolve({ answers: {}, model: `${name}:${typeof request.model === 'string' ? request.model : 'm'}` }) } : {}),
  };
}

describe('a model pool', () => {
  it('lists its members\' providers and knows which it has', () => {
    const p = pool(['a', 'b']);
    expect(p.providers()).toEqual(['a', 'b']);
    expect(p.has('a')).toBe(true);
    expect(p.has('c')).toBe(false);
  });

  it('gives a lease on a member that left that counts nothing, and ends a lease once', () => {
    const p = pool(['a']);
    const gone = p.begin('zzz');
    gone.ok();
    gone.failed(new Error('x'));
    gone.release();
    expect(p.status().members).toEqual([expect.objectContaining({ provider: 'a', inFlight: 0, failed: 0 })]);
    const lease = p.begin('a');
    expect(p.status().members[0]?.inFlight).toBe(1);
    lease.ok();
    // a second end changes nothing
    lease.failed(new Error('late'));
    expect(p.status().members[0]).toMatchObject({ inFlight: 0, failed: 0, state: 'up' });
  });
});

describe('routedProvider', () => {
  it('moves on from a member that is not set up now and one that can\'t stream, using the lease begun at choosing', async () => {
    const p = pool(['a', 'b', 'c']);
    const providers: Record<string, Provider | undefined> = { a: undefined, b: member('b', { answer: true }), c: member('c', { stream: true }) };
    // the first member is not set up: there is nothing to build the provider from
    expect(() => routedProvider(route(p, providers, 'a').input)).toThrow(/a is not set up now/);
    // it was when the provider was built, and has gone when the call reaches it
    let builds = 0;
    const lease = p.begin('a');
    const { input, moves } = route(p, providers, 'a', { lease });
    const streamer = routedProvider({ ...input, provider: (key) => (key === 'a' && builds++ === 0 ? member('a', { stream: true }) : providers[key]) }).createStreamer?.({});
    if (streamer === undefined) throw new Error('no streamer');
    const text: string[] = [];
    for await (const chunk of streamer(REQUEST, {}, {})) text.push(chunk.content ?? '');
    expect(text).toEqual(['c-1', 'c-2']);
    expect(moves).toEqual(['b', 'c']);
    // the lease begun at choosing was the first attempt's: nothing stays in flight
    expect(p.status().members.map((m) => [m.provider, m.inFlight, m.state])).toEqual([['a', 0, 'down'], ['b', 0, 'down'], ['c', 0, 'up']]);
  });

  it('moves a whole answer on from a member that can\'t answer, and a decision from one that can\'t decide', async () => {
    const p = pool(['a', 'b']);
    const providers = { a: member('a', { stream: true }), b: member('b', { answer: true, decide: true }) };
    const both = { a: { ...member('a', { answer: true, decide: true }), createExecutor: undefined, decide: undefined }, b: providers.b };
    // built over a first member with an executor and decisions, whose calls then find it without them
    const first = member('a', { answer: true, decide: true });
    let built = false;
    const { input, moves } = route(p, both, 'a');
    const routed = routedProvider({ ...input, provider: (key) => { if (key === 'a' && !built) { built = true; return first; } return input.provider(key); } });
    expect((await routed.createExecutor?.({})(REQUEST, {}, {}))?.content).toBe('from b');
    expect(moves).toEqual(['b']);
    const q = pool(['a', 'b']);
    let once = false;
    const d = route(q, both, 'a');
    const decider = routedProvider({ ...d.input, provider: (key) => { if (key === 'a' && !once) { once = true; return first; } return d.input.provider(key); } });
    expect((await decider.decide?.({ input: 'x', questions: {}, model: 'judge' }, {}))?.model).toBe('b:judge');
    expect(d.moves).toEqual(['b']);
  });

  it('closes the member\'s stream and stops counting the call when the caller stops reading', async () => {
    const p = pool(['a', 'b']);
    const seen: { closed?: boolean } = {};
    const { input } = route(p, { a: member('a', { stream: true }, seen), b: member('b', { stream: true }) }, 'a');
    const streamer = routedProvider(input).createStreamer?.({});
    if (streamer === undefined) throw new Error('no streamer');
    const chunks = streamer(REQUEST, {}, {});
    expect((await chunks.next()).value).toEqual({ content: 'a-1' });
    expect(p.status().members[0]?.inFlight).toBe(1);
    await chunks.return(DONE);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(seen.closed).toBe(true);
    expect(p.status().members[0]).toMatchObject({ inFlight: 0, failed: 0, state: 'up' });
  });

  it('carries the first member\'s priority and zero data retention rules', async () => {
    const p = pool(['a']);
    const first: Provider = {
      ...member('a', { stream: true }), priority: 3,
      requiresZDR() { return this.name === 'a'; },
      zdrRefusal() { return `${this.name} keeps data`; },
    };
    const routed = routedProvider(route(p, { a: first }, 'a').input);
    expect(routed.priority).toBe(3);
    expect(routed.requiresZDR?.()).toBe(true);
    expect(routed.zdrRefusal?.({ provider: 'a', id: 'm', name: 'm', capabilities: new Set(), tier: 'efficient', pricing: {}, contextWindow: 1 })).toBe('a keeps data');
    expect(routed.createExecutor).toBeUndefined();
    expect(routed.config).toEqual({ name: 'a' });
    await expect(routed.checkHealth({})).resolves.toBe(true);
    expect(routed.decide).toBeUndefined();
  });
});

