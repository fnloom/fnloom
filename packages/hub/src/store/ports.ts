/**
 * The ayepi ports (`@ayepi/sqlite`) on the store's connection, behind the store's gate. The sqlite ports drive the
 * connection synchronously, so on the store they wait for it (`Scope.exclusive`) and never land inside a
 * transaction that another caller left open across an `await`; on a transaction's store they run inside it. The
 * pub/sub writes to the database only while another hub shares it (`shareProcesses`, polling on), and then waits for
 * the connection like any write.
 */
import type { RateLimitResult, RateLimitRule } from '@ayepi/rate';
import { type SqliteDeadLetter, type SqliteOptions, type SqliteQueue, type SqliteStore, sqliteQueue } from '@ayepi/sqlite';
import type { SqliteRateStore } from '@ayepi/sqlite/rate';
import type {
  PulledWork, PushOptions, QueueClassifier, QueueFilter, QueueHold, QueueListOptions, QueueRemoveFilter, QueuedItem, RemovedItem,
} from '@ayepi/work';
import type BetterSqlite3 from 'better-sqlite3';
import type { Scope } from './db.ts';
import type { SharedPubSub } from './pubsub.ts';
import type { AyepiPorts, HubKeyValue, HubPubSub, HubQueue, HubRateStore } from './index.ts';

/** The table prefix of every ayepi port. */
export const PORT_PREFIX = 'ayepi_';

/** A sqlite queue behind the gate. */
export class GatedQueue implements HubQueue {
  readonly #queue: SqliteQueue;
  readonly #scope: Scope;
  readonly #raw: Pick<RawPorts, 'database' | 'options'>;
  readonly #name: string;

  constructor(queue: SqliteQueue, scope: Scope, raw: Pick<RawPorts, 'database' | 'options'>, name = 'default') {
    this.#queue = queue;
    this.#scope = scope;
    this.#raw = raw;
    this.#name = name;
  }

  push(body: string, opts?: PushOptions): Promise<void> {
    return this.#scope.exclusive(() => {
      this.#queue.push(body, opts);
    });
  }

  pop(max: number, visibility: number): Promise<PulledWork[]> {
    return this.#scope.exclusive(() => this.#queue.pop(max, visibility));
  }

  heartbeat(pulled: PulledWork, visibility: number): Promise<void> {
    return this.#scope.exclusive(() => {
      this.#queue.heartbeat(pulled, visibility);
    });
  }

  ack(pulled: PulledWork): Promise<void> {
    return this.#scope.exclusive(() => {
      this.#queue.ack(pulled);
    });
  }

  fail(pulled: PulledWork, delay?: number): Promise<void> {
    return this.#scope.exclusive(() => {
      this.#queue.fail(pulled, delay);
    });
  }

  deadLetter(body: string, error: string): Promise<void> {
    return this.#scope.exclusive(() => {
      this.#queue.deadLetter(body, error);
    });
  }

  size(): Promise<number> {
    return this.#scope.exclusive(() => this.#queue.size());
  }

  dead(limit?: number): Promise<SqliteDeadLetter[]> {
    return this.#scope.exclusive(() => this.#queue.dead(limit));
  }

  deadCount(): Promise<number> {
    return this.#scope.exclusive(() => this.#queue.deadCount());
  }

  hold(tag: string, info?: unknown): Promise<void> {
    return this.#scope.exclusive(() => { this.#queue.hold(tag, info); });
  }

  release(tag: string): Promise<void> {
    return this.#scope.exclusive(() => { this.#queue.release(tag); });
  }

  holds(): Promise<QueueHold[]> {
    return this.#scope.exclusive(() => this.#queue.holds());
  }

  count(filter?: QueueFilter): Promise<number> {
    return this.#scope.exclusive(() => this.#queue.count(filter));
  }

  countBy(prefix: string): Promise<Record<string, number>> {
    return this.#scope.exclusive(() => this.#queue.countBy(prefix));
  }

  list(options?: QueueListOptions): Promise<QueuedItem[]> {
    return this.#scope.exclusive(() => this.#queue.list(options));
  }

  remove(filter: QueueRemoveFilter): Promise<RemovedItem[]> {
    return this.#scope.exclusive(() => this.#queue.remove(filter));
  }

  adoptUntagged(classify: QueueClassifier): Promise<number> {
    return this.#scope.exclusive(() => adoptUntagged(this.#raw, this.#name, classify));
  }
}

/**
 * Bring a queue's items from before tags (`@ayepi/sqlite` before 0.8: a 0.9.0 data folder, or a 0.9.0 hub still
 * pushing beside this one) up to date: their priority from their envelope (the engine wrote it there; the column
 * defaulted to 0), then their tags from `classify` (`reclassify`, which only takes rows with no tags recorded). Returns
 * how many items it classified.
 */
