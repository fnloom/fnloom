/**
 * Model pools: every connected instance of provably the same model (one system, the same model id and the same
 * `version`, Ollama's digest) is one model to the hub, and its chat calls, System One decisions and picture
 * descriptions are spread over the instances. Two instances of the Ollama system serving `qwen3:8b` with one digest
 * (one on a desk, one on a GPU box) are the pool `ollama/qwen3:8b`; a role or a chat that names either instance's model
 * may be answered by both. The embedding pool (`index/pool.ts`) does the same for embeddings with batching and lanes;
 * both keep their instances in `PoolMembers` (`pool-members.ts`).
 *
 * - **Who answers**: the hub AI picks a model and a provider as before (a role's pinned provider, or aeye's choice);
 *   when that provider is a member of a pool with more than one member, the pool picks the member that should finish
 *   soonest: the fewest calls in flight times how long a call takes there (a moving average, the pool's mean until it
 *   is measured), so a slow instance gets fewer calls and an idle one is used first (`ModelPool.choose`).
 * - **Failover**: a call that fails on a member before anything came back moves to another member (the one that would
 *   finish soonest among those not yet tried), and its `ModelCall` names the member that answered. The member that
 *   failed is backed off (2 s, doubling up to a minute, `FNLOOM_MODEL_POOL_BACKOFF`), then takes one call as a probe
 *   before it is used fully again. A call that had already streamed part of its answer can't move: it fails as it
 *   would without a pool, and the member is backed off. Failures that are the request's own (a model refusing what it
 *   was sent, `RemoteProviderError` kind `model`) and calls their caller stopped don't count against a member.
 * - **Disconnects**: a member whose system leaves is gone from the pool when the hub AI's providers are reloaded; a
 *   call to it before that fails at once ("is not connected") and moves.
 * - **Nothing waits**: when every member is backed off, a call goes to the one whose wait ends first (as a probe),
 *   so a pool never holds a call longer than a single instance would.
 *
 * Pools are per hub process; what each member did is kept across provider reloads while it stays connected.
 */
import type { AIContextAny, AIMetadataAny, DecisionRequest, Provider, Providers } from '@aeye/ai';
import { getResponseFromChunks, type Chunk, type Executor, type Response, type Streamer } from '@aeye/core';
import type { Logger } from '@ayepi/log';
import { qualify, type ModelPoolMemberView, type ModelPoolView } from '@fnloom/core';
import { messageOf } from '../catalog/scope.ts';
import { PoolMembers, type Backoff, type Member, type PoolHealth } from './pool-members.ts';
import { RemoteProvider, RemoteProviderError } from './remote.ts';

/** One instance of a model pool: a provider of the hub AI, and where it is. */
export interface ModelPoolMember {
  /** Its provider key on the hub AI (`ollama/desk`). */
  readonly provider: string;
  /** The system instance that serves it, when an instance owns it. */
  readonly instance?: string | undefined;
  /** The provider's own description (where its models run). */
  readonly about?: string | undefined;
}

/** What a model pool is: one model of one system, at one version. */
export interface ModelPoolIdentity {
  /** The pool's name: its system and model id (`ollama/qwen3:8b`). */
  readonly pool: string;
  readonly system: string;
  readonly model: string;
  readonly name?: string | undefined;
  readonly version?: string | undefined;
}

/** How the pools behave. */
export interface ModelPoolOptions {
  readonly log: Logger;
  readonly clock?: () => number;
  readonly backoff: Backoff;
  /** Hears a member go down (backed off three times in a row) and recover, with the pool's name. */
  readonly health?: (pool: string, health: PoolHealth) => void;
}

/** One call on one member, from its start to its end. */
export interface PoolLease {
  readonly provider: string;
  /** It answered. */
  ok(): void;
  /** It failed on the member: the member is backed off. */
  failed(error: unknown): void;
  /** It ended without saying anything about the member (its caller stopped it, or the request was at fault). */
  release(): void;
}

/** A pool of instances of one model. */
export class ModelPool {
  readonly identity: ModelPoolIdentity;
  readonly #o: ModelPoolOptions;
  readonly #clock: () => number;
  readonly #members: PoolMembers<ModelPoolMember>;

