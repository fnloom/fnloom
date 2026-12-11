/**
 * Embedding requests from everywhere (indexing, search, suggestions as people type, systems asking the hub) are
 * gathered into batches with `@ayepi/work`'s batch work: inputs (texts, and images for the image space) queued within a short wait go to their embedder in
 * one call. Requests come in three lanes (core's `EmbedLane`), each its own batch type with its own in-memory queue and
 * `priorityDoer`: `chat` (the query embedding for a person's chat message: the turn's suggestions and memory search),
 * `chat-work` (any other embedding while a chat turn runs: fns that search, mentions, other searches) and `background`
 * (indexing, context background jobs, re-embedding). A reindex fills only the background lane, which runs a few
 * batches at a time, so what a person types never queues behind it; the embedder pools then serve the lanes in that
 * order (`pool.ts`), and a system's provider is told the lane so its service can too. The queues are in memory: an
 * embed is only worth doing for a caller that is still waiting.
 */
import type { Logger } from '@ayepi/log';
import { createWork, defineBatchWork, memoryQueue, priorityDoer } from '@ayepi/work';
import type { AttributionShare, EmbedInput, EmbedLane, EmbedTask, Priority, QualifiedName } from '@fnloom/core';
import { messageOf } from '../catalog/scope.ts';
import type { Embedders } from './index.ts';
import { systemTags } from '../execution/queue-tags.ts';

export type { EmbedLane } from '@fnloom/core';

/** The lanes a person or agent waits on now: their inputs never wait behind background ones, and a refusal fails them at once. */
export function waitedOn(lane: EmbedLane): boolean {
  return lane !== 'background';
}

/**
 * The priority an embed call of a lane takes on the hub's shared model-call queue: a chat message's query ahead of
 * everything (it is tiny and the turn waits on it), other chat-time work as a person's, background as background.
 */
export function lanePriority(lane: EmbedLane): Priority {
  switch (lane) {
    case 'chat': return 'urgent';
    case 'chat-work': return 'interactive';
    case 'background': return 'background';
  }
}

/** One input (a text or an image) to embed with one embedder. */
interface EmbedItem {
  readonly embedder: QualifiedName;
  readonly input: EmbedInput;
  /** What the text is: a stored document or a search query (the model's prefix for it is put first). */
  readonly task: EmbedTask;
  /** The context item it embeds, for the call's cost (`core/context-costs.ts`). */
  readonly share?: AttributionShare | undefined;
}

/** How the batches are made and run. */
export interface EmbedBatcherOptions {
  readonly embedders: Embedders;
  readonly log: Logger;
  /** Texts that make a full batch. */
  readonly size: number;
  /** How long a partial batch waits for more after its first text. */
  readonly wait: number;
  /** How often the queues are checked for new texts (work polls; it is not woken by an enqueue). */
  readonly poll: number;
  /** How many batches of each lane run at once. */
  readonly concurrency: Readonly<Record<EmbedLane, number>>;
}

/** Embed a batch: the items grouped by embedder and task, one call each, the vectors put back in item order. */
function embedAll(embedders: Embedders, lane: EmbedLane): (items: EmbedItem[]) => Promise<number[][]> {
  return async (items) => {
    const out: number[][] = new Array<number[]>(items.length);
    const groups = new Map<string, { name: QualifiedName; task: EmbedTask; indexes: number[] }>();
    items.forEach((item, i) => {
      const key = `${item.embedder}
${item.task}`;
      const group = groups.get(key) ?? { name: item.embedder, task: item.task, indexes: [] };
      group.indexes.push(i);
      groups.set(key, group);
    });
    // the groups go at once: a pool spreads them over its instances
    await Promise.all([...groups.values()].map(async ({ name, task, indexes }) => {
      const embedder = embedders.get(name);
      if (embedder === undefined) { throw new Error(`the embedder ${name} is not connected`); }
      const vectors = await embedder.embed(indexes.map((i) => items[i]?.input ?? ''), lane, task, indexes.map((i) => items[i]?.share));
      indexes.forEach((at, i) => { out[at] = vectors[i] ?? []; });
    }));
    return out;
  };
}

/** The batch work type of one lane. */
function laneWork<L extends EmbedLane>(lane: L, options: EmbedBatcherOptions) {
  return defineBatchWork(`embed.${lane}`, {
    size: options.size,
    maxWait: options.wait,
    retry: { attempts: 1 },
    run: embedAll(options.embedders, lane),
    queue: memoryQueue(),
    doer: priorityDoer({ max: options.concurrency[lane] }),
    logContext: (item: EmbedItem) => ({ embedder: item.embedder, lane }),
  });
}

/** Batches embed calls per embedder, in three lanes. */
export class EmbedBatcher {
  readonly #lanes;
  readonly #work;

  constructor(options: EmbedBatcherOptions) {
    const { log } = options;
    const chat = laneWork('chat', options);
    const chatWork = laneWork('chat-work', options);
    const background = laneWork('background', options);
    this.#lanes = { chat, 'chat-work': chatWork, background } as const;
    this.#work = createWork({
      work: [chat, chatWork, background] as const,
      // in this process only (each lane its own memory queue and doer), tagged like the hub's shared queues
      tags: systemTags,
      pollInterval: options.poll,
      logWith: (add, inner) => log.logWith(add, inner),
      onError: (error, phase) => { log.warn('index.embed.engine', { phase, error: messageOf(error) }); },
    });
  }

  /** One vector per input, in order, from the named embedder, batched in the caller's lane, as documents unless `task` says. */
  embed(embedder: QualifiedName, inputs: readonly EmbedInput[], lane: EmbedLane, task: EmbedTask = 'document', shares?: ReadonlyArray<AttributionShare | undefined>): Promise<number[][]> {
    const work = this.#lanes[lane];
    return Promise.all(inputs.map((input, at) => this.#work.enqueue(work({ embedder, input, task, ...(shares?.[at] === undefined ? {} : { share: shares[at] }) })).result()));
  }

  /** Stop the batch queues. */
  stop(): Promise<void> {
    return this.#work.stop();
  }
}
