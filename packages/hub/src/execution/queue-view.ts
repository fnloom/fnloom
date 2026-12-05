/**
 * What is on the run and model-call queue, for the admin views and the update panel (no screen uses it yet): counts by
 * work type, by run and by chat, and a page of the items queued or leased, each with the run, chat and person its tags
 * name. A leased item is marked `here` when its run is this hub's (`Run.host` is this hub's boot id), so a view can
 * tell what this hub holds from what other hubs on the same data hold.
 *
 * It reads the queue's tags (`queue-tags.ts`), so it needs a queue that keeps them (the store's SQLite queue, and the
 * memory and Postgres ones); on any other `supported` is false and the counts are empty.
 *
 * Holds (`hold`, `release`, `holds`) are the thin internal API for a later admin control ("pause this kind of work"):
 * cluster-wide, so never for an update's handover, which holds one hub (`ExecutionQueues.hold()`).
 */
import type { Queue, QueueListOptions } from '@ayepi/work';
import { ActorId, RunId, SessionId } from '@fnloom/core';
import type { ExecutionQueues } from './queues.ts';
import { MODEL_TAG, readTag, tag, TYPE_TAG } from './queue-tags.ts';

/** This hub, for telling its leased items from other hubs'. */
export interface QueueViewHost {
  /** This hub process's boot id (`Run.host` on the runs it runs). */
  readonly boot: string;
  /** The boot id of the hub a run is on (`Run.host`), if it has one. */
  of(run: RunId): Promise<string | undefined>;
}

/** One queued or leased item, as its tags describe it. */
export interface QueuedWork {
  /** The queue's id for it (ids ascend in queue order: a page cursor). */
  readonly id: string;
  /** Its work type (`run`, `llm`). */
  readonly type?: string | undefined;
  readonly run?: RunId | undefined;
  readonly root?: RunId | undefined;
  readonly session?: SessionId | undefined;
  readonly actor?: ActorId | undefined;
  readonly tags: readonly string[];
  /** Its lease order: 3 urgent, 2 interactive, 1 normal, 0 background. */
  readonly priority: number;
  /** Deliveries spent or in progress. */
  readonly attempt: number;
  /** A worker on some hub holds it now. */
  readonly leased: boolean;
  /** Leased by this hub (its run's host is this hub); absent when not leased or unknown (no run, or no hosts). */
  readonly here?: boolean | undefined;
  /** When it can next be leased, or its lease runs out (ms since 1970). */
  readonly visibleAt: number;
}

/** The queue at a glance. */
export interface QueueSummary {
  /** Whether the queue can be counted by tag; false: everything below is empty. */
  readonly supported: boolean;
  readonly total: number;
  readonly leased: number;
  /** Items no worker holds (waiting for their time, a slot, or a held tag). */
  readonly waiting: number;
  /** Items per work type (`{ run: 3, llm: 1 }`). */
  readonly byType: Readonly<Record<string, number>>;
  /** The held tags. */
  readonly holds: ReadonlyArray<{ readonly tag: string; readonly info?: unknown; readonly createdAt: number }>;
}

/** Which items to list or count. */
export interface QueueQuery {
  readonly type?: string;
  readonly run?: RunId;
  readonly root?: RunId;
  readonly session?: SessionId;
  readonly actor?: ActorId;
  /** Only leased (true) or only unleased (false) items. */
  readonly leased?: boolean;
}