  constructor(identity: ModelPoolIdentity, options: ModelPoolOptions) {
    this.identity = identity;
    this.#o = options;
    this.#clock = options.clock ?? Date.now;
    this.#members = new PoolMembers(options.backoff, this.#clock, options.health === undefined ? undefined : (health) => { options.health?.(identity.pool, health); });
  }

  /** The members now; ones already known keep what was measured of them. */
  setMembers(members: readonly ModelPoolMember[]): void {
    this.#members.set(members);
  }

  /** The members' providers. */
  providers(): string[] {
    return this.#members.providers();
  }

  has(provider: string): boolean {
    return this.#members.get(provider) !== undefined;
  }

  /**
   * The member a call should go to, leaving out `tried`: a member whose backoff is over takes the next call as its
   * probe (one at a time); else, of those up, the one that would finish soonest (calls in flight plus this one, times
   * how long a call takes there); with none, the backed-off member whose wait ends first. Undefined when every member
   * was tried.
   */
  choose(tried: ReadonlySet<string> = new Set()): string | undefined {
    const ready = this.#members.ready().filter((m) => !tried.has(m.spec.provider) && !(m.state === 'probing' && m.inFlight > 0));
    const probe = ready.find((m) => m.state === 'probing');
    if (probe !== undefined) return probe.spec.provider;
    const score = (m: Member<ModelPoolMember>): number => (m.inFlight + 1) * this.#members.latency(m);
    const best = ready.sort((a, b) => score(a) - score(b) || a.inFlight - b.inFlight)[0];
    if (best !== undefined) return best.spec.provider;
    const waiting = this.#members.all().filter((m) => !tried.has(m.spec.provider))
      .sort((a, b) => (a.until ?? 0) - (b.until ?? 0) || a.inFlight - b.inFlight)[0];
    return waiting?.spec.provider;
  }

  /** Start a call on a member. */
  begin(provider: string): PoolLease {
    const member = this.#members.get(provider);
    const started = this.#clock();
    if (member !== undefined) member.inFlight += 1;
    let ended = false;
    const end = (): Member<ModelPoolMember> | undefined => {
      if (ended || member === undefined) return undefined;
      ended = true;
      member.inFlight = Math.max(0, member.inFlight - 1);
      return member;
    };
    const { pool } = this.identity;
    return {
      provider,
      ok: () => {
        const done = end();
        if (done !== undefined && this.#members.succeeded(done, 1, this.#clock() - started)) this.#o.log.info('models.pool.back', { pool, provider });
      },
      failed: (error) => {
        const done = end();
        if (done === undefined) return;
        // calls that were already running on a member when it was backed off count, but don't back it off again
        if (done.state === 'down') { done.failed += 1; done.lastError = messageOf(error); return; }
        const wait = this.#members.failed(done, messageOf(error));
        this.#o.log.warn('models.pool.failed', { pool, provider, wait, error: messageOf(error) });
      },
      release: () => { end(); },
    };
  }

  /** The pool and its members, for the admin page. */
  status(): ModelPoolView {
    const { pool, system, model, name, version } = this.identity;
    const members = this.#members.all().map((m): ModelPoolMemberView => ({
      provider: m.spec.provider, state: m.state, inFlight: m.inFlight, done: m.done, failed: m.failed,
      ...(m.spec.instance === undefined ? {} : { instance: m.spec.instance }),
      ...(m.spec.about === undefined ? {} : { about: m.spec.about }),
      ...(m.latency === undefined ? {} : { latency: Math.round(m.latency) }),
      ...(m.state === 'down' && m.until !== undefined ? { until: m.until } : {}),
      ...(m.lastError === undefined ? {} : { lastError: m.lastError }),
    }));
    return { pool, system, model, ...(name === undefined ? {} : { name }), ...(version === undefined ? {} : { version }), members };
  }
}

/** The capabilities that make a model worth pooling: it chats (pictures included) or decides. */
const POOLED = ['chat', 'decision'];

/** A provider the pools can read: a system's provider on the hub AI. */
function systemProvider(provider: Provider): provider is RemoteProvider {
  return provider instanceof RemoteProvider;
}

/** Whether a failure is the request's own, so another member would fail it too. */
export function requestAtFault(error: unknown): boolean {
  return error instanceof RemoteProviderError && error.kind === 'model';
}

