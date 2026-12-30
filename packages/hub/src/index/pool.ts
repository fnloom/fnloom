/**
 * The embedding pool: several instances serving provably the same embedding model (one system, same model id,
 * dimensions, prefixes and version) as one embedder, one vector space. Requests are split into single inputs and queued
 * in three lanes (`EmbedLane`); whenever an instance has a free slot it takes a batch from the front of the queue:
 *
 * - **Priority**: `chat` inputs (a chat message's query: its suggestions and memory search) first, then `chat-work`
 *   (other embedding while a turn runs, other searches), then `background` (indexing). Beyond its concurrency an
 *   instance runs one more batch for the chat lanes (the express slot) and one more again for `chat` alone, so a chat
 *   query never waits here behind a re-index, nor behind other chat-time work.
 * - **Batching**: up to the instance's `maxBatch` inputs and `maxBatchTokens` (estimated at four characters a token), all of
 *   one task (documents and queries get different prefixes). Small requests coalesce while slots are busy; big ones are
 *   split. A background batch is no bigger than the instance's share of what is queued (its measured throughput over the
 *   pool's), so a slow instance never takes the tail the fast one would finish first.
 * - **Background in small chunks**: Ollama and the cloud providers serve requests first come, first served, so what an
 *   instance is already working on is ahead of a chat query sent to it. Background work therefore goes as chunks of at
 *   most `background.chunk` inputs, at most `background.inFlight` of them at once per instance: a chat query waits
 *   there behind that many small chunks at most, never behind a whole re-index batch.
 * - **Spread**: free instances are offered work fastest first (measured inputs per second, a moving average; a new one
 *   starts at the pool's mean), so work goes where it is done soonest.
 * - **Failure**: a failed batch's inputs go back to the front of their lane in their order, marked as failed on that
 *   instance (another one is preferred for them); the instance is backed off (the wait doubling up to a most) and out of
 *   rotation, then takes one small probe batch, and a success puts it back. An input that failed `attempts` times
 *   rejects its request; an empty pool rejects at once. While every instance is backed off the queue waits for the
 *   first to come back.
 * - **Budget**: a batch a budget refuses (`PoolPause`) fails nobody's background work: its inputs go back to the
 *   front of their lane without counting as a failure, and the instance rests for the wait the budget names (indexing
 *   pauses and tries again then); a search's inputs fail at once, so the search goes on by words alone.
 * - **Order and exactly once**: every input is in exactly one place (queued or in one batch); a request resolves with
 *   its vectors in input order once each is back, and results for a request that already ended are dropped.
 *
 * Each batch is one call of its instance's `embed` (the hub AI pinned to that instance's provider: a `ModelCall` of it).
 * The instances' states, backoff and measured speed are `PoolMembers` (`models/pool-members.ts`), shared with the
 * model pools for chat, decisions and describing pictures (`models/pools.ts`).
 */
import { estimateTokens } from '@aeye/ai';
import type { Logger } from '@ayepi/log';
import { isEmbedImage, type AttributionShare, type EmbedInput, type EmbedTask, type PoolMemberStatus, type PoolStatus, type QualifiedName } from '@fnloom/core';
import { messageOf } from '../catalog/scope.ts';
import { PoolMembers, type Backoff, type Member as PoolEntry, type PoolHealth } from '../models/pool-members.ts';
import { waitedOn, type EmbedLane } from './batch.ts';

/** The lanes, highest first: an instance with a free slot takes from the first that has work for it. */
const LANES: readonly EmbedLane[] = ['chat', 'chat-work', 'background'];

/** How many batches beyond its concurrency an instance may run for a lane (the express slots). */
const EXPRESS: Readonly<Record<EmbedLane, number>> = { chat: 2, 'chat-work': 1, background: 0 };

/**
 * An answer that is wrong whatever instance gives it (vectors of the wrong size: the model isn't what it declares):
 * the request is rejected at once, and the instance isn't backed off.
 */
export class PoolRefusal extends Error {}

/**
 * A budget refused the batch (the hub's own work is over its budget): no instance is at fault. Background inputs wait
 * `wait` ms and go again; ones a person or agent waits on (a search) fail at once.
 */
export class PoolPause extends Error {
  readonly wait: number;

  constructor(message: string, wait: number) {
    super(message);
    this.wait = wait;
  }
}