/** A tag's id read as the id it names, or undefined when it isn't one. */
function idOf<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: string | undefined): T | undefined {
  if (value === undefined) return undefined;
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** Strip a tag prefix from `countBy`'s keys. */
function byId(counts: Readonly<Record<string, number>>, prefix: string): Record<string, number> {
  return Object.fromEntries(Object.entries(counts).map(([key, n]) => [key.slice(prefix.length), n]));
}

/** The tags a query names. */
function tagsOf(query: QueueQuery): string[] {
  return [
    ...(query.type === undefined ? [] : [tag.type(query.type)]),
    ...(query.run === undefined ? [] : [tag.run(query.run)]),
    ...(query.root === undefined ? [] : [tag.root(query.root)]),
    ...(query.session === undefined ? [] : [tag.session(query.session)]),
    ...(query.actor === undefined ? [] : [tag.actor(query.actor)]),
  ];
}

/** Reads the run and model-call queue. */
export class QueueView {
  readonly #queues: Pick<ExecutionQueues, 'queue' | 'holdTag' | 'releaseTag' | 'heldTags'>;
  readonly #host: QueueViewHost | undefined;

  /** `host`: this hub's boot id and how to read a run's host, when hubs are told apart (else nothing is `here`). */
  constructor(queues: Pick<ExecutionQueues, 'queue' | 'holdTag' | 'releaseTag' | 'heldTags'>, host?: QueueViewHost) {
    this.#queues = queues;
    this.#host = host;
  }

  get #queue(): Queue {
    return this.#queues.queue;
  }

  /** Whether the queue can be counted and listed by tag. */
  get supported(): boolean {
    const queue = this.#queue;
    return typeof queue.count === 'function' && typeof queue.countBy === 'function' && typeof queue.list === 'function';
  }

  /** Totals, per work type, and the held tags. */
  async summary(): Promise<QueueSummary> {
    if (!this.supported) return { supported: false, total: 0, leased: 0, waiting: 0, byType: {}, holds: [] };
    const [total, leased, byType, holds] = await Promise.all([this.count(), this.count({ leased: true }), this.byType(), this.#queues.heldTags()]);
    return { supported: true, total, leased, waiting: total - leased, byType, holds };
  }

  /** How many items match (all of them with no query). */
  async count(query: QueueQuery = {}): Promise<number> {
    const queue = this.#queue;
    if (queue.count === undefined) return 0;
    return queue.count({ tags: tagsOf(query), ...(query.leased === undefined ? {} : { leased: query.leased }) });
  }

  /** Items per work type: `{ run: 3, llm: 1 }`. */
  async byType(): Promise<Record<string, number>> {
    return byId(await this.#countBy(TYPE_TAG), TYPE_TAG);
  }

  /**
   * Model calls per model id (`{ 'qwen3:8b': 3 }`), queued or running, on every hub on the queue: an agent run's model
   * calls carry the model they go to (`model:` tags). Calls queued before the tag, or with automatic selection, aren't
   * counted.
   */
  async byModel(): Promise<Record<string, number>> {
    return byId(await this.#countBy(MODEL_TAG), MODEL_TAG);
  }

  /**
   * Model calls running now (leased) per model: what a model server is busy with, beside the waiting ones, so a
   * model-server pool can scale on demand. Reads up to `limit` leased items.
   */
  async inFlightByModel(limit = 2_000): Promise<Record<string, number>> {
    const queue = this.#queue;
    if (queue.list === undefined) return {};
    const out: Record<string, number> = {};
    let after: string | undefined;
    let read = 0;
    while (read < limit) {
      const page = await queue.list({ leased: true, limit: Math.min(500, limit - read), ...(after === undefined ? {} : { after }) });
      for (const item of page) {
        const tag = item.tags.find((one) => one.startsWith(MODEL_TAG));
        if (tag !== undefined) out[tag.slice(MODEL_TAG.length)] = (out[tag.slice(MODEL_TAG.length)] ?? 0) + 1;
      }
      read += page.length;
      if (page.length < 500) break;
      after = page.at(-1)?.id;
    }
    return out;
  }

  /** Items per chat. */
  async bySession(): Promise<Record<string, number>> {
    return byId(await this.#countBy('session:'), 'session:');
  }

  /** Items per run. */
  async byRun(): Promise<Record<string, number>> {
    return byId(await this.#countBy('run:'), 'run:');
  }

  async #countBy(prefix: string): Promise<Readonly<Record<string, number>>> {
    const queue = this.#queue;
    return queue.countBy === undefined ? {} : queue.countBy(prefix);
  }

  /**
   * A page of items in queue order, each described by its tags; leased ones say whether this hub holds them. Pass
   * the last item's `id` as `after` for the next page.
   */
  async list(query: QueueQuery & { readonly limit?: number; readonly after?: string } = {}): Promise<QueuedWork[]> {
    const queue = this.#queue;
    if (queue.list === undefined) return [];
    const options: QueueListOptions = {
      tags: tagsOf(query),
      ...(query.leased === undefined ? {} : { leased: query.leased }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
      ...(query.after === undefined ? {} : { after: query.after }),
    };
    const items = (await queue.list(options)).map((item) => {
      const named: { type?: string; run?: string; root?: string; session?: string; actor?: string } = {};
      for (const value of item.tags) {
        const { kind, id } = readTag(value);
        if (id !== undefined && (kind === 'type' || kind === 'run' || kind === 'root' || kind === 'session' || kind === 'actor')) named[kind] = id;
      }
      return { item, named };
    });
    const hosts = await this.#hosts(items.flatMap(({ item, named }) => (item.leased && named.run !== undefined ? [named.run] : [])));
    return items.map(({ item, named }) => {
      const host = named.run === undefined ? undefined : hosts.get(named.run);
      return {
        id: item.id, tags: item.tags, priority: item.priority, attempt: item.attempt, leased: item.leased, visibleAt: item.visibleAt,
        type: named.type, run: idOf(RunId, named.run), root: idOf(RunId, named.root), session: idOf(SessionId, named.session), actor: idOf(ActorId, named.actor),
        ...(item.leased && this.#host !== undefined && host !== undefined ? { here: host === this.#host.boot } : {}),
      };
    });
  }

  /** The hosts of the given runs (those that have one). */
  async #hosts(runs: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const host = this.#host;
    if (host === undefined) return out;
    for (const value of new Set(runs)) {
      const id = idOf(RunId, value);
      const found = id === undefined ? undefined : await host.of(id);
      if (found !== undefined) out.set(value, found);
    }
    return out;
  }

  /** Pause queued work carrying a tag, on every hub (internal; an admin control later). */
  hold(held: string, info?: unknown): Promise<void> {
    return this.#queues.holdTag(held, info);
  }

  /** Release a held tag. */
  release(held: string): Promise<void> {
    return this.#queues.releaseTag(held);
  }

  /** The held tags. */
  holds(): Promise<QueueSummary['holds']> {
    return this.#queues.heldTags();
  }
}