function adoptUntagged(raw: Pick<RawPorts, 'database' | 'options'>, name: string, classify: QueueClassifier): number {
  const table = `${raw.options.prefix ?? PORT_PREFIX}queue`;
  raw.database.prepare(`UPDATE ${table} SET priority = json_extract(body, '$.priority')
    WHERE name = ? AND tags IS NULL AND priority = 0 AND json_valid(body)
      AND json_type(body, '$.priority') IN ('integer', 'real')`).run(name);
  const classifying = sqliteQueue(raw.database, { ...raw.options, name, classify });
  let total = 0;
  for (let batch = classifying.reclassify(); batch > 0; batch = classifying.reclassify()) total += batch;
  return total;
}

/** A sqlite key/value store behind the gate. */
export class GatedStore implements HubKeyValue {
  readonly #store: SqliteStore;
  readonly #scope: Scope;

  constructor(store: SqliteStore, scope: Scope) {
    this.#store = store;
    this.#scope = scope;
  }

  get(key: string): Promise<string | undefined> {
    return this.#scope.exclusive(() => this.#store.get(key));
  }

  set(key: string, value: string, ttl?: number): Promise<void> {
    return this.#scope.exclusive(() => {
      this.#store.set(key, value, ttl);
    });
  }

  delete(key: string): Promise<void> {
    return this.#scope.exclusive(() => {
      this.#store.delete(key);
    });
  }

  setIfNotExists(key: string, value: string, ttl?: number): Promise<boolean> {
    return this.#scope.exclusive(() => this.#store.setIfNotExists(key, value, ttl));
  }

  increment(key: string, by: number, ttl?: number): Promise<number> {
    return this.#scope.exclusive(() => this.#store.increment(key, by, ttl));
  }
}

/** A sqlite rate store behind the gate. */
export class GatedRateStore implements HubRateStore {
  readonly #rate: SqliteRateStore;
  readonly #scope: Scope;

  constructor(rate: SqliteRateStore, scope: Scope) {
    this.#rate = rate;
    this.#scope = scope;
  }

  async consume(key: string, rule: RateLimitRule, now: number, cost: number): Promise<RateLimitResult> {
    return this.#scope.exclusive(() => this.#rate.consume(key, rule, now, cost));
  }

  async reset(key: string): Promise<void> {
    await this.#scope.exclusive(() => {
      this.#rate.reset(key);
    });
  }
}

/**
 * A sqlite pub/sub behind the gate: with polling on, a publish writes the message to the database for other processes,
 * so it waits for the connection like any write (and runs inside a transaction's scope). Subscribers hear this
 * process's messages at once and other processes' on the next poll.
 */
export class GatedPubSub implements HubPubSub {
  readonly #pubsub: SharedPubSub;
  readonly #scope: Scope;

  constructor(pubsub: SharedPubSub, scope: Scope) {
    this.#pubsub = pubsub;
    this.#scope = scope;
  }

  publish(message: string): Promise<void> {
    return this.#scope.exclusive(() => { this.#pubsub.publish(message); });
  }

  subscribe(listener: (message: string) => void): () => void {
    return this.#pubsub.subscribe(listener);
  }
}

/** The raw sqlite ports, made once per store. */
export interface RawPorts {
  readonly database: BetterSqlite3.Database;
  readonly queue: SqliteQueue;
  readonly store: SqliteStore;
  readonly pubsub: SharedPubSub;
  /** The hub's live events between processes (`bus/relay.ts`); absent when polling is off (one process). */
  readonly bus?: SharedPubSub | undefined;
  /** Whether other processes may share the file (polling on, a file on disk). */
  readonly shareable: boolean;
  readonly rate: SqliteRateStore;
  /** The options every port was made with (prefix, clock). */
  readonly options: SqliteOptions;
}

/** The ports of one scope: the store's (gated) or a transaction's (run inside it). */
export class ScopedPorts implements AyepiPorts {
  readonly work: { queue: HubQueue; store: HubKeyValue; pubsub: HubPubSub };
  readonly bus: HubPubSub | undefined;
  readonly shareProcesses?: (on: boolean) => void;
  readonly rate: HubRateStore;
  readonly #raw: RawPorts;
  readonly #scope: Scope;
  /** Named queues, shared by every scope of the store so each is made once. */
  readonly #named: Map<string, SqliteQueue>;

  constructor(raw: RawPorts, scope: Scope, named: Map<string, SqliteQueue>) {
    this.#raw = raw;
    this.#scope = scope;
    this.#named = named;
    this.work = { queue: new GatedQueue(raw.queue, scope, raw), store: new GatedStore(raw.store, scope), pubsub: new GatedPubSub(raw.pubsub, scope) };
    this.bus = raw.bus === undefined ? undefined : new GatedPubSub(raw.bus, scope);
    if (raw.shareable) {
      this.shareProcesses = (on: boolean): void => { raw.pubsub.shared(on); raw.bus?.shared(on); };
    }
    this.rate = new GatedRateStore(raw.rate, scope);
  }

  queue(name: string): HubQueue {
    let queue = this.#named.get(name);
    if (queue === undefined) {
      // the default queue made the shared table already, so this only prepares statements
      queue = sqliteQueue(this.#raw.database, { ...this.#raw.options, name });
      this.#named.set(name, queue);
    }
    return new GatedQueue(queue, this.#scope, this.#raw, name);
  }
}
