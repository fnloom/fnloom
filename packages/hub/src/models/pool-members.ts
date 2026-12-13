/**
 * The members of a pool of instances that serve provably the same model, and what the pool measured of each: the part
 * the embedding pool (`index/pool.ts`) and the model pools for chat, decisions and describing pictures
 * (`models/pools.ts`) share.
 *
 * - **State**: an instance is `up` (taking work), `down` (backed off after a failure, or resting while a budget waits)
 *   or `probing` (its wait is over: it is tried with one small piece of work, and a success puts it back up).
 * - **Backoff**: a failure takes an instance out of rotation for its wait, which doubles after each failure up to a
 *   most, and is reset by a success. A budget's pause rests it for the wait the budget names, without counting a
 *   failure or touching its backoff.
 * - **Measured**: a moving average of its speed (units of work a second: inputs for embeddings, calls for model
 *   calls) and of how long one call took; an instance not measured yet counts at the pool's mean speed.
 */

/** How much a new measurement moves a moving average. */
export const ALPHA = 0.3;

/** Failures in a row after which an instance is reported down (`hub/provider.down`). */
export const DOWN_AFTER = 3;

/** An instance reported down (`DOWN_AFTER` failures in a row), or taking work again after (`PoolMembers` `health`). */
export type PoolHealth =
  | { readonly kind: 'down'; readonly provider: string; readonly error: string; readonly until: number }
  | { readonly kind: 'recovered'; readonly provider: string; readonly downFor: number };

/** Where an instance is: taking work, backed off, or trying one piece of work after its wait. */
export type MemberState = 'up' | 'down' | 'probing';

/** The first wait after an instance fails, and the most (it doubles between). */
export interface Backoff {
  readonly first: number;
  readonly most: number;
}

/** An instance with what the pool measured of it. */
export interface Member<S extends { readonly provider: string }> {
  spec: S;
  state: MemberState;
  inFlight: number;
  /** Units of work it finished (inputs embedded, calls answered). */
  done: number;
  /** Calls that failed on it. */
  failed: number;
  /** Units of work a second, a moving average; absent before its first success. */
  throughput?: number;
  /** Milliseconds a call took, a moving average. */
  latency?: number;
  /** When a backed-off instance may be tried again. */
  until?: number;
  /** Its next backoff wait. */
  wait: number;
  lastError?: string;
  /** Failures in a row (a success resets it). */
  streak?: number;
  /** When it was reported down, until it takes work again. */
  downSince?: number;
}

/** The members of one pool, by provider key, in the order they were set. */
export class PoolMembers<S extends { readonly provider: string }> {
  readonly #members = new Map<string, Member<S>>();
  readonly #backoff: Backoff;
  readonly #clock: () => number;

  readonly #health: ((health: PoolHealth) => void) | undefined;

  /** `health` hears an instance go down after `DOWN_AFTER` failures in a row, and recover when it takes work again. */
  constructor(backoff: Backoff, clock: () => number, health?: (health: PoolHealth) => void) {
    this.#backoff = backoff;
    this.#clock = clock;
    this.#health = health;
  }

  /** The instances now; ones already known keep what was measured of them. */
  set(specs: readonly S[]): void {
    const keep = new Set(specs.map((spec) => spec.provider));
    for (const key of [...this.#members.keys()]) { if (!keep.has(key)) { this.#members.delete(key); } }
    for (const spec of specs) {
      const known = this.#members.get(spec.provider);
      if (known === undefined) { this.#members.set(spec.provider, { spec, state: 'up', inFlight: 0, done: 0, failed: 0, wait: this.#backoff.first }); } else { known.spec = spec; }
    }
  }

  get size(): number {
    return this.#members.size;
  }

  get(provider: string): Member<S> | undefined {
    return this.#members.get(provider);
  }

  /** The providers in the pool. */
  providers(): string[] {
    return [...this.#members.keys()];
  }

  all(): Member<S>[] {
    return [...this.#members.values()];
  }

  /** Instances whose wait is over become `probing`; the ones not backed off, in pool order. */
  ready(): Member<S>[] {
    const now = this.#clock();
    for (const member of this.#members.values()) {
      if (member.state === 'down' && member.until !== undefined && now >= member.until) { member.state = 'probing'; }
    }
    return this.all().filter((member) => member.state !== 'down');
  }

  /** The measured speed of an instance, else the pool's mean, else 1. */
  speed(member: Member<S>): number {
    if (member.throughput !== undefined) { return member.throughput; }
    const known = this.all().flatMap((m) => (m.throughput === undefined ? [] : [m.throughput]));
    return known.length === 0 ? 1 : known.reduce((a, b) => a + b, 0) / known.length;
  }

  /** How long a call takes on an instance, measured, else the pool's mean, else 1 ms. */
  latency(member: Member<S>): number {
    if (member.latency !== undefined) { return member.latency; }
    const known = this.all().flatMap((m) => (m.latency === undefined ? [] : [m.latency]));
    return known.length === 0 ? 1 : known.reduce((a, b) => a + b, 0) / known.length;
  }

  /**
   * A call on an instance finished: `units` of work in `took` ms. It is up again with its backoff reset; resolves to
   * whether it was out of rotation (backed off or probing) before.
   */
  succeeded(member: Member<S>, units: number, took: number): boolean {
    const ms = Math.max(1, took);
    const speed = units / (ms / 1000);
    member.throughput = member.throughput === undefined ? speed : member.throughput * (1 - ALPHA) + speed * ALPHA;
    member.latency = member.latency === undefined ? ms : member.latency * (1 - ALPHA) + ms * ALPHA;
    member.done += units;
    const back = member.state !== 'up';
    member.state = 'up';
    member.wait = this.#backoff.first;
    delete member.lastError;
    member.streak = 0;
    if (member.downSince !== undefined) {
      const downFor = this.#clock() - member.downSince;
      delete member.downSince;
      this.#health?.({ kind: 'recovered', provider: member.spec.provider, downFor });
    }
    return back;
  }

  /** A call on an instance failed: it is backed off for its wait (returned), and its next wait doubles. */
  failed(member: Member<S>, message: string): number {
    const wait = member.wait;
    member.failed += 1;
    member.lastError = message;
    member.state = 'down';
    member.until = this.#clock() + wait;
    member.wait = Math.min(this.#backoff.most, wait * 2);
    member.streak = (member.streak ?? 0) + 1;
    if (member.streak === DOWN_AFTER && member.downSince === undefined) {
      member.downSince = this.#clock();
      this.#health?.({ kind: 'down', provider: member.spec.provider, error: message, until: member.until });
    }
    return wait;
  }

  /** A budget refused a call: the instance rests for `wait` ms, no failure counted and its backoff unchanged. */
  paused(member: Member<S>, message: string, wait: number): void {
    member.lastError = message;
    member.state = 'down';
    member.until = this.#clock() + wait;
  }

  /** When the first backed-off instance may be tried again; undefined when none is backed off. */
  nextUntil(): number | undefined {
    const waits = this.all().flatMap((m) => (m.state === 'down' && m.until !== undefined ? [m.until] : []));
    return waits.length === 0 ? undefined : Math.min(...waits);
  }
}