/** The model pools as the rest of the hub reads them (`HubServices.execution.pools`). */
export interface ModelPoolService {
  /** Every pool (a model served by two or more instances of one system) and its members, for Admin › Models. */
  list(): ModelPoolView[];
  /**
   * Model calls on the run and model-call queue per model id (`model:` tags, `execution/queue-tags.ts`), queued or
   * running, on every hub on the same queue: `{ 'qwen3:8b': 3 }`. What a cluster scales model servers on. Empty on a
   * queue that can't count by tag.
   */
  queueDepth(): Promise<Record<string, number>>;
  /** Of those, the calls running now (leased), per model id: what model servers are busy with. */
  inFlight(): Promise<Record<string, number>>;
}

/** Every model pool of the providers the hub AI has now. */
export class ModelPools {
  readonly #o: ModelPoolOptions;
  /** Pools by their key (system, model id and version). */
  readonly #pools = new Map<string, ModelPool>();
  /** Each member's pool, by provider and model id. */
  readonly #byMember = new Map<string, ModelPool>();

  constructor(options: ModelPoolOptions) {
    this.#o = options;
  }

  /**
   * Work the pools out again from the hub AI's providers: every chat or decision model a system's providers declare,
   * grouped by system, model id and version. Only groups of two or more are pools; a pool's members keep what was
   * measured of them while they stay.
   */
  setProviders(providers: Providers): void {
    const groups = new Map<string, { identity: ModelPoolIdentity; members: ModelPoolMember[] }>();
    for (const key of Object.keys(providers).sort()) {
      const provider = providers[key];
      if (provider === undefined || !systemProvider(provider)) continue;
      const seen = new Set<string>();
      for (const model of provider.config.models) {
        if (seen.has(model.id) || !model.capabilities.some((c) => POOLED.includes(c))) continue;
        seen.add(model.id);
        const groupKey = JSON.stringify([provider.system, model.id, model.version ?? null]);
        const group = groups.get(groupKey) ?? {
          identity: { pool: qualify(provider.system, model.id), system: provider.system, model: model.id, ...(model.name === undefined ? {} : { name: model.name }), ...(model.version === undefined ? {} : { version: model.version }) },
          members: [],
        };
        group.members.push({ provider: key, ...(provider.config.instance === undefined ? {} : { instance: provider.config.instance }), about: provider.config.description });
        groups.set(groupKey, group);
      }
    }
    this.#byMember.clear();
    const keep = new Set<string>();
    for (const [groupKey, group] of groups) {
      if (group.members.length < 2) continue;
      keep.add(groupKey);
      let pool = this.#pools.get(groupKey);
      if (pool === undefined) {
        pool = new ModelPool(group.identity, this.#o);
        this.#pools.set(groupKey, pool);
        this.#o.log.info('models.pool', { pool: group.identity.pool, members: group.members.map((m) => m.provider) });
      }
      pool.setMembers(group.members);
      for (const member of group.members) this.#byMember.set(memberKey(member.provider, group.identity.model), pool);
    }
    for (const key of [...this.#pools.keys()]) { if (!keep.has(key)) this.#pools.delete(key); }
  }

  /** The pool a provider's model is in, when it is in one. */
  of(provider: string, model: string): ModelPool | undefined {
    return this.#byMember.get(memberKey(provider, model));
  }

  /** Every pool and its members, for the admin page. */
  list(): ModelPoolView[] {
    return [...this.#pools.values()].map((pool) => pool.status()).sort((a, b) => a.pool.localeCompare(b.pool));
  }
}

function memberKey(provider: string, model: string): string {
  return `${provider}\u0000${model}`;
}

/** What a routed call needs: the members' providers, and who to tell when it moves to another member. */
export interface RouteInput {
  readonly pool: ModelPool;
  /** The member the call starts on. */
  readonly first: string;
  /** A member's provider on the hub AI. */
  readonly provider: (key: string) => Provider | undefined;
  /** The call moved to another member (its record now names that one). */
  readonly moved: (provider: string) => void;
  readonly log: Logger;
  /** Whether the call's caller stopped it. */
  readonly aborted: () => boolean;
  /**
   * The first member's lease, begun when it was chosen (so calls chosen at once spread before any reaches its
   * member); absent: begun when the call reaches it.
   */
  readonly lease?: PoolLease | undefined;
}

/** One attempt's outcome on a member: what to do next. */
function next(input: RouteInput, lease: PoolLease, tried: Set<string>, error: unknown, answered: boolean): string {
  if (input.aborted() || requestAtFault(error)) { lease.release(); throw error; }
  lease.failed(error);
  if (answered) throw error;
  const to = input.pool.choose(tried);
  if (to === undefined) throw error;
  input.log.warn('models.pool.failover', { pool: input.pool.identity.pool, from: lease.provider, to, error: messageOf(error) });
  input.moved(to);
  return to;
}

/** A member's provider, or a failure that moves the call on. */
function memberProvider(input: RouteInput, key: string): Provider {
  const provider = input.provider(key);
  if (provider === undefined) throw new RemoteProviderError(`${key} is not set up now`, 'provider');
  return provider;
}

/**
 * The provider a pooled call goes to: the first member's name, config and abilities, whose chat (streamed or not) and
 * decision calls are made on the members in turn until one answers (`next`).
 */
export function routedProvider(input: RouteInput): Provider {
  const first = memberProvider(input, input.first);
  let firstLease = input.lease;
  /** A lease on a member: the one begun at choosing for the first attempt, else a new one. */
  const begin = (key: string): PoolLease => {
    const lease = key === input.first ? firstLease : undefined;
    firstLease = undefined;
    return lease ?? input.pool.begin(key);
  };
  /** Run an attempt on each member in turn until one answers. */
  const attempt = async <T>(call: (member: Provider, key: string) => Promise<T>): Promise<T> => {
    const tried = new Set<string>();
    let key = input.first;
    for (;;) {
      tried.add(key);
      const lease = begin(key);
      try {
        const answer = await call(memberProvider(input, key), key);
        lease.ok();
        return answer;
      } catch (error) {
        key = next(input, lease, tried, error, false);
      }
    }
  };
  const streamer: Streamer<AIContextAny, AIMetadataAny> = async function* stream(...args) {
    const tried = new Set<string>();
    let key = input.first;
    for (;;) {
      tried.add(key);
      const lease = begin(key);
      let answered = false;
      let chunks: AsyncGenerator<Chunk, Response> | undefined;
      let ended = false;
      try {
        const member = memberProvider(input, key);
        if (member.createStreamer === undefined) throw new RemoteProviderError(`${key} can't stream`, 'provider');
        chunks = member.createStreamer(member.config)(...args);
        let item = await chunks.next();
        while (item.done !== true) {
          answered = true;
          yield item.value;
          item = await chunks.next();
        }
        ended = true;
        lease.ok();
        return item.value;
      } catch (error) {
        ended = true;
        key = next(input, lease, tried, error, answered);
      } finally {
        // its caller stopped reading: the member's stream is closed and the call no longer counts on it
        if (!ended) {
          lease.release();
          void chunks?.return(getResponseFromChunks([], '')).catch(() => undefined);
        }
      }
    }
  };
  const executor: Executor<AIContextAny, AIMetadataAny> = (...args) => attempt((member, key) => {
    if (member.createExecutor === undefined) throw new RemoteProviderError(`${key} can't answer`, 'provider');
    return member.createExecutor(member.config)(...args);
  });
  // the first member's own name, config and zero data retention rules (members of a pool are one system's)
  const config: unknown = first.config;
  return {
    name: first.name,
    config,
    ...(first.priority === undefined ? {} : { priority: first.priority }),
    ...(first.zdrRefusal === undefined ? {} : { zdrRefusal: first.zdrRefusal.bind(first) }),
    ...(first.requiresZDR === undefined ? {} : { requiresZDR: first.requiresZDR.bind(first) }),
    checkHealth: (config) => first.checkHealth(config),
    ...(first.createStreamer === undefined ? {} : { createStreamer: () => streamer }),
    ...(first.createExecutor === undefined ? {} : { createExecutor: () => executor }),
    ...(first.decide === undefined ? {} : {
      decide: (request: DecisionRequest, ctx: AIContextAny) => attempt((member, key) => {
        if (member.decide === undefined) throw new RemoteProviderError(`${key} can't decide`, 'provider');
        return member.decide(request, ctx, member.config);
      }),
    }),
  };
}
