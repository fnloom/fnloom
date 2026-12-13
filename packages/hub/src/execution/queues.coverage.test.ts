/**
 * More of the execution queues (`queues.ts`): a queued job cancelled by id, and a queue backend without tags or holds
 * answering "nothing cancelled" and "nothing held" instead of failing.
 */
import { memoryPubSub, memoryQueue, memoryStore, type Queue } from '@ayepi/work';
import { RunId } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { memoryLog } from '../testing.ts';
import { ExecutionQueues } from './queues.ts';
import { testSettings } from './testing.ts';

/** A memory queue with some of its optional methods hidden, as a backend without them is. */
function without(queue: Queue, hidden: readonly string[]): Queue {
  return new Proxy(queue, {
    get(target, key, receiver) {
      if (typeof key === 'string' && hidden.includes(key)) return undefined;
      const value: unknown = Reflect.get(target, key, receiver);
      if (typeof value !== 'function') return value;
      const bound: unknown = value.bind(target);
      return bound;
    },
    has(target, key) { return !(typeof key === 'string' && hidden.includes(key)) && Reflect.has(target, key); },
  });
}

function queuesOver(queue: Queue): ExecutionQueues {
  return new ExecutionQueues(
    { settings: testSettings(), log: memoryLog().log },
    { work: { queue, store: memoryStore(), pubsub: memoryPubSub() } },
    { run: () => Promise.resolve(), llm: () => Promise.resolve() },
  );
}

describe('the execution queues', () => {
  it('cancel a queued job by id once, and nothing after', async () => {
    const queues = queuesOver(memoryQueue());
    const id = queues.enqueueRun({ run: RunId.parse('run_1'), priority: 'background' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(queues.cancel(id, 'not wanted')).resolves.toBe(true);
    await expect(queues.cancel(id, 'not wanted')).resolves.toBe(false);
    await queues.stop();
  });

  it('answer nothing cancelled and nothing held on a backend without tags or holds', async () => {
    const queues = queuesOver(without(memoryQueue(), ['remove', 'holds']));
    queues.enqueueRun({ run: RunId.parse('run_2'), priority: 'background' });
    await expect(queues.cancelQueued({ tags: ['run:run_2'] })).resolves.toBe(0);
    await expect(queues.heldTags()).resolves.toEqual([]);
    await queues.stop();
  });
});
