/**
 * The embedding pool's scheduler: results back in order and exactly once, batches within each instance's limits,
 * work spread by measured speed, failover with back-off and probing, queries ahead of bulk work, and nothing lost or
 * doubled under random failures.
 */
import { QualifiedName, type EmbedInput, type EmbedTask } from '@fnloom/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { memoryLog } from '../testing.ts';
import type { EmbedLane } from './batch.ts';
import { EmbedPool, PoolPause, type PoolMember } from './pool.ts';

const NAME = QualifiedName.parse('ollama/embeddinggemma:latest');

/** A vector that says which input it was for. */
const vectorOf = (input: EmbedInput, task: EmbedTask): number[] => [typeof input === 'string' ? Number(input.replace(/\D/g, '') || '0') : -1, task === 'query' ? 1 : 0];

/** A batch an instance was given. */
interface Call { readonly provider: string; readonly inputs: readonly EmbedInput[]; readonly lane: EmbedLane; readonly task: EmbedTask }

/** A fake instance: answers after `delay` ms (real timers), fails while `fail` says so. */
function member(provider: string, options: { maxBatch?: number; concurrency?: number; maxBatchTokens?: number; delay?: number; fail?: (call: Call) => boolean } = {}, calls: Call[] = []): PoolMember & { calls: Call[] } {
  return {
    provider, maxBatch: options.maxBatch ?? 8, concurrency: options.concurrency ?? 1, ...(options.maxBatchTokens === undefined ? {} : { maxBatchTokens: options.maxBatchTokens }), calls,
    async embed(inputs, lane, task) {
      const call = { provider, inputs, lane, task };
      calls.push(call);
      await new Promise((resolve) => setTimeout(resolve, options.delay ?? 1));
      if (options.fail?.(call) === true) { throw new Error(`${provider} is down`); }
      return inputs.map((input) => vectorOf(input, task));
    },
  };
}

/** A call to a first-come server, with how many texts were already there (running or queued) when it came. */
interface FifoCall extends Call { readonly ahead: number }

/**
 * A fake instance that serves calls one after another in the order they came, as Ollama and most providers do: a
 * call takes `perText` ms a text, after every call that came before it.
 */
function fifoServer(provider: string, options: { maxBatch: number; concurrency: number; perText: number }): PoolMember & { calls: FifoCall[]; mostBackground: number } {
  let queue: Promise<unknown> = Promise.resolve();
  let pending = 0;
  let background = 0;
  const calls: FifoCall[] = [];
  const server = {
    provider, maxBatch: options.maxBatch, concurrency: options.concurrency, calls, mostBackground: 0,
    async embed(inputs: readonly EmbedInput[], lane: EmbedLane, task: EmbedTask) {
      calls.push({ provider, inputs, lane, task, ahead: pending });
      pending += inputs.length;
      if (lane === 'background') { background += 1; server.mostBackground = Math.max(server.mostBackground, background); }
      const mine = queue.then(() => new Promise((resolve) => setTimeout(resolve, inputs.length * options.perText)));
      queue = mine;
      try { await mine; } finally {
        pending -= inputs.length;
        if (lane === 'background') { background -= 1; }
      }
      return inputs.map((input) => vectorOf(input, task));
    },
  };
  return server;
}

function pool(attempts = 3, backoff = { first: 5, most: 20 }): EmbedPool {
  return new EmbedPool({ name: NAME, log: memoryLog().log, backoff, attempts });
}

/** Every fifth request is a person's. */
const laneOf = (r: number): EmbedLane => (r % 5 === 0 ? 'chat' : 'background');

const texts = (n: number, from = 0): string[] => Array.from({ length: n }, (_, i) => `t${from + i}`);

afterEach(() => { vi.useRealTimers(); });