/** One instance of a pool. */
export interface PoolMember {
  /** Its provider key (`ollama/desk`): it names the instance in the pool and in its model calls. */
  readonly provider: string;
  readonly maxBatch: number;
  readonly maxBatchTokens?: number;
  readonly concurrency: number;
  /** One call: one vector per input, in order; `shares`: each input's context item, when it is one (`core/context-costs.ts`). */
  embed(inputs: readonly EmbedInput[], lane: EmbedLane, task: EmbedTask, shares?: ReadonlyArray<AttributionShare | undefined>): Promise<number[][]>;
}

/** How the pool behaves. */
export interface EmbedPoolOptions {
  readonly name: QualifiedName;
  readonly log: Logger;
  readonly clock?: () => number;
  /** The first wait after an instance fails, and the most (it doubles between). */
  readonly backoff: Backoff;
  /** How many times one input may fail before its request is rejected. */
  readonly attempts: number;
  /** The largest probe batch a backed-off instance is tried with. */
  readonly probe?: number;
  /** Background work per instance: the most inputs in one call, and the most such calls at once (absent: no limit beyond the instance's). */
  readonly background?: EmbedBackground;
  /** Hears an instance go down (backed off three times in a row) and recover. */
  readonly health?: (health: PoolHealth) => void;
}

/** How background work is cut up for an instance, so a chat query waits behind little of it there. */
export interface EmbedBackground {
  /** The most inputs in one background call (`FNLOOM_EMBED_BACKGROUND_CHUNK`). */
  readonly chunk: number;
  /** The most background calls one instance runs at once (`FNLOOM_EMBED_BACKGROUND_IN_FLIGHT`). */
  readonly inFlight: number;
}

/** Estimated tokens of an input: aeye's model-free estimate for text, an image a flat amount. */
const IMAGE_TOKENS = 256;
function tokensOf(input: EmbedInput): number {
  return isEmbedImage(input) ? IMAGE_TOKENS : estimateTokens(input);
}

/** A caller's request, waiting for its vectors. */
interface Request {
  readonly vectors: Array<number[] | undefined>;
  remaining: number;
  done: boolean;
  readonly resolve: (vectors: number[][]) => void;
  readonly reject: (error: Error) => void;
}

/** One input, queued or in a batch. */
interface Item {
  readonly request: Request;
  readonly at: number;
  readonly input: EmbedInput;
  readonly task: EmbedTask;
  readonly lane: EmbedLane;
  /** The context item it embeds, for the call's cost (`core/context-costs.ts`). */
  readonly share?: AttributionShare | undefined;
  attempts: number;
  /** Instances it failed on. */
  readonly failedOn: Set<string>;
}

/** An instance with what the pool measured of it. */
type Member = PoolEntry<PoolMember>;

/** A pool of instances of one embedding model, and its queue. */
export class EmbedPool {
  readonly #o: EmbedPoolOptions;
  readonly #clock: () => number;
  readonly #members: PoolMembers<PoolMember>;
  readonly #queues: Record<EmbedLane, Item[]> = { chat: [], 'chat-work': [], background: [] };
  /** Background calls running now, per instance (its provider key). */
  readonly #background = new Map<string, number>();
  #timer: NodeJS.Timeout | undefined;

  constructor(options: EmbedPoolOptions) {
    this.#o = options;
    this.#clock = options.clock ?? Date.now;
    this.#members = new PoolMembers(options.backoff, this.#clock, options.health);
  }

  get name(): QualifiedName {
    return this.#o.name;
  }

