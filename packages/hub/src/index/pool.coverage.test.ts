/**
 * The embedding pool's edges: its name, a request cancelled before it starts, an instance answering the wrong number of
 * vectors (tried again, then failed), a refusal that fails the whole batch, a budget pause that fails a search at
 * once; and the batcher refusing an embedder that isn't connected, grouping inputs by embedder and task.
 */
import { QualifiedName, type EmbedInput, type EmbedTask } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { memoryLog } from '../testing.ts';
import { EmbedBatcher, type EmbedLane } from './batch.ts';
import type { Embedder, Embedders } from './index.ts';
import { EmbedPool, PoolPause, PoolRefusal, type PoolMember } from './pool.ts';

const NAME = QualifiedName.parse('ollama/embeddinggemma:latest');

function pool(attempts = 2) {
  const { log, records } = memoryLog();
  return { pool: new EmbedPool({ name: NAME, log, backoff: { first: 1, most: 2 }, attempts }), records };
}

/** An instance that answers with `answer` for every batch, recording what it was asked. */
function member(provider: string, answer: (inputs: readonly EmbedInput[]) => Promise<number[][]>): PoolMember & { calls: number } {
  const one = { provider, maxBatch: 8, concurrency: 1, calls: 0, embed: (inputs: readonly EmbedInput[]) => { one.calls += 1; return answer(inputs); } };
  return one;
}

describe('EmbedPool edges', () => {
  it('is named for its embedder, and answers nothing for no inputs', async () => {
    const { pool: p } = pool();
    expect(p.name).toBe(NAME);
    await expect(p.embed([], { lane: 'chat', task: 'query' })).resolves.toEqual([]);
  });

  it('rejects a request whose signal was already aborted, without calling an instance', async () => {
    const { pool: p } = pool();
    const a = member('ollama/a', (inputs) => Promise.resolve(inputs.map(() => [1])));
    p.setMembers([a]);
    const controller = new AbortController();
    controller.abort();
    await expect(p.embed(['x'], { lane: 'chat', task: 'query', signal: controller.signal })).rejects.toThrow('the embedding was cancelled');
    // a later request still goes through
    await expect(p.embed(['y'], { lane: 'chat', task: 'query' })).resolves.toEqual([[1]]);
    expect(a.calls).toBe(1);
  });

  it('counts an instance answering the wrong number of vectors as a failure, and gives up after the attempts', async () => {
    const { pool: p, records } = pool(2);
    const a = member('ollama/a', () => Promise.resolve([[1], [2], [3]]));
    p.setMembers([a]);
    await expect(p.embed(['x', 'y'], { lane: 'background', task: 'document' })).rejects.toThrow(`${NAME}: ollama/a returned 3 vectors for 2 inputs`);
    expect(a.calls).toBe(2);
    expect(records.filter((one) => one.msg === 'index.pool.failed')).toHaveLength(2);
  });

  it('fails the whole batch when it is refused, and fails a search at once when a budget pauses it', async () => {
    const { pool: refusedPool } = pool();
    refusedPool.setMembers([member('ollama/a', () => Promise.reject(new PoolRefusal('over the hub’s limit')))]);
    await expect(refusedPool.embed(['x', 'y'], { lane: 'background', task: 'document' })).rejects.toThrow('over the hub’s limit');

    const { pool: paused, records } = pool();
    const a = member('ollama/a', () => Promise.reject(new PoolPause('the hub’s work is over its budget', 60_000)));
    paused.setMembers([a]);
    await expect(paused.embed(['q'], { lane: 'chat', task: 'query' })).rejects.toThrow('over its budget');
    expect(records.find((one) => one.msg === 'index.pool.paused')).toMatchObject({ wait: 60_000, inputs: 1 });
    expect(a.calls).toBe(1);
  });

  it('rejects everything when no instance serves it', async () => {
    const { pool: p } = pool();
    await expect(p.embed(['x'], { lane: 'chat', task: 'query' })).rejects.toThrow('no instance serves it now');
  });
});

describe('the embed batcher', () => {
  /** An embedder that says which task and lane each vector came from. */
  function embedder(name: string, seen: Array<{ inputs: readonly EmbedInput[]; lane: EmbedLane | undefined; task: EmbedTask | undefined }>): Embedder {
    return {
      name: QualifiedName.parse(name), dimensions: 2, maxInput: 100,
      embed: (inputs, lane, task) => { seen.push({ inputs, lane, task }); return Promise.resolve(inputs.map((input) => [typeof input === 'string' ? input.length : 0, task === 'query' ? 1 : 0])); },
    };
  }

  it('embeds each embedder’s inputs in one call per task, and refuses an embedder that isn’t connected', async () => {
    const seen: Array<{ inputs: readonly EmbedInput[]; lane: EmbedLane | undefined; task: EmbedTask | undefined }> = [];
    const known = embedder('vectors/document', seen);
    const embedders: Embedders = { get: (name) => (name === known.name ? known : undefined), active: () => undefined, images: () => undefined, onChange: () => () => undefined };
    const { log, records } = memoryLog();
    const batcher = new EmbedBatcher({ embedders, log, size: 8, wait: 5, poll: 2, concurrency: { chat: 1, 'chat-work': 1, background: 1 } });
    try {
      await expect(batcher.embed(known.name, ['a', 'bbb'], 'chat-work')).resolves.toEqual([[1, 0], [3, 0]]);
      await expect(batcher.embed(known.name, ['cc'], 'chat', 'query')).resolves.toEqual([[2, 1]]);
      expect(seen.map((one) => [one.lane, one.task, one.inputs.length])).toEqual([['chat-work', 'document', 2], ['chat', 'query', 1]]);
      await expect(batcher.embed(QualifiedName.parse('vectors/gone'), ['x'], 'background')).rejects.toThrow('the embedder vectors/gone is not connected');
    } finally {
      await batcher.stop();
    }
    expect(records.filter((one) => one.level === 'error')).toEqual([]);
  });
});