describe('EmbedPool', () => {
  it('answers each request in input order, split into batches no bigger than an instance takes', async () => {
    const p = pool();
    const a = member('ollama/a', { maxBatch: 3 });
    p.setMembers([a]);
    const out = await p.embed(texts(10), { lane: 'background', task: 'document' });
    expect(out.map((v) => v[0])).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(Math.max(...a.calls.map((c) => c.inputs.length))).toBeLessThanOrEqual(3);
  });

  it('keeps a batch within the token limit and never mixes tasks', async () => {
    const p = pool();
    const a = member('ollama/a', { maxBatch: 50, maxBatchTokens: 10 });
    p.setMembers([a]);
    const long = ['x'.repeat(40), 'y'.repeat(40), 'z'.repeat(40)];
    const [docs, query] = await Promise.all([p.embed(long, { lane: 'background', task: 'document' }), p.embed(['q7'], { lane: 'background', task: 'query' })]);
    expect(docs).toHaveLength(3);
    expect(query[0]).toEqual([7, 1]);
    for (const call of a.calls) { expect(new Set(call.inputs.map((i) => (i === 'q7' ? 'query' : 'document'))).size).toBe(1); }
    // two 10-token inputs are over a 10-token limit, so they go one by one
    expect(a.calls.filter((c) => c.task === 'document').every((c) => c.inputs.length === 1)).toBe(true);
  });

  it('coalesces small requests that queue while the instance is busy', async () => {
    const p = pool();
    const a = member('ollama/a', { maxBatch: 16, delay: 20 });
    p.setMembers([a]);
    const all = await Promise.all(texts(9).map((t) => p.embed([t], { lane: 'background', task: 'document' })));
    expect(all.map((v) => v[0]?.[0])).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    // the first goes alone at once, the eight queued behind it go together
    expect(a.calls.length).toBeLessThanOrEqual(3);
  });

  it('spreads bulk work over the instances, more to the faster one', async () => {
    const p = pool();
    const fast = member('ollama/fast', { maxBatch: 4, delay: 1 });
    const slow = member('ollama/slow', { maxBatch: 4, delay: 80 });
    p.setMembers([fast, slow]);
    // a first round so both are measured
    await p.embed(texts(8), { lane: 'background', task: 'document' });
    await Promise.all(Array.from({ length: 20 }, (_, i) => p.embed(texts(4, i * 4), { lane: 'background', task: 'document' })));
    const count = (m: { calls: Call[] }): number => m.calls.reduce((n, c) => n + c.inputs.length, 0);
    expect(count(fast) + count(slow)).toBe(88);
    expect(count(slow)).toBeGreaterThan(0);
    expect(count(fast)).toBeGreaterThan(count(slow) * 2);
    const status = p.status();
    expect(status.members.map((m) => m.done).reduce((a, b) => a + b, 0)).toBe(88);
    expect(status.members.every((m) => m.throughput !== undefined)).toBe(true);
  });

  it('runs queries before queued bulk work, in the express slot beside a running batch', async () => {
    const p = pool();
    const a = member('ollama/a', { maxBatch: 4, delay: 15, concurrency: 1 });
    p.setMembers([a]);
    const bulk = p.embed(texts(40), { lane: 'background', task: 'document' });
    await new Promise((resolve) => setTimeout(resolve, 2));
    const started = Date.now();
    const query = await p.embed(['q5'], { lane: 'chat', task: 'query' });
    const waited = Date.now() - started;
    expect(query[0]).toEqual([5, 1]);
    // it didn't wait for ten bulk batches (150 ms): it ran beside the first
    expect(waited).toBeLessThan(80);
    const index = a.calls.findIndex((c) => c.lane === 'chat');
    expect(index).toBe(1);
    expect((await bulk)).toHaveLength(40);
  });

  it('serves the lanes in order: a chat message\'s query, then other chat-time work, then background', async () => {
    const p = pool();
    const a = member('ollama/a', { maxBatch: 1, delay: 5, concurrency: 1 });
    p.setMembers([a]);
    // the background batch takes the slot, chat-work its express slot, chat one more; the rest queue behind them
    const done = Promise.all([
      p.embed(['b1', 'b2'], { lane: 'background', task: 'document' }),
      p.embed(['w3', 'w4'], { lane: 'chat-work', task: 'query' }),
      p.embed(['c5', 'c6'], { lane: 'chat', task: 'query' }),
    ]);
    expect(p.status().queued).toEqual({ chat: 1, 'chat-work': 1, background: 1 });
    await done;
    // as slots free, the lanes go highest first
    expect(a.calls.map((c) => c.inputs[0])).toEqual(['b1', 'w3', 'c5', 'c6', 'w4', 'b2']);
  });

  it('moves a failed batch to another instance, backs the failing one off, and takes it back after a good probe', async () => {
    const p = pool(3, { first: 300, most: 600 });
    let broken = true;
    const bad = member('ollama/bad', { maxBatch: 4, fail: () => broken });
    const good = member('ollama/good', { maxBatch: 4, delay: 3 });
    p.setMembers([bad, good]);
    const out = await p.embed(texts(12), { lane: 'background', task: 'document' });
    expect(out.map((v) => v[0])).toEqual(texts(12).map((_, i) => i));
    const status = p.status().members.find((m) => m.provider === 'ollama/bad');
    expect(status?.state).toBe('down');
    expect(status?.failed).toBeGreaterThanOrEqual(1);
    expect(status?.lastError).toContain('down');
    broken = false;
    await new Promise((resolve) => setTimeout(resolve, 320));
    await p.embed(texts(40), { lane: 'background', task: 'document' });
    expect(p.status().members.find((m) => m.provider === 'ollama/bad')?.state).toBe('up');
    expect(bad.calls.filter((c) => c.inputs.length <= 4).length).toBeGreaterThan(1);
  });

  it('rejects a request whose input failed on every try, and keeps going after', async () => {
    const p = pool(2, { first: 1, most: 2 });
    const a = member('ollama/a', { fail: (call) => call.inputs.includes('t1') });
    p.setMembers([a]);
    await expect(p.embed(['t1'], { lane: 'background', task: 'document' })).rejects.toThrow('down');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await p.embed(['t2'], { lane: 'background', task: 'document' })).toEqual([[2, 0]]);
  });

  it('waits while every instance is backed off and resumes when one comes back', async () => {
    const p = pool(10, { first: 20, most: 20 });
    let fails = 1;
    const a = member('ollama/a', { fail: () => fails-- > 0 });
    p.setMembers([a]);
    const out = await p.embed(['t3'], { lane: 'background', task: 'document' });
    expect(out).toEqual([[3, 0]]);
    expect(a.calls).toHaveLength(2);
  });

  it('rejects at once with no instance, and rejects what waits when the last one leaves', async () => {
    const p = pool();
    await expect(p.embed(['t1'], { lane: 'chat', task: 'query' })).rejects.toThrow('no instance');
    const a = member('ollama/a', { fail: () => true });
    p.setMembers([a]);
    const waiting = p.embed(['t1', 't2'], { lane: 'background', task: 'document' });
    await new Promise((resolve) => setTimeout(resolve, 3));
    p.setMembers([]);
    await expect(waiting).rejects.toThrow('no instance');
  });

  it('drops a cancelled request from the queue', async () => {
    const p = pool();
    const a = member('ollama/a', { maxBatch: 2, delay: 10 });
    p.setMembers([a]);
    const keep = p.embed(texts(2), { lane: 'background', task: 'document' });
    const abort = new AbortController();
    const dropped = p.embed(texts(6, 10), { lane: 'background', task: 'document', signal: abort.signal });
    abort.abort();
    await expect(dropped).rejects.toThrow('cancelled');
    await keep;
    expect(p.status().queued.background).toBe(0);
    expect(a.calls.flatMap((c) => c.inputs)).not.toContain('t15');
  });

  it('loses and doubles nothing under random failures across three instances', async () => {
    let seed = 7;
    const random = (): number => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed / 2_147_483_648; };
    const p = pool(50, { first: 1, most: 4 });
    const members = ['a', 'b', 'c'].map((name, i) => member(`ollama/${name}`, { maxBatch: 3 + i, concurrency: 1 + (i % 2), delay: 1 + i, fail: () => random() < 0.3 }));
    p.setMembers(members);
    const requests = Array.from({ length: 60 }, (_, r) => ({ r, inputs: texts(1 + (r % 7), r * 10), lane: laneOf(r) }));
    const results = await Promise.all(requests.map(({ inputs, lane }) => p.embed(inputs, { lane, task: lane === 'chat' ? 'query' : 'document' })));
    results.forEach((vectors, i) => {
      const { inputs, lane } = requests[i] ?? { inputs: [], lane: 'background' };
      expect(vectors).toEqual(inputs.map((input) => vectorOf(input, lane === 'chat' ? 'query' : 'document')));
    });
    // every input was answered by exactly one successful batch
    const done = p.status().members.reduce((n, m) => n + m.done, 0);
    expect(done).toBe(requests.reduce((n, r) => n + r.inputs.length, 0));
    expect(p.status().queued).toEqual({ chat: 0, 'chat-work': 0, background: 0 });
  });

  it('pauses background work a budget refuses and goes on after its wait; a search fails at once', async () => {
    const p = pool(2);
    let over = true;
    const calls: Call[] = [];
    const a: PoolMember = {
      provider: 'ollama/a', maxBatch: 8, concurrency: 1,
      async embed(inputs, lane, task) {
        calls.push({ provider: 'ollama/a', inputs, lane, task });
        await new Promise((resolve) => setTimeout(resolve, 1));
        if (over) { throw new PoolPause('the hub budget of $0.01 is used up', 10); }
        return inputs.map((input) => vectorOf(input, task));
      },
    };
    p.setMembers([a]);
    // a search over budget fails now, so it goes on by words alone
    await expect(p.embed(['q1'], { lane: 'chat', task: 'query' })).rejects.toThrow('hub budget');
    // indexing over budget waits (more tries than `attempts` would allow), then goes on once there is room
    const indexing = p.embed(texts(3), { lane: 'background', task: 'document' });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(calls.filter((c) => c.lane === 'background').length).toBeGreaterThanOrEqual(2);
    over = false;
    expect((await indexing).map((v) => v[0])).toEqual([0, 1, 2]);
  });

  it('sends background work in small chunks, one at a time, so a chat query waits behind one chunk at most', async () => {
    const PER_TEXT = 4;
    const measured = async (background?: { chunk: number; inFlight: number }) => {
      const p = new EmbedPool({ name: NAME, log: memoryLog().log, backoff: { first: 5, most: 20 }, attempts: 3, ...(background === undefined ? {} : { background }) });
      const a = fifoServer('ollama/a', { maxBatch: 32, concurrency: 2, perText: PER_TEXT });
      p.setMembers([a]);
      const bulk = p.embed(texts(400), { lane: 'background', task: 'document' });
      await new Promise((resolve) => setTimeout(resolve, 30));
      const started = Date.now();
      const query = await p.embed(['q9'], { lane: 'chat', task: 'query' });
      const waited = Date.now() - started;
      expect(query[0]).toEqual([9, 1]);
      expect((await bulk).map((v) => v[0])).toEqual(texts(400).map((_, i) => i));
      const chat = a.calls.find((c) => c.lane === 'chat');
      return { ahead: chat?.ahead ?? -1, waited, biggest: Math.max(...a.calls.filter((c) => c.lane === 'background').map((c) => c.inputs.length)), mostAtOnce: a.mostBackground };
    };
    const chunked = await measured({ chunk: 8, inFlight: 1 });
    // at the server the query found one chunk of 8 at most ahead of it, never more than one background call running
    expect(chunked.ahead).toBeLessThanOrEqual(8);
    expect(chunked.biggest).toBeLessThanOrEqual(8);
    expect(chunked.mostAtOnce).toBe(1);
    // so its wait is about one chunk (8 × 4 ms) and its own text, with room for timers
    expect(chunked.waited).toBeLessThan(8 * PER_TEXT + PER_TEXT + 60);
    // without the limits the query found up to two full batches of 32 ahead of it at a first-come server
    const whole = await measured();
    expect(whole.ahead).toBeGreaterThan(8);
    expect(whole.biggest).toBe(32);
  });

  it('keeps background within its cap per instance while the chat lanes still use their slots', async () => {
    const p = new EmbedPool({ name: NAME, log: memoryLog().log, backoff: { first: 5, most: 20 }, attempts: 3, background: { chunk: 4, inFlight: 2 } });
    const a = fifoServer('ollama/a', { maxBatch: 32, concurrency: 4, perText: 1 });
    const b = fifoServer('ollama/b', { maxBatch: 32, concurrency: 4, perText: 1 });
    p.setMembers([a, b]);
    const [bulk, chat] = await Promise.all([p.embed(texts(64), { lane: 'background', task: 'document' }), p.embed(texts(20, 100), { lane: 'chat', task: 'query' })]);
    expect(bulk).toHaveLength(64);
    expect(chat.map((v) => v[0])).toEqual(texts(20, 100).map((_, i) => 100 + i));
    for (const server of [a, b]) {
      expect(server.mostBackground).toBeLessThanOrEqual(2);
      expect(Math.max(0, ...server.calls.filter((c) => c.lane === 'background').map((c) => c.inputs.length))).toBeLessThanOrEqual(4);
    }
    // a chat call isn't cut to the background chunk
    expect(Math.max(...[...a.calls, ...b.calls].filter((c) => c.lane === 'chat').map((c) => c.inputs.length))).toBeGreaterThan(4);
  });

  it('counts the slots of the instances that are not down', () => {
    const p = pool();
    expect(p.capacity()).toBe(1);
    p.setMembers([member('ollama/a', { concurrency: 2 }), member('ollama/b', { concurrency: 3 })]);
    expect(p.capacity()).toBe(5);
    expect(p.providers()).toEqual(['ollama/a', 'ollama/b']);
    p.stop();
  });
});