  /** The instances now; ones already known keep what was measured of them. With none, everything queued is rejected. */
  setMembers(members: readonly PoolMember[]): void {
    this.#members.set(members);
    if (this.#members.size === 0) { this.#rejectAll(new Error(`${this.#o.name}: no instance serves it now`)); return; }
    this.#pump();
  }

  /** The providers in the pool. */
  providers(): string[] {
    return this.#members.providers();
  }

  /** How many batches the pool runs at once when every instance is up (how many chunks a caller may keep going). */
  capacity(): number {
    let slots = 0;
    for (const member of this.#members.all()) { if (member.state !== 'down') { slots += member.spec.concurrency; } }
    return Math.max(1, slots);
  }

  /** One vector per input, in order. */
  embed(inputs: readonly EmbedInput[], options: { readonly lane: EmbedLane; readonly task: EmbedTask; readonly signal?: AbortSignal; readonly shares?: ReadonlyArray<AttributionShare | undefined> }): Promise<number[][]> {
    if (inputs.length === 0) { return Promise.resolve([]); }
    if (this.#members.size === 0) { return Promise.reject(new Error(`${this.#o.name}: no instance serves it now`)); }
    return new Promise<number[][]>((resolve, reject) => {
      const request: Request = { vectors: new Array<number[] | undefined>(inputs.length), remaining: inputs.length, done: false, resolve, reject };
      const queue = this.#queues[options.lane];
      inputs.forEach((input, at) => { queue.push({ request, at, input, task: options.task, lane: options.lane, share: options.shares?.[at], attempts: 0, failedOn: new Set() }); });
      const { signal } = options;
      if (signal !== undefined) {
        const abort = (): void => { this.#end(request, new Error('the embedding was cancelled')); };
        if (signal.aborted) { abort(); return; }
        signal.addEventListener('abort', abort, { once: true });
      }
      this.#pump();
    });
  }

  /** The instances and the queues, for the admin page. */
  status(): PoolStatus {
    const members = this.#members.all().map((m): PoolMemberStatus => ({
      provider: m.spec.provider, state: m.state, done: m.done, failed: m.failed, inFlight: m.inFlight, concurrency: m.spec.concurrency, maxBatch: m.spec.maxBatch,
      ...(m.throughput === undefined ? {} : { throughput: Math.round(m.throughput * 10) / 10 }),
      ...(m.latency === undefined ? {} : { latency: Math.round(m.latency) }),
      ...(m.state === 'down' && m.until !== undefined ? { until: m.until } : {}),
      ...(m.lastError === undefined ? {} : { lastError: m.lastError }),
    }));
    return { embedder: this.#o.name, members, queued: { chat: this.#queues.chat.length, 'chat-work': this.#queues['chat-work'].length, background: this.#queues.background.length } };
  }

  /** Stop: everything queued is rejected. */
  stop(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#rejectAll(new Error(`${this.#o.name}: the hub is stopping`));
  }

  /** The measured throughput of an instance, else the pool's mean, else 1. */
  #speed(member: Member): number {
    return this.#members.speed(member);
  }

  /** Hand out work to every instance with a free slot, fastest first. */
  #pump(): void {
    const ready = this.#members.ready().sort((a, b) => this.#speed(b) - this.#speed(a));
    let gave = true;
    while (gave) {
      gave = false;
      for (const member of ready) {
        if (this.#give(member, ready)) { gave = true; }
      }
    }
    this.#wake();
  }

  /** Give an instance one batch if it has room and something fits it; whether it took one. */
  #give(member: Member, ready: readonly Member[]): boolean {
    const { concurrency } = member.spec;
    if (member.state === 'probing' && member.inFlight > 0) { return false; }
    // the highest lane with work and room on this instance (its concurrency, and the lane's express slots; background
    // also within its own cap, so little of it is ever ahead of a chat query at the instance)
    const lane = LANES.find((at) => this.#queues[at].length > 0 && member.inFlight < concurrency + EXPRESS[at] && (at !== 'background' || this.#backgroundRoom(member)));
    if (lane === undefined) { return false; }
    const batch = this.#take(member, lane, ready);
    if (batch.length === 0) { return false; }
    void this.#run(member, batch);
    return true;
  }

  /** Take a batch for an instance from the front of a lane: one task, within its limits and (background) its share. */
  #take(member: Member, lane: EmbedLane, ready: readonly Member[]): Item[] {
    const queue = this.#queues[lane];
    const { spec } = member;
    let most = spec.maxBatch;
    if (member.state === 'probing') { most = Math.min(most, this.#o.probe ?? 4); }
    if (lane === 'background') {
      const total = ready.reduce((sum, m) => sum + this.#speed(m), 0);
      const share = total === 0 ? 1 : this.#speed(member) / total;
      most = Math.min(most, Math.max(1, Math.ceil(queue.length * share)), this.#o.background?.chunk ?? Number.POSITIVE_INFINITY);
    }
    const tokens = spec.maxBatchTokens ?? Number.POSITIVE_INFINITY;
    // an input that failed here goes elsewhere while another instance that hasn't failed it is up
    const avoid = (item: Item): boolean => item.failedOn.has(spec.provider) && ready.some((m) => m !== member && m.state === 'up' && !item.failedOn.has(m.spec.provider));
    const taken: Item[] = [];
    let used = 0;
    let task: EmbedTask | undefined;
    for (let i = 0; i < queue.length && taken.length < most;) {
      const item = queue[i];
      if (item === undefined) { break; }
      const cost = tokensOf(item.input);
      if ((task !== undefined && item.task !== task) || avoid(item) || (taken.length > 0 && used + cost > tokens)) { i += 1; continue; }
      task = item.task;
      used += cost;
      taken.push(item);
      queue.splice(i, 1);
    }
    return taken;
  }

  /** Whether an instance may start another background call (`background.inFlight`). */
  #backgroundRoom(member: Member): boolean {
    const most = this.#o.background?.inFlight;
    return most === undefined || (this.#background.get(member.spec.provider) ?? 0) < most;
  }

  async #run(member: Member, batch: Item[]): Promise<void> {
    const first = batch[0];
    if (first === undefined) { return; }
    const background = first.lane === 'background';
    const provider = member.spec.provider;
    member.inFlight += 1;
    if (background) { this.#background.set(provider, (this.#background.get(provider) ?? 0) + 1); }
    const started = this.#clock();
    try {
      const vectors = await member.spec.embed(batch.map((item) => item.input), first.lane, first.task, batch.map((item) => item.share));
      if (vectors.length !== batch.length) { throw new Error(`${member.spec.provider} returned ${vectors.length} vectors for ${batch.length} inputs`); }
      if (this.#members.succeeded(member, batch.length, this.#clock() - started)) { this.#o.log.info('index.pool.back', { embedder: this.#o.name, provider: member.spec.provider }); }
      batch.forEach((item, i) => { this.#deliver(item, vectors[i] ?? []); });
    } catch (error) {
      if (error instanceof PoolRefusal) {
        for (const item of batch) { this.#end(item.request, error); }
        return;
      }
      if (error instanceof PoolPause) {
        this.#paused(member, batch, error);
        return;
      }
      this.#failed(member, batch, error);
    } finally {
      member.inFlight -= 1;
      if (background) { this.#background.set(provider, Math.max(0, (this.#background.get(provider) ?? 1) - 1)); }
      this.#pump();
    }
  }

  /**
   * A budget refused a batch: the instance rests for the budget's wait (no failure counted, its backoff unchanged), a
   * search's inputs fail now, and background inputs go back to the front of their lane to try again after the wait.
   */
  #paused(member: Member, batch: readonly Item[], pause: PoolPause): void {
    this.#members.paused(member, pause.message, pause.wait);
    this.#o.log.warn('index.pool.paused', { embedder: this.#o.name, provider: member.spec.provider, inputs: batch.length, wait: pause.wait, reason: pause.message });
    const back: Item[] = [];
    for (const item of batch) {
      if (item.request.done) { continue; }
      if (waitedOn(item.lane)) { this.#end(item.request, pause); continue; }
      back.push(item);
    }
    this.#queues.background.unshift(...back);
  }

  /** A batch failed on an instance: back it off, and put its inputs back at the front of their lane, in order. */
  #failed(member: Member, batch: readonly Item[], error: unknown): void {
    const message = messageOf(error);
    const wait = this.#members.failed(member, message);
    this.#o.log.warn('index.pool.failed', { embedder: this.#o.name, provider: member.spec.provider, inputs: batch.length, wait, error: message });
    const back: Item[] = [];
    for (const item of batch) {
      if (item.request.done) { continue; }
      item.attempts += 1;
      item.failedOn.add(member.spec.provider);
      if (item.attempts >= this.#o.attempts) { this.#end(item.request, new Error(`${this.#o.name}: ${message}`)); continue; }
      back.push(item);
    }
    for (const lane of LANES) {
      this.#queues[lane].unshift(...back.filter((item) => item.lane === lane && !item.request.done));
    }
  }

  #deliver(item: Item, vector: number[]): void {
    const { request } = item;
    if (request.done || request.vectors[item.at] !== undefined) { return; }
    request.vectors[item.at] = vector;
    request.remaining -= 1;
    if (request.remaining === 0) {
      request.done = true;
      request.resolve(request.vectors.map((v) => v ?? []));
    }
  }

  /** End a request with an error: its inputs leave the queue; any still in a batch are dropped when they come back. */
  #end(request: Request, error: Error): void {
    if (request.done) { return; }
    request.done = true;
    for (const lane of LANES) {
      const queue = this.#queues[lane];
      for (let i = queue.length - 1; i >= 0; i -= 1) { if (queue[i]?.request === request) { queue.splice(i, 1); } }
    }
    request.reject(error);
  }

  #rejectAll(error: Error): void {
    for (const lane of LANES) {
      for (const item of [...this.#queues[lane]]) { this.#end(item.request, error); }
    }
  }

  /** While work waits and every instance is backed off, wake when the first one may be tried again. */
  #wake(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (LANES.every((lane) => this.#queues[lane].length === 0)) { return; }
    const until = this.#members.nextUntil();
    if (until === undefined) { return; }
    const delay = Math.max(0, until - this.#clock());
    this.#timer = setTimeout(() => { this.#timer = undefined; this.#pump(); }, delay);
    this.#timer.unref();
  }
}
